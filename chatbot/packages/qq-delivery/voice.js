// Controlled QQ private voice record (PTT) delivery. Contract: docs/40.
import {pathToFileURL} from 'node:url';
import {resolveControlledFile} from './files.js';
import {sendSegments} from './transport.js';

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const VOICE_TYPES = Object.freeze([
  'audio/ogg',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/amr',
  'audio/silk',
]);
export const voiceDeliveryPrefix = 'voice:';

export async function sendVoice({
  cfg,
  to,
  filePath,
  contentType,
  key,
  signal,
  dailyLimit = 20,
  assertDirectAdapterHandoff,
  allowedRoots,
}) {
  signal?.throwIfAborted();
  if (typeof key !== 'string' || !key || key.length > 512) {
    throw Object.assign(Error('Stable voice delivery key required'), {code: 'invalid_delivery_key'});
  }
  if (typeof contentType !== 'string' || !VOICE_TYPES.includes(contentType)) {
    throw Object.assign(Error(`Unsupported QQ voice contentType: ${String(contentType)}`), {code: 'unsupported_voice_type'});
  }
  const {canonicalPath} = resolveControlledFile(filePath, allowedRoots, MAX_VOICE_BYTES);
  const segments = [{type: 'record', data: {file: pathToFileURL(canonicalPath).href}}];
  return sendSegments(cfg, to, segments, voiceDeliveryPrefix + key, {
    signal,
    assertDirectAdapterHandoff,
    reportReplay: true,
    timeoutMs: 60000,
    quota: {prefix: voiceDeliveryPrefix, limit: dailyLimit},
  });
}
