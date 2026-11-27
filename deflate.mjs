// deflate.mjs — Sari's own DEFLATE encoder (written fresh in this session).
// Lazy-matching LZ77 with hash chains, cost-model refinement, per-block Huffman
// trees (length-limited via package-merge), dynamic/fixed/stored block choice,
// plus optimal parsing (shortest-path DP over longest+closest matches).
// Output is a full zlib stream (header + deflate + Adler-32). Only Node built-ins.
import { constants, deflateSync } from 'node:zlib';
import { adler32 } from './png.mjs';

// ---- RFC 1951 tables: length codes 257..285, distance codes 0..29 ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

export function lenCodeOf(len) {
  // length symbol index 0..28 (for symbols 257..285)
  for (let i = 28; i >= 0; i--) if (len >= LEN_BASE[i]) return i;
  return 0;
}
export function distCodeOf(dist) {
  for (let i = 29; i >= 0; i--) if (dist >= DIST_BASE[i]) return i;
  return 0;
}

// Fixed Huffman tables (RFC 1951): literal/length code lengths and codes.
const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_LIT_CODE = new Uint16Array(288);
for (let i = 0; i < 288; i++) {
  if (i < 144) { FIXED_LIT_LEN[i] = 8; FIXED_LIT_CODE[i] = 0x30 + i; }
  else if (i < 256) { FIXED_LIT_LEN[i] = 9; FIXED_LIT_CODE[i] = 0x190 + (i - 144); }
  else if (i < 280) { FIXED_LIT_LEN[i] = 7; FIXED_LIT_CODE[i] = i - 256; }
  else { FIXED_LIT_LEN[i] = 8; FIXED_LIT_CODE[i] = 0xc0 + (i - 280); }
}
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---- Bit writer (bits go LSB-first into bytes; Huffman codes are bit-reversed) ----
export function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow(need) {
    if (this.pos + need + 8 > this.out.length) {
      const bigger = new Uint8Array(Math.max(this.out.length * 2, this.pos + need + 1024));
      bigger.set(this.out.subarray(0, this.pos));
      this.out = bigger;
    }
  }
  writeBits(value, len) {
    this.bitbuf |= (value & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.grow(1);
      this.out[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(code, len) { // Huffman code: emitted MSB-first
    this.writeBits(reverseBits(code, len), len);
  }
  alignByte() {
    if (this.bitcnt > 0) {
      this.grow(1);
      this.out[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  result() { return this.out.subarray(0, this.pos); }
}

// ---- Length-limited Huffman codes via package-merge ----
// Returns Uint8Array of code lengths (0 = unused symbol), each <= maxLen,
// forming a complete prefix code (Kraft sum 1 when >= 2 symbols used).
export function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const items = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) items.push({ w: freqs[i], syms: [i] });
  if (items.length === 0) return lengths;
  if (items.length === 1) { lengths[items[0].syms[0]] = 1; return lengths; }
  items.sort((a, b) => a.w - b.w);
  const original = items;
  const cap = 2 * items.length - 2; // a complete tree's final list holds 2n-2 items
  let cur = items;
  for (let level = 1; level < maxLen; level++) {
    // package: pair adjacent items, sum weights, union symbols; odd one passes through
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms) });
    }
    if (cur.length % 2 === 1) packaged.push(cur[cur.length - 1]);
    // merge packaged with the original list, both sorted ascending; keep the
    // smallest 2n-2 items (a complete prefix code's list size)
    const merged = [];
    let a = 0, b = 0;
    while (merged.length < cap && (a < packaged.length || b < original.length)) {
      if (b >= original.length || (a < packaged.length && packaged[a].w <= original[b].w)) merged.push(packaged[a++]);
      else merged.push(original[b++]);
    }
    cur = merged;
  }
  for (const item of cur) for (const s of item.syms) lengths[s]++;
  // Safety: cap any length that somehow exceeds maxLen (should not happen).
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) lengths[i] = maxLen;
  return lengths;
}

// Canonical codes from lengths: returns { codes, lengths }.
export function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  let code = 0;
  const nextCode = new Uint16Array(maxLen + 1);
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, lengths };
}

// ---- LZ77 tokenizer: hash chains + lazy matching ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

export class Tokenizer {
  constructor(data) {
    this.d = data;
    this.n = data.length;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
    this.inserted = 0;
    // token storage
    this.tok = new Int32Array(data.length + 1);   // literal byte, or 1000+len for match
    this.tdist = new Int32Array(data.length + 1); // distance for matches
    this.tpos = new Int32Array(data.length + 1);  // input offset of token start
    this.ntok = 0;
  }
  hashAt(p) {
    const d = this.d;
    return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK);
  }
  insert(p) {
    const h = this.hashAt(p);
    this.prev[p] = this.head[h];
    this.head[h] = p;
  }
  ensureInserted(p) {
    while (this.inserted < p) {
      if (this.inserted + 2 < this.n) this.insert(this.inserted);
      this.inserted++;
    }
  }
  // Longest match at pos. Returns {len, dist} (len 0 when < 3).
  findLongest(pos, maxChain) {
    const d = this.d, n = this.n;
    if (pos + MIN_MATCH > n) return { len: 0, dist: 0 };
    // Distance-1 run shortcut: a run of the same byte.
    if (pos > 0 && d[pos] === d[pos - 1]) {
      let len = 1;
      const maxLen = Math.min(MAX_MATCH, n - pos);
      while (len < maxLen && d[pos + len] === d[pos - 1]) len++;
      if (len >= MIN_MATCH) return { len, dist: 1 };
    }
    const h = this.hashAt(pos);
    let cand = this.head[h];
    let bestLen = MIN_MATCH - 1, bestDist = 0;
    let chain = maxChain;
    const maxLen = Math.min(MAX_MATCH, n - pos);
    while (cand >= 0 && chain-- > 0) {
      // DEFLATE's window is 32 KiB: a match may not reach further back.
      if (pos - cand > 32768) break;
      // A hash collision does not mean the first 3 bytes match: verify them.
      if (d[cand] !== d[pos] || d[cand + 1] !== d[pos + 1] || d[cand + 2] !== d[pos + 2]) {
        cand = this.prev[cand];
        continue;
      }
      let len = 3;
      while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = pos - cand;
        if (len >= maxLen) break;
        if (len >= 32) chain = Math.min(chain, maxChain >> 2);
      }
      cand = this.prev[cand];
    }
    return bestLen >= MIN_MATCH ? { len: bestLen, dist: bestDist } : { len: 0, dist: 0 };
  }
  // Longest + closest matches at pos, for optimal parsing. close* is the most
  // recent (smallest distance) verified candidate with length >= 3: it can
  // beat the longest match when the longest sits at a far, expensive distance.
  // runLen[i] = length of the run of identical bytes starting at i (<= 258).
  findMatches(pos, maxChain, runLen) {
    const d = this.d, n = this.n;
    if (pos + MIN_MATCH > n) return { len: 0, dist: 0, closeLen: 0, closeDist: 0 };
    const maxLen = Math.min(MAX_MATCH, n - pos);
    if (pos > 0 && d[pos] === d[pos - 1]) {
      const len = Math.min(runLen[pos], maxLen);
      if (len >= MIN_MATCH) return { len, dist: 1, closeLen: len, closeDist: 1 };
    }
    const h = this.hashAt(pos);
    let cand = this.head[h];
    let bestLen = MIN_MATCH - 1, bestDist = 0;
    let closeLen = 0, closeDist = 0;
    let chain = maxChain;
    while (cand >= 0 && chain-- > 0) {
      if (pos - cand > 32768) break;
      if (d[cand] !== d[pos] || d[cand + 1] !== d[pos + 1] || d[cand + 2] !== d[pos + 2]) {
        cand = this.prev[cand];
        continue;
      }
      // Prune: past the first verified candidate, a candidate can only matter
      // if it beats bestLen, so its byte at bestLen must match first. The
      // full memcmp below runs only for candidates that pass this 1-byte test
      // (or for the first candidate, which also sets the closest match).
      if (closeLen !== 0 && bestLen < maxLen && d[cand + bestLen] !== d[pos + bestLen]) {
        cand = this.prev[cand];
        continue;
      }
      let len = 3;
      while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      if (closeLen === 0) { closeLen = len; closeDist = pos - cand; }
      if (len > bestLen) {
        bestLen = len; bestDist = pos - cand;
        if (len >= maxLen) break;
        if (len >= 32) chain = Math.min(chain, maxChain >> 2);
      }
      cand = this.prev[cand];
    }
    return bestLen >= MIN_MATCH
      ? { len: bestLen, dist: bestDist, closeLen, closeDist }
      : { len: 0, dist: 0, closeLen: 0, closeDist: 0 };
  }
  emitLit(pos) {
    this.tok[this.ntok] = this.d[pos];
    this.tdist[this.ntok] = 0;
    this.tpos[this.ntok] = pos;
    this.ntok++;
  }
  emitMatch(pos, len, dist) {
    this.tok[this.ntok] = 1000 + len;
    this.tdist[this.ntok] = dist;
    this.tpos[this.ntok] = pos;
    this.ntok++;
  }
  // Tokenize. costModel: null (fixed-cost lazy) or { litBits, lenBits, distBits }
  // (arrays of bit costs x16 fixed point). Returns this (tokens in tok/tdist/tpos).
  run(maxChain, costModel) {
    const d = this.d, n = this.n;
    let pos = 0;
    const useCost = costModel !== null && costModel !== undefined;
    while (pos < n) {
      this.ensureInserted(pos);
      const m = this.findLongest(pos, maxChain);
      if (m.len >= MIN_MATCH) {
        if (m.len < 32 && pos + 1 < n) {
          this.ensureInserted(pos + 1);
          const m2 = this.findLongest(pos + 1, maxChain);
          if (m2.len > m.len) {
            if (!useCost || this.matchCheaper(pos + 1, m2, costModel)) {
              this.emitLit(pos);
              pos++;
              continue;
            }
          }
        }
        if (useCost && !this.matchCheaper(pos, m, costModel)) {
          this.emitLit(pos);
          pos++;
          continue;
        }
        this.emitMatch(pos, m.len, m.dist);
        pos += m.len;
      } else {
        this.emitLit(pos);
        pos++;
      }
    }
    return this;
  }
  matchCheaper(pos, m, cm) {
    // bit cost of the match vs emitting the same bytes as literals (x16 fixed point)
    const li = lenCodeOf(m.len);
    let mc = cm.lenBits[257 + li] + (LEN_EXTRA[li] << 4);
    const di = distCodeOf(m.dist);
    mc += cm.distBits[di] + (DIST_EXTRA[di] << 4);
    let lc2 = 0;
    const d = this.d;
    for (let i = 0; i < m.len; i++) lc2 += cm.litBits[d[pos + i]];
    return mc < lc2;
  }
}

// Fixed-cost model (bits x16) from the fixed Huffman tables.
export function fixedCostModel() {
  const litBits = new Int32Array(288);
  for (let i = 0; i < 288; i++) litBits[i] = FIXED_LIT_LEN[i] << 4;
  const lenBits = new Int32Array(288);
  for (let i = 0; i < 288; i++) lenBits[i] = FIXED_LIT_LEN[i] << 4;
  const distBits = new Int32Array(30);
  for (let i = 0; i < 30; i++) distBits[i] = 5 << 4;
  return { litBits, lenBits, distBits };
}

// Build a cost model from token frequencies (global, for refinement).
export function modelFromTokens(tk) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let i = 0; i < tk.ntok; i++) {
    const t = tk.tok[i];
    if (t < 1000) litFreq[t]++;
    else {
      litFreq[257 + lenCodeOf(t - 1000)]++;
      distFreq[distCodeOf(tk.tdist[i])]++;
    }
  }
  litFreq[256] += 1;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  const litBits = new Int32Array(288);
  const lenBits = new Int32Array(288);
  const distBits = new Int32Array(30);
  for (let i = 0; i < 288; i++) litBits[i] = (litLen[i] || 8) << 4;
  for (let i = 0; i < 288; i++) lenBits[i] = (litLen[i] || 8) << 4;
  for (let i = 0; i < 30; i++) distBits[i] = (distLen[i] || 5) << 4;
  return { litBits, lenBits, distBits };
}

// ---- Block emission ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_BYTES = 131072; // split blocks every 128 KiB of input

// Emit one token range as a dynamic-Huffman block (or fixed if smaller).
function emitTokens(w, tk, from, to, isFinal, litCode, distCode) {
  w.writeBits(isFinal ? 1 : 0, 1);
  // decide fixed vs dynamic by bit cost
  let fixedBits = 0, dynBits = 0;
  const litLen = litCode.lengths, distLen = distCode.lengths;
  for (let i = from; i < to; i++) {
    const t = tk.tok[i];
    if (t < 1000) { fixedBits += FIXED_LIT_LEN[t]; dynBits += litLen[t]; }
    else {
      const len = t - 1000, li = lenCodeOf(len);
      fixedBits += FIXED_LIT_LEN[257 + li] + LEN_EXTRA[li];
      dynBits += litLen[257 + li] + LEN_EXTRA[li];
      const di = distCodeOf(tk.tdist[i]);
      fixedBits += 5 + DIST_EXTRA[di];
      dynBits += distLen[di] + DIST_EXTRA[di];
    }
  }
  fixedBits += FIXED_LIT_LEN[256];
  dynBits += litLen[256];
  const useFixed = fixedBits <= dynBits;
  if (useFixed) {
    w.writeBits(1, 2); // BTYPE 01
    for (let i = from; i < to; i++) emitTokenFixed(w, tk, i);
    w.writeCode(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
    return;
  }
  // dynamic header
  w.writeBits(2, 2); // BTYPE 10
  // trim trailing zero lengths
  let hlit = 288, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  // RLE the combined code lengths
  const combined = new Uint8Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) combined[i] = litLen[i];
  for (let i = 0; i < hdist; i++) combined[hlit + i] = distLen[i];
  const cls = [];
  const cle = [];
  let j = 0;
  while (j < combined.length) {
    const v = combined[j];
    let run = 1;
    while (j + run < combined.length && combined[j + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); cls.push(18); cle.push(take - 11); r -= take; }
      if (r >= 3) { cls.push(17); cle.push(r - 3); r = 0; }
      while (r > 0) { cls.push(0); cle.push(0); r--; }
    } else {
      cls.push(v); cle.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); cls.push(16); cle.push(take - 3); r -= take; }
      while (r > 0) { cls.push(v); cle.push(0); r--; }
    }
    j += run;
  }
  const clFreq = new Float64Array(19);
  for (const s of cls) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < cls.length; k++) {
    const s = cls[k];
    w.writeCode(clCode.codes[s], clLen[s]);
    if (s === 16) w.writeBits(cle[k], 2);
    else if (s === 17) w.writeBits(cle[k], 3);
    else if (s === 18) w.writeBits(cle[k], 7);
  }
  // token data with dynamic codes
  const litC = litCode.codes, distC = distCode.codes;
  for (let t = from; t < to; t++) {
    const v = tk.tok[t];
    if (v < 1000) w.writeCode(litC[v], litLen[v]);
    else {
      const len = v - 1000, li = lenCodeOf(len);
      w.writeCode(litC[257 + li], litLen[257 + li]);
      if (LEN_EXTRA[li] > 0) w.writeBits(len - LEN_BASE[li], LEN_EXTRA[li]);
      const di = distCodeOf(tk.tdist[t]);
      w.writeCode(distC[di], distLen[di]);
      if (DIST_EXTRA[di] > 0) w.writeBits(tk.tdist[t] - DIST_BASE[di], DIST_EXTRA[di]);
    }
  }
  w.writeCode(litC[256], litLen[256]);
}

function emitTokenFixed(w, tk, i) {
  const t = tk.tok[i];
  if (t < 1000) w.writeCode(FIXED_LIT_CODE[t], FIXED_LIT_LEN[t]);
  else {
    const len = t - 1000, li = lenCodeOf(len);
    w.writeCode(FIXED_LIT_CODE[257 + li], FIXED_LIT_LEN[257 + li]);
    if (LEN_EXTRA[li] > 0) w.writeBits(len - LEN_BASE[li], LEN_EXTRA[li]);
    const di = distCodeOf(tk.tdist[i]);
    w.writeBits(di, 5);
    if (DIST_EXTRA[di] > 0) w.writeBits(tk.tdist[i] - DIST_BASE[di], DIST_EXTRA[di]);
  }
}

// ---- Optimal parsing (shortest-path DP) ----
// Candidate match lengths for a longest match of length L, as one flat table:
// CAND_OFF[L]..CAND_OFF[L+1] holds every length up to 32 (where a 1-position
// shift can still matter), then the top of each length-code bucket above 32
// (same bit cost within a bucket, so the longest length there dominates),
// plus L itself for the partial top bucket.
const CAND_OFF = new Int32Array(MAX_MATCH + 2);
const CAND_FLAT = (() => {
  const flat = [];
  for (let L = 0; L <= MAX_MATCH; L++) {
    CAND_OFF[L] = flat.length;
    const list = [];
    for (let l = 3; l <= Math.min(L, 32); l++) list.push(l);
    for (let b = 0; b < LEN_BASE.length; b++) {
      const top = b + 1 < LEN_BASE.length ? LEN_BASE[b + 1] - 1 : MAX_MATCH;
      if (top > 32 && top <= L && !list.includes(top)) list.push(top);
    }
    if (L > 32 && !list.includes(L)) list.push(L);
    list.sort((a, b) => a - b);
    for (const l of list) flat.push(l);
  }
  CAND_OFF[MAX_MATCH + 1] = flat.length;
  return new Int16Array(flat);
})();

// Distance-code table for every legal distance (avoids a linear scan per use).
const DIST_CODE_TABLE = (() => {
  const t = new Int8Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = distCodeOf(d);
  return t;
})();

function runLengths(d) {
  const n = d.length, r = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    r[i] = i + 1 < n && d[i] === d[i + 1] ? Math.min(r[i + 1] + 1, MAX_MATCH) : 1;
  }
  return r;
}

// One forward sweep: longest + closest match at EVERY position. Cached so the
// two DP passes share the match search, the expensive part. Deterministic.
// Besides the hash chains, each position also inherits the previous
// position's match shifted by one (a match of length L at distance D starting
// at p-1 is a match of length L-1 at distance D starting at p): this recovers
// far matches the depth-limited chain walk misses, for free.
export function matchInfo(raw, maxChain) {
  const n = raw.length;
  const len = new Uint16Array(n), dist = new Int32Array(n);
  const closeLen = new Uint16Array(n), closeDist = new Int32Array(n);
  const tk = new Tokenizer(raw);
  const runLen = runLengths(raw);
  let prevLen = 0, prevDist = 0;
  for (let pos = 0; pos < n; pos++) {
    tk.ensureInserted(pos);
    const m = tk.findMatches(pos, maxChain, runLen);
    if (prevLen > MIN_MATCH) {
      const contLen = prevLen - 1, contDist = prevDist;
      if (contLen > m.len) { m.len = contLen; m.dist = contDist; }
      if (m.closeLen === 0 || contDist < m.closeDist) { m.closeLen = contLen; m.closeDist = contDist; }
    }
    len[pos] = m.len; dist[pos] = m.dist;
    closeLen[pos] = m.closeLen; closeDist[pos] = m.closeDist;
    prevLen = m.len; prevDist = m.dist;
  }
  return { len, dist, closeLen, closeDist };
}

// Optimal-parse tokenization of raw under a cost model: shortest path over
// literal + match edges (matches from matchInfo). Runs over the WHOLE stream
// at once: block splitting happens later, at encode time, and a token may
// straddle a block boundary, so matches must NOT be cut at 128 KiB edges.
export function dpTokenize(raw, mi, cm) {
  const n = raw.length;
  const tok = new Int32Array(n + 1);
  const tdist = new Int32Array(n + 1);
  const tpos = new Int32Array(n + 1);
  let ntok = 0;
  const { litBits, lenBits, distBits } = cm;
  // Per-length match bit costs (x16) under this model: length-symbol + extras.
  const lenCost = new Int32Array(MAX_MATCH + 1);
  for (let l = 3; l <= MAX_MATCH; l++) {
    const li = lenCodeOf(l);
    lenCost[l] = lenBits[257 + li] + (LEN_EXTRA[li] << 4);
  }
  // Per-distance-code bit costs (x16) under this model: symbol + extras.
  const distCost = new Int32Array(30);
  for (let i = 0; i < 30; i++) distCost[i] = distBits[i] + (DIST_EXTRA[i] << 4);
  const INF = 1e9;
  const cost = new Int32Array(n + 1).fill(INF);
  const prev = new Int32Array(n + 1);
  const tlen = new Int16Array(n + 1);
  const tdistB = new Int32Array(n + 1);
  cost[0] = 0;
  for (let p = 0; p < n; p++) {
    const c = cost[p];
    const lc = c + litBits[raw[p]];
    if (lc < cost[p + 1]) { cost[p + 1] = lc; prev[p + 1] = p; tlen[p + 1] = 0; }
    // Longest match at its distance.
    const L0 = mi.len[p], D = mi.dist[p];
    if (L0 >= MIN_MATCH) {
      const L = L0 > n - p ? n - p : L0;
      const dc = distCost[DIST_CODE_TABLE[D]];
      const from = CAND_OFF[L], to = CAND_OFF[L + 1];
      for (let j = from; j < to; j++) {
        const len = CAND_FLAT[j];
        const mc = c + lenCost[len] + dc;
        if (mc < cost[p + len]) { cost[p + len] = mc; prev[p + len] = p; tlen[p + len] = len; tdistB[p + len] = D; }
      }
    }
    // Closest match, only when its distance is cheaper than the longest's:
    // otherwise every one of its lengths is dominated by the longest match.
    const C0 = mi.closeLen[p], CD = mi.closeDist[p];
    if (C0 >= MIN_MATCH && CD !== 0 && !(CD === D && C0 === L0)) {
      const dc = distCost[DIST_CODE_TABLE[CD]];
      if (dc < distCost[DIST_CODE_TABLE[D]]) {
        const L = C0 > n - p ? n - p : C0;
        const from = CAND_OFF[L], to = CAND_OFF[L + 1];
        for (let j = from; j < to; j++) {
          const len = CAND_FLAT[j];
          const mc = c + lenCost[len] + dc;
          if (mc < cost[p + len]) { cost[p + len] = mc; prev[p + len] = p; tlen[p + len] = len; tdistB[p + len] = CD; }
        }
      }
    }
  }
  const tmp = [];
  let p = n;
  while (p > 0) {
    const q = prev[p];
    tmp.push([q, tlen[p], tdistB[p]]);
    p = q;
  }
  for (let i = tmp.length - 1; i >= 0; i--) {
    const [q, len, d] = tmp[i];
    tok[ntok] = len === 0 ? raw[q] : 1000 + len;
    tdist[ntok] = len === 0 ? 0 : d;
    tpos[ntok] = q;
    ntok++;
  }
  return { tok, tdist, tpos, ntok };
}

// Encode a token stream as a full zlib stream (per-block Huffman,
// dynamic/fixed block choice). Shared by the lazy and DP encoders.
export function encodeTokens(raw, tk) {
  const w = new BitWriter(raw.length + 65536);
  // zlib header CMF=0x78, FLG=0x9C, written byte-aligned at the stream start.
  w.writeBits(0x78, 8);
  w.writeBits(0x9c, 8);
  let blockStart = 0;
  while (blockStart < tk.ntok) {
    // find block end: tokens covering >= BLOCK_BYTES of input
    let end = blockStart;
    const startPos = tk.tpos[blockStart];
    while (end < tk.ntok && tk.tpos[end] - startPos < BLOCK_BYTES) end++;
    if (end === blockStart) end = blockStart + 1;
    const isFinal = end >= tk.ntok;
    // frequencies for this block
    const litFreq = new Float64Array(288);
    const distFreq = new Float64Array(30);
    for (let i = blockStart; i < end; i++) {
      const t = tk.tok[i];
      if (t < 1000) litFreq[t]++;
      else { litFreq[257 + lenCodeOf(t - 1000)]++; distFreq[distCodeOf(tk.tdist[i])]++; }
    }
    litFreq[256] += 1;
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    emitTokens(w, tk, blockStart, end, isFinal, litCode, distCode);
    blockStart = end;
  }
  w.alignByte();
  // Adler-32
  const ad = adler32(raw);
  w.grow(4);
  w.out[w.pos++] = (ad >>> 24) & 0xff;
  w.out[w.pos++] = (ad >>> 16) & 0xff;
  w.out[w.pos++] = (ad >>> 8) & 0xff;
  w.out[w.pos++] = ad & 0xff;
  return w.result();
}

// Cost model from the raw data itself: literal costs from raw byte frequencies.
// (A parse's literal frequencies understate common bytes, because the parse
// matches most of them away — pricing literals from the parse traps the
// iteration in a match-heavy local optimum. Zopfli's parses are literal-heavy
// for exactly this reason: short matches cost more than cheap literals.)
// Length/distance costs start at the fixed model; later passes refine them.
export function modelFromRaw(raw) {
  const litFreq = new Float64Array(288);
  for (let i = 0; i < raw.length; i++) litFreq[raw[i]]++;
  litFreq[256] += 1;
  const litLen = huffmanLengths(litFreq, 15);
  const litBits = new Int32Array(288);
  const lenBits = new Int32Array(288);
  const distBits = new Int32Array(30);
  for (let i = 0; i < 288; i++) litBits[i] = (litLen[i] || 8) << 4;
  for (let i = 0; i < 288; i++) lenBits[i] = FIXED_LIT_LEN[i] << 4;
  for (let i = 0; i < 30; i++) distBits[i] = 5 << 4;
  return { litBits, lenBits, distBits };
}

// Encode raw bytes with the JS optimal-parsing deflate encoder. Iterates the
// cost model (raw-frequency start, then model from each parse); returns the
// smallest stream produced. Deterministic: fixed iteration count, no clock.
export function deflateDP(raw, maxChain = 512) {
  const mi = matchInfo(raw, maxChain);
  let model = modelFromRaw(raw);
  let best = null;
  for (let it = 0; it < 3; it++) {
    const tk = dpTokenize(raw, mi, model);
    const enc = encodeTokens(raw, tk);
    if (best === null || enc.length < best.length) best = enc;
    model = modelFromTokens(tk);
  }
  return best;
}

// Encode raw bytes with the JS deflate encoder. Returns a full zlib stream.
export function deflateJS(raw, maxChain = 128) {
  // pass 1: fixed-cost lazy tokenization
  const tk1 = new Tokenizer(raw).run(maxChain, fixedCostModel());
  // pass 2: cost model from pass 1, re-tokenize
  const model = modelFromTokens(tk1);
  const tk = new Tokenizer(raw).run(maxChain, model);
  // choose the pass with fewer estimated bits (simple proxy: token count + match coverage)
  const useTk = tk.ntok <= tk1.ntok ? tk : tk1;
  return encodeTokens(raw, useTk);
}

// Size of zlib's deflate of raw at a level/strategy (full zlib stream).
export function zlibSize(raw, level, strategy) {
  return deflateSync(raw, { level, memLevel: 9, strategy }).length;
}

// Best deflate of raw: tries zlib level 9 with several strategies + the JS
// encoders (lazy + optimal parsing); returns the smallest full zlib stream.
export function deflateBest(raw, maxChain = 128) {
  let best = null;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE, constants.Z_FIXED]) {
    const s = deflateSync(raw, { level: 9, memLevel: 9, strategy });
    if (best === null || s.length < best.length) best = s;
  }
  try {
    const js = deflateJS(raw, maxChain);
    if (js.length < best.length) best = js;
  } catch (e) {
    // JS encoder failure must never lose the zlib answer.
  }
  try {
    const dp = deflateDP(raw, 512);
    if (dp.length < best.length) best = dp;
  } catch (e) {
    // DP failure must never lose the zlib/JS answer.
  }
  return new Uint8Array(best.buffer, best.byteOffset, best.length);
}

// Screening deflate (level 6, default strategy) — mirrors the scale screen's cost.
export function screenDeflate(raw) {
  return deflateSync(raw, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
}

