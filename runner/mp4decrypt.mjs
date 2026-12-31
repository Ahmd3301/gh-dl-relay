// mp4decrypt (Bento4 1.6.0, Linux x86-64) is vendored in this repository
// as base64 text under tools/, so no run ever downloads it. It is decoded
// once per run into the temp directory. On Linux the 20260628 build of
// N_m3u8DL-RE only accepts the plain name mp4decrypt on PATH (or beside
// itself): mp4decrypt.exe, or a path passed with
// --decryption-binary-path alone, still reports "mp4decrypt not found".
// Both names are written; the plain name is the one handed over and its
// directory goes on PATH. This lives in its own module, imported by both
// server.mjs (at startup) and flow.mjs (at download time), so a rework of
// either file alone cannot silently drop it again.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cached = null;

export function ensureMp4decrypt() {
  if (cached && existsSync(cached)) return cached;
  const here = dirname(fileURLToPath(import.meta.url));
  const encoded = readFileSync(join(here, '..', 'tools', 'mp4decrypt.exe.b64'), 'utf8');
  const bytes = Buffer.from(encoded, 'base64');
  const target = join(tmpdir(), 'mp4decrypt');
  writeFileSync(target, bytes);
  chmodSync(target, 0o755);
  writeFileSync(join(tmpdir(), 'mp4decrypt.exe'), bytes);
  chmodSync(join(tmpdir(), 'mp4decrypt.exe'), 0o755);
  if (!(process.env.PATH || '').split(':').includes(tmpdir())) {
    process.env.PATH = `${tmpdir()}:${process.env.PATH || ''}`;
  }
  cached = target;
  return target;
}
