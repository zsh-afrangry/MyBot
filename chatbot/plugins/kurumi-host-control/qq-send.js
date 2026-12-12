import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRuntimeConfigReader} from 'openclaw/plugin-sdk/runtime-config-snapshot';
import {assertToolAccess} from '../../packages/access-control/index.js';
import {resolveHostPathsConfig, validateHostPathsConfig, buildRedlineSet, resolveSafeUserPath, isRedlineFilename} from '../../packages/host-paths/index.js';
import {createQqDelivery, MAX_PRIVATE_FILE_BYTES} from '../../packages/qq-delivery/index.js';
import {imageType, IMAGE_TYPES, MAX_IMAGE_BYTES} from '../../packages/qq-delivery/image.js';
import {createRuntimeTraceSink} from '../../packages/observability/index.js';
import {createToolTrace} from '../../packages/observability/tool-trace.js';

export const KURUMI_QQ_SEND = {
  name: 'kurumi_qq_send', label: '发送工作区文件到 QQ',
  description: '主人私聊专用。将当前主机允许目录内的图片、动图或普通文件发送给主人本人。auto 会按图片格式和大小选择图片或文件；最多 8 张图片，普通文件一次发送一个。',
  parameters: {type: 'object', additionalProperties: false, properties: {
    path: {type: 'string', minLength: 1, maxLength: 4096},
    paths: {type: 'array', minItems: 1, maxItems: 8, items: {type: 'string', minLength: 1, maxLength: 4096}},
    mode: {type: 'string', enum: ['auto', 'image', 'file'], default: 'auto'},
    fileName: {type: 'string', minLength: 1, maxLength: 160},
    text: {type: 'string', maxLength: 500},
  }},
};
const json = value => ({content: [{type: 'text', text: JSON.stringify(value)}], details: value});
const hashFile = (fd, size) => {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  while (position < size) { const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size-position), position); if (!n) throw Error('file_changed'); hash.update(buf.subarray(0,n)); position += n; }
  return hash.digest('hex');
};

export function registerQqSend(api, deliveryFactory = createQqDelivery) {
  const currentConfig = createRuntimeConfigReader(api.config);
  const trace = createToolTrace(['kurumi_qq_send']); trace.attach(api);
  const stateRoot = api.runtime?.state?.resolveStateDir?.();
  const emit = api.registrationMode === undefined || api.registrationMode === 'full'
    ? createRuntimeTraceSink('trace-events.jsonl', {stateRoot}).emit : () => {};
  api.registerTool({contextVersion: 2, create: ctx => ({...KURUMI_QQ_SEND, async execute(callId, args = {}, signal) {
    const currentCfg = () => ctx.getRuntimeConfig?.() ?? currentConfig();
    const check = () => {
      const actor = assertToolAccess(ctx, currentCfg(), 'kurumi_qq_send', args);
      if (!actor.owner) throw Object.assign(Error('owner_only'), {code: 'capability_not_allowed'});
      ctx.assertInvocationCurrent(); signal?.throwIfAborted(); return actor;
    };
    let mode = args.mode ?? 'auto', files = [], status = 'failed', replayed = false;
    try {
      const actor = check();
      if (Object.keys(args).some(key => !['path', 'paths', 'mode', 'fileName', 'text'].includes(key))) throw Object.assign(Error('Unknown QQ file send option'), {code: 'invalid_arguments'});
      const paths = (typeof args.path === 'string' ? 1 : 0) + (Array.isArray(args.paths) ? 1 : 0);
      if (paths !== 1 || (args.path !== undefined && args.paths !== undefined)) throw Object.assign(Error('Provide exactly one of path or paths'), {code: 'invalid_arguments'});
      const inputs = args.path !== undefined ? [args.path] : args.paths;
      if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 8 || !['auto','image','file'].includes(mode)
        || (args.fileName !== undefined && (mode !== 'file' || inputs.length !== 1))) throw Object.assign(Error('Invalid QQ file send arguments'), {code: 'invalid_arguments'});
      const rawPaths = resolveHostPathsConfig(currentCfg());
      if (!rawPaths) throw Object.assign(Error('File paths are not configured'), {code: 'files_not_configured'});
      const hostPaths = validateHostPathsConfig(rawPaths, {stateRoot});
      const redlines = buildRedlineSet(hostPaths, stateRoot);
      const roots = [hostPaths.defaultWorkspace, hostPaths.homeDir].filter(Boolean);
      if (!roots.length) throw Object.assign(Error('File paths are not configured'), {code: 'files_not_configured'});
      for (const input of inputs) {
        const target = resolveSafeUserPath(input, hostPaths, redlines, {allowRootItself: false});
        if (!target.exists) throw Object.assign(Error('File not found'), {code: 'files_not_found'});
        if (target.symlink || isRedlineFilename(path.basename(target.canonicalPath))) throw Object.assign(Error('File path is unavailable'), {code: target.symlink ? 'files_symlink_not_allowed' : 'files_redline_denied'});
        const fd = fs.openSync(target.canonicalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const info = fs.fstatSync(fd);
          const real = fs.realpathSync(`/proc/self/fd/${fd}`);
          const verified = resolveSafeUserPath(real, hostPaths, redlines, {allowRootItself: false});
          if (!info.isFile() || verified.canonicalPath !== real) throw Object.assign(Error('Select a regular file'), {code: 'files_not_regular_file'});
          if (info.size <= 0) throw Object.assign(Error('Empty files cannot be sent'), {code: 'empty_file'});
          if (info.size > MAX_PRIVATE_FILE_BYTES) throw Object.assign(Error('File exceeds 50 MiB'), {code: 'file_size_limit_exceeded'});
          const header = Buffer.alloc(Math.min(info.size, 64)); fs.readSync(fd, header, 0, header.length, 0);
          let bytes;
          if (info.size <= MAX_IMAGE_BYTES) {
            bytes = Buffer.alloc(info.size); let offset = 0;
            while (offset < bytes.length) { const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!n) throw Error('file_changed'); offset += n; }
          }
          files.push({path: real, sizeBytes: info.size, sha256: hashFile(fd, info.size), contentType: imageType(header), header, bytes});
        } finally { fs.closeSync(fd); }
      }
      const allImages = files.every(file => file.contentType && IMAGE_TYPES.includes(file.contentType) && file.sizeBytes <= MAX_IMAGE_BYTES);
      if (mode === 'image' && !files.every(file => file.contentType && IMAGE_TYPES.includes(file.contentType) && file.sizeBytes <= MAX_IMAGE_BYTES))
        throw Object.assign(Error('Image mode requires PNG, JPEG, GIF or WEBP files up to 8 MiB each'), {code: 'invalid_image'});
      let resolvedMode = mode;
      if (mode === 'auto') resolvedMode = allImages && args.fileName === undefined ? 'image' : 'file';
      if (resolvedMode === 'file' && files.length !== 1) throw Object.assign(Error('Send files one by one, or compress each image to 8 MiB or less'), {code: 'multiple_files_require_images'});
      const runId = trace.resolve(ctx, callId, 'kurumi_qq_send');
      if (!ctx.sessionId || !runId) throw Object.assign(Error('This send has no current QQ request trace'), {code: 'qq_send_request_required'});
      if (args.fileName !== undefined && resolvedMode !== 'file') throw Object.assign(Error('fileName is only valid for a single file'), {code: 'invalid_arguments'});
      const canonicalPaths = files.map(file => file.path);
      const key = createHash('sha256').update(JSON.stringify([actor.id, ctx.sessionId, runId, resolvedMode, canonicalPaths, files.map(x=>x.sha256), args.fileName ?? '', args.text ?? ''])).digest('hex');
      const delivery = deliveryFactory(currentCfg), to = 'user:' + actor.id;
      let sent;
      if (resolvedMode === 'image') {
        const images = files.map(file => ({bytes: file.bytes, contentType: file.contentType}));
        sent = await delivery.sendImages({to, images, text: args.text ?? '', key, signal, assertDirectAdapterHandoff: check});
        replayed = Boolean(sent.replayed);
      } else {
        const file = files[0];
        sent = await delivery.sendFile({kind: 'workspace', to, filePath: file.path, fileName: args.fileName ?? path.basename(file.path), contentType: 'application/octet-stream', allowedRoots: roots,
          redlineChecker: candidate => resolveSafeUserPath(candidate, hostPaths, redlines, {allowRootItself: false}), text: args.text ?? '', key, signal, assertDirectAdapterHandoff: check});
        replayed = Boolean(sent.replayed);
      }
      status = 'sent';
      const oversizedImageNote = mode === 'auto' && resolvedMode === 'file'
        && files[0].contentType && IMAGE_TYPES.includes(files[0].contentType) && files[0].sizeBytes > MAX_IMAGE_BYTES
        ? (files[0].contentType === 'image/gif'
          ? 'GIF exceeded the 8 MiB QQ image limit and was sent as a file.'
          : 'Image exceeded the 8 MiB QQ image limit and was sent as a file.')
        : undefined;
      const result = {
        ok: true, mode: resolvedMode, count: files.length, replayed,
        ...(Array.isArray(sent?.messageIds) ? {messageIds: sent.messageIds} : {}),
        ...(sent?.messageId ? {messageId: sent.messageId} : {}),
        ...(sent?.fileId !== undefined ? {fileId: sent.fileId} : {}),
        ...(oversizedImageNote ? {note: oversizedImageNote} : {}),
      };
      emit({source: 'files', kind: 'qq.workspace_send', correlation: {sessionId: ctx.sessionId, runId, toolCallId: callId}, data: {mode: resolvedMode, count: files.length, totalBytes: files.reduce((n,x)=>n+x.sizeBytes,0), replayed, status}});
      return json(result);
    } catch (error) {
      status = 'failed';
      emit({source: 'files', kind: 'qq.workspace_send', data: {mode, count: files.length, totalBytes: files.reduce((n,x)=>n+x.sizeBytes,0), replayed, status}});
      return json({ok: false, code: error.code ?? 'qq_send_failed', message: error.message ?? 'QQ file send failed'});
    }
  }})}, {name: 'kurumi_qq_send', optional: true});
}
