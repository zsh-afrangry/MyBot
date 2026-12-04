// Bounded public files and an injected delivery port. Delivery paths stay leased until the adapter returns.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {semaphore} from './client.js';
import {fail} from './policy.js';
import {digest, privateDirectory} from './store.js';
import {videoSizeDetail} from './media-content.js';

/**
 * @typedef {{to: string, key: string, signal: AbortSignal, dailyLimit?: number, assertDirectAdapterHandoff: () => void}} DeliveryRequest
 * @typedef {{channel: 'kurumi-qq', replayed?: boolean}} DeliveryReceipt
 * @typedef {{bytes: Buffer, contentType: 'image/png'|'image/jpeg'|'image/gif'|'image/webp', fileName?: string}} DeliveryImage
 * @typedef {object} PromiliaDeliveryAdapter
 * @property {(request: DeliveryRequest & {images: DeliveryImage[], text?: string}) => Promise<DeliveryReceipt & {messageIds: string[]}>} sendImages
 * @property {(request: DeliveryRequest & {filePath: string, fileName: string, contentType: string, kind: 'audio'|'video'|'document', text?: string, allowedRoots: string[]}) => Promise<DeliveryReceipt & {messageId?: string, fileId?: string}>} sendFile
 * @property {(request: DeliveryRequest & {filePath: string, contentType: 'audio/ogg'|'audio/mpeg'|'audio/amr', allowedRoots: string[]}) => Promise<DeliveryReceipt & {messageId: string}>} [sendVoice]
 */

const execFileAsync = promisify(execFile);
const MiB = 1024 * 1024;
export const IMAGE_LIMIT = 4;
export const SHORT_VOICE_SECONDS = 30;
const LIMIT = {image: 8 * MiB, audio: 16 * MiB, video: 50 * MiB};
const INPUT_LIMIT = {...LIMIT, image: 24 * MiB};
const TYPES = {png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ogg: 'audio/ogg', mp3: 'audio/mpeg', webm: 'video/webm', mp4: 'video/mp4'};
const INPUT = {image: ['png', 'jpg', 'gif', 'webp'], audio: ['ogg'], video: ['webm']};
const OUTPUT = {image: 'png', audio: 'mp3', video: 'mp4'};
const MANAGED = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp|ogg|mp3|webm|mp4)$/u;
const STAGING = /^\.partial-[0-9a-f-]+\.[a-z0-9]+$/u;
const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const at = (bytes, start, value) => bytes.subarray(start, start + value.length).equals(value);
const prefix = (bytes, ...signature) => at(bytes, 0, Buffer.from(signature));
const ascii = (bytes, start, value) => at(bytes, start, Buffer.from(value));

function matches(bytes, ext) {
  switch (ext) {
    case 'png': return prefix(bytes, 0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10);
    case 'jpg': return prefix(bytes, 0xff, 0xd8, 0xff);
    case 'gif': return ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a');
    case 'webp': return ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP');
    case 'ogg': return ascii(bytes, 0, 'OggS');
    case 'mp3': return ascii(bytes, 0, 'ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    case 'webm': return prefix(bytes, 0x1a, 0x45, 0xdf, 0xa3);
    case 'mp4': return ascii(bytes, 4, 'ftyp');
    default: return false;
  }
}

function tooLarge(item) {
  fail('media_' + item.kind + '_too_large', item.kind === 'video' ? videoSizeDetail(item) : undefined);
}

// Opus and Vorbis store the decoded sample position in Ogg page headers.
function oggDuration(bytes) {
  let rate, preSkip = 0, granule = 0n, serial;
  for (let offset = 0; offset + 27 <= bytes.length;) {
    if (!ascii(bytes, offset, 'OggS')) return undefined;
    const segments = bytes[offset + 26], body = offset + 27 + segments;
    if (body > bytes.length) return undefined;
    let end = body;
    for (let i = offset + 27; i < body; i++) end += bytes[i];
    if (end > bytes.length) return undefined;
    const stream = bytes.readUInt32LE(offset + 14);
    if (offset === 0) {
      if (end - body >= 12 && ascii(bytes, body, 'OpusHead')) {
        rate = 48000;
        preSkip = bytes.readUInt16LE(body + 10);
      } else if (end - body >= 16 && bytes[body] === 1 && ascii(bytes, body + 1, 'vorbis')) {
        rate = bytes.readUInt32LE(body + 12);
      }
      if (!rate) return undefined;
      serial = stream;
    }
    if (stream !== serial) return undefined;
    const samples = bytes.readBigInt64LE(offset + 6);
    if (samples >= 0n) granule = samples;
    if (end === bytes.length && (bytes[offset + 5] & 4) && granule > preSkip) return (Number(granule) - preSkip) / rate;
    offset = end;
  }
  return undefined;
}

export async function transcodeMedia({kind, inputPath, outputPath, maxBytes, signal}, {binary = 'ffmpeg'} = {}) {
  const settings = {
    image: {input: 'webp_pipe', output: ['-map', '0:v:0', '-vf', "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease",
      '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2', '-update', '1']},
    audio: {input: 'ogg', output: ['-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3']},
    video: {input: 'matroska', output: ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-threads', '2', '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', '-f', 'mp4']},
  }[kind];
  try {
    // A size-truncated encode must remain above the delivery limit so it is rejected even on exit 0.
    await execFileAsync(binary, ['-nostdin', '-v', 'error', '-xerror', '-y', '-protocol_whitelist', 'file',
      '-f', settings.input, '-threads', '2', '-i', inputPath, '-map_metadata', '-1', ...settings.output,
      '-fs', String(maxBytes + MiB), outputPath], {signal, timeout: 120000, maxBuffer: 64 * 1024});
  } catch {
    if (signal?.aborted) fail('cancelled');
    fail('media_transcode_failed');
  }
}

export class MediaCache {
  constructor(root, {download, transcoder = transcodeMedia, maxBytes = 256 * MiB} = {}) {
    this.dir = path.resolve(root, 'media');
    this.download = download;
    this.transcoder = transcoder;
    this.maxBytes = maxBytes;
    this.slot = semaphore(1);
  }
  use(signal, fn) {
    return this.slot(signal, async () => {
      if (!this.ready) {
        privateDirectory(this.dir);
        this.prune(0);
        this.ready = true;
      }
      return fn();
    });
  }
  prune(incoming) {
    if (incoming > this.maxBytes) fail('media_cache_full');
    const files = [];
    let bytes = incoming;
    for (const name of fs.readdirSync(this.dir)) {
      if (!MANAGED.test(name) && !STAGING.test(name)) continue;
      const file = path.join(this.dir, name), stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      if (STAGING.test(name)) {
        if (Date.now() - stat.mtimeMs > 3600000) fs.unlinkSync(file);
        continue;
      }
      files.push({file, stat});
      bytes += stat.size;
    }
    files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.file.localeCompare(b.file));
    const excess = files.length - (incoming ? 127 : 128);
    for (const [index, {file, stat}] of files.entries()) {
      if (index >= excess && bytes <= this.maxBytes) break;
      fs.unlinkSync(file);
      bytes -= stat.size;
    }
  }
  get(key, extensions, maxBytes, sha256) {
    for (const ext of extensions) {
      const filePath = path.join(this.dir, key + '.' + ext);
      const stat = fs.lstatSync(filePath, {throwIfNoEntry: false});
      if (!stat) continue;
      if (!stat.isFile()) fail('media_cache_invalid');
      const bytes = stat.size <= maxBytes ? fs.readFileSync(filePath) : null;
      if (bytes && matches(bytes, ext) && (!sha256 || hashBytes(bytes) === sha256)) {
        const now = new Date();
        fs.utimesSync(filePath, now, now);
        return {filePath, ext, bytes, contentType: TYPES[ext]};
      }
      fs.unlinkSync(filePath);
    }
    return null;
  }
  publish(temporary, key, ext, bytes) {
    this.prune(bytes);
    const filePath = path.join(this.dir, key + '.' + ext);
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, filePath);
    return filePath;
  }
  async source(item, snapshotHash, signal) {
    const {kind, url, sha256} = item;
    const key = digest(['public-media/1', kind, url, sha256 ?? snapshotHash]);
    const cached = this.get(key, INPUT[kind], INPUT_LIMIT[kind], sha256);
    if (cached) return cached;
    let bytes;
    try {
      bytes = await this.download(url, {maxBytes: INPUT_LIMIT[kind], signal});
    } catch (error) {
      if (error.code === 'response_too_large') tooLarge(item);
      throw error;
    }
    signal?.throwIfAborted();
    if (bytes.length > INPUT_LIMIT[kind]) tooLarge(item);
    const ext = INPUT[kind].find(type => matches(bytes, type));
    if (!ext || (sha256 && hashBytes(bytes) !== sha256)) fail('media_invalid_response');
    if (kind === 'image' && ext !== 'webp' && bytes.length > LIMIT.image) tooLarge(item);
    const temporary = path.join(this.dir, '.partial-' + randomUUID() + '.' + ext);
    try {
      fs.writeFileSync(temporary, bytes, {flag: 'wx', mode: 0o600});
      return {filePath: this.publish(temporary, key, ext, bytes.length), ext, bytes, contentType: TYPES[ext]};
    } finally {fs.rmSync(temporary, {force: true});}
  }
  async convert(item, raw, sha256, signal) {
    const {kind} = item;
    const ext = OUTPUT[kind], key = digest(['promilia-ffmpeg/1', ext, sha256]), maxBytes = LIMIT[kind];
    const cached = this.get(key, [ext], maxBytes);
    if (cached) return cached;
    const outputPath = path.join(this.dir, '.partial-' + randomUUID() + '.' + ext);
    try {
      try {
        await this.transcoder({kind, inputPath: raw.filePath, outputPath, maxBytes, signal});
      } catch {
        if (signal?.aborted) fail('cancelled');
        fail('media_transcode_failed');
      }
      signal?.throwIfAborted();
      const stat = fs.lstatSync(outputPath, {throwIfNoEntry: false});
      if (!stat?.isFile() || stat.size === 0) fail('media_transcode_failed');
      if (stat.size > maxBytes) tooLarge(item);
      const bytes = fs.readFileSync(outputPath);
      if (!matches(bytes, ext)) fail('media_transcode_failed');
      return {filePath: this.publish(outputPath, key, ext, stat.size), ext, bytes, contentType: TYPES[ext]};
    } finally {fs.rmSync(outputPath, {force: true});}
  }
}

function fileName(item, ext) {
  const label = (item.label ?? item.title ?? 'promilia').replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').trim();
  return Array.from(label || 'promilia').slice(0, 48).join('') + '.' + ext;
}

function validateReceipt(receipt, mode) {
  if (receipt?.channel !== 'kurumi-qq') fail('media_delivery_failed');
  const {channel, messageId, fileId, messageIds, replayed} = receipt;
  const id = value => typeof value === 'string' && value.length > 0;
  if (mode === 'image') {
    if (!Array.isArray(messageIds) || !messageIds.length || !messageIds.every(id)) fail('media_delivery_failed');
    return {channel, messageIds, replayed};
  }
  if (mode === 'voice' && !id(messageId)) fail('media_delivery_failed');
  return {channel, ...(id(messageId) ? {messageId} : {}), ...(id(fileId) ? {fileId} : {}), replayed};
}

/** @param {PromiliaDeliveryAdapter | undefined} delivery */
export async function sendMedia(cache, delivery, items, {actor, args, snapshotHash, signal, check, dailyLimit, reserveImages, turnKey, transcodeWebp}) {
  const [first] = items, {kind} = first;
  let mode = kind === 'audio' ? args.deliveryMode ?? 'auto' : kind;
  if (!delivery) fail('media_delivery_not_configured');
  if (mode === 'voice' && typeof delivery.sendVoice !== 'function') fail('voice_channel_not_ready');
  if ((kind === 'image' && typeof delivery.sendImages !== 'function')
    || ((kind === 'video' || mode === 'file') && typeof delivery.sendFile !== 'function')) fail('media_delivery_not_configured');
  return cache.use(signal, async () => {
    check();
    const prepared = [], hashes = [];
    for (const item of items) {
      const raw = await cache.source(item, snapshotHash, signal);
      const sha256 = hashBytes(raw.bytes);
      hashes.push(sha256);
      if (mode === 'auto') {
        const duration = oggDuration(raw.bytes) ?? item.duration;
        mode = typeof delivery.sendVoice === 'function' && duration > 0 && duration <= SHORT_VOICE_SECONDS ? 'voice' : 'file';
      }
      const needsConversion = kind === 'video' || mode === 'file'
        || (raw.ext === 'webp' && (transcodeWebp || raw.bytes.length > LIMIT.image));
      const file = needsConversion ? await cache.convert(item, raw, sha256, signal) : raw;
      prepared.push({...file, fileName: fileName(item, file.ext)});
    }
    const key = 'promilia:media:' + digest([actor.key, hashes, mode, args.requestKey ?? turnKey ?? null]);
    const common = {to: 'user:' + actor.id, key, signal, dailyLimit, assertDirectAdapterHandoff: check};
    check();
    if (kind === 'image') {
      reserveImages(key, items.length);
      const images = prepared.map(({bytes, contentType, fileName}) => ({bytes, contentType, fileName}));
      const receipt = await delivery.sendImages({...common, images, text: args.text});
      return {...validateReceipt(receipt, mode), kind};
    }
    const [{filePath, fileName: name, contentType}] = prepared;
    const file = {...common, filePath, contentType, allowedRoots: [cache.dir]};
    if (mode === 'voice') {
      try {return {...validateReceipt(await delivery.sendVoice(file), mode), kind, deliveryMode: mode};}
      catch (error) {
        if (error.code === 'voice_channel_not_ready') fail('voice_channel_not_ready');
        throw error;
      }
    }
    if (typeof delivery.sendFile !== 'function') fail('media_delivery_not_configured');
    const receipt = await delivery.sendFile({...file, fileName: name, kind, text: args.text});
    return {...validateReceipt(receipt, mode), kind, ...(kind === 'audio' ? {deliveryMode: mode} : {})};
  });
}
