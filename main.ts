// main.ts — png-squeeze entry (Sari, Hunter Office). Node 22, built-ins only.
// One run answers all 8 instances: decode -> screen forms/filters -> best
// deflate -> self-check every pixel -> write /output/<id>/image.png.
// Deterministic: fixed work per image, no clock, no randomness, no environment
// as a source of variation (only the harness's own input/output dir variables).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, constants } from 'node:zlib';
import { decodePng, filterRow, ihdrOf, pngOf } from './png.mjs';
import { screen, pngOfForm } from './squeeze.mjs';
import { deflateBest } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = process.env.MAKEFUN_DEBUG === '1';

// Safe fallback: RGBA, every row Paeth-filtered, zlib level 9 (the house
// baseline's own shape). Always exact, always in the stated format.
function fallbackPng(rgba, width, height) {
  const bpp = 4;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const zlib = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return pngOf([
    ['IHDR', ihdrOf(width, height, 6)],
    ['IDAT', new Uint8Array(zlib)],
    ['IEND', new Uint8Array(0)],
  ]);
}

function samePixels(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  let inputBytes;
  try {
    inputBytes = new Uint8Array(readFileSync(inPath));
  } catch {
    continue; // nothing to answer with; leave the instance to the next layer
  }
  const image = decodePng(inputBytes);
  if (!image.ok) {
    // Input unreadable (should not happen): copy it verbatim so the instance
    // is at least answered in format.
    writeFileSync(outPath, inputBytes);
    continue;
  }
  const { rgba, width, height } = image;
  let answer = null;
  try {
    const winner = screen(rgba, width, height);
    const idat = deflateBest(winner.data);
    answer = pngOfForm(width, height, winner.form, idat);
    if (DEBUG) console.error(id, 'form', winner.form.colourType, 'filter', winner.choice, 'bytes', answer.length);
  } catch {
    answer = null;
  }
  // Self-check: decode the answer and compare EVERY pixel (including the RGB
  // of fully transparent pixels). A failure falls back to the safe encoder.
  let ok = false;
  if (answer !== null) {
    const back = decodePng(answer);
    ok = back.ok && back.width === width && back.height === height && samePixels(back.rgba, rgba);
  }
  if (!ok) {
    try {
      answer = fallbackPng(rgba, width, height);
      const back = decodePng(answer);
      ok = back.ok && samePixels(back.rgba, rgba);
    } catch {
      ok = false;
    }
  }
  if (!ok) answer = inputBytes; // last resort: the stored input copy (exact, 0 points)
  writeFileSync(outPath, answer);
}
