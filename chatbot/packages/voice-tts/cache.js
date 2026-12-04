// Bounded atomic disk cache for synthesized voice files. Contract: docs/40.
import {createHash} from 'node:crypto';
import {mkdir, readdir, rename, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';

export const FORMAT_INFO = Object.freeze({
  wav: Object.freeze({ext: 'wav', mime: 'audio/wav'}),
  mp3: Object.freeze({ext: 'mp3', mime: 'audio/mpeg'}),
  ogg: Object.freeze({ext: 'ogg', mime: 'audio/ogg'}),
});

export function cacheKey(limitedId, ratePercent, text) {
  return createHash('sha256')
    .update(JSON.stringify([limitedId, ratePercent, text]))
    .digest('hex');
}

export function cachePath(cacheRoot, key, format) {
  const info = FORMAT_INFO[format];
  if (!info) throw Error(`Unsupported voice cache format: ${String(format)}`);
  return path.join(cacheRoot, `${key}.${info.ext}`);
}

export async function ensureCacheDir(cacheRoot) {
  await mkdir(cacheRoot, {recursive: true, mode: 0o700});
  return cacheRoot;
}

export async function writeAtomically(target, bytes) {
  const staging = `${target}.${process.pid}.${Date.now()}.part`;
  try {
    await writeFile(staging, bytes, {mode: 0o600});
    await rename(staging, target);
  } catch (error) {
    await rm(staging, {force: true}).catch(() => {});
    throw error;
  }
}

export async function pruneCache(cacheRoot, {maxFiles = 200, maxBytes = 64 * 1024 * 1024} = {}) {
  let names;
  try {
    names = await readdir(cacheRoot);
  } catch {
    return;
  }
  const entries = [];
  for (const name of names) {
    if (name.endsWith('.part')) continue;
    const full = path.join(cacheRoot, name);
    try {
      const st = await stat(full);
      if (st.isFile()) entries.push({full, size: st.size, mtimeMs: st.mtimeMs});
    } catch {}
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  let remaining = entries.length;
  for (const entry of entries) {
    if (remaining <= maxFiles && totalBytes <= maxBytes) break;
    await rm(entry.full, {force: true}).catch(() => {});
    remaining--;
    totalBytes -= entry.size;
  }
}
