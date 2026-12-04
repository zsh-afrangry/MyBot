// Discover media from validated public snapshots. Model parameters never become download paths.
import {MODULES, ORIGIN, fail, normalize, object, publicMediaPath} from './policy.js';
import {digest} from './store.js';

export const VIDEO_PAGE = ORIGIN + '/videos';
const IMAGE_FIELD = /(?:image|icon|illustration|cover|portrait|sprite|picture|avatar|thumbnail|poster|banner|artwork)/iu;
const AUDIO_FIELD = /(?:audio|voice|sound)/iu;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/iu;
const AUDIO_PATH = /\.(?:ogg|oga|opus)$/iu;
const REF_FIELD = /^(?:url|src|path|href|file|original|originalUrl)$/iu;
const VIDEO_ID = /^[^\s/\\?#]{1,128}$/u;

export function validVideoId(id) {
  return typeof id === 'string' && VIDEO_ID.test(id);
}
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim() !== '');
const brief = (...values) => firstText(...values)?.slice(0, 320);
const positive = value => Number.isFinite(value) && value > 0 ? value : undefined;
const hint = (row, context) => {
  const label = brief(row.label, row.title, row.name, row.caption, row.alt) ?? context.label;
  return {
    ...context, label,
    text: brief(row.text, row.transcript, row.subtitle, row.lineText) ?? context.text,
    width: positive(row.width) ?? context.width,
    height: positive(row.height) ?? context.height,
    duration: positive(row.duration) ?? positive(row.durationSeconds) ?? context.duration,
    mime: firstText(row.contentType, row.mimeType, row.mime) ?? context.mime,
  };
};

export function detailMedia(detail) {
  const items = new Map();
  const stack = [{value: detail, context: {label: brief(detail.title)}, pointer: ''}];
  while (stack.length) {
    const {value, context, pointer} = stack.pop();
    if (typeof value === 'string') {
      const url = publicMediaPath(value);
      if (!url || url.startsWith('/api/video/')) continue;
      const kind = AUDIO_PATH.test(url) ? 'audio' : IMAGE_PATH.test(url) ? 'image'
        : context.kind ?? (context.mime?.startsWith('audio/') ? 'audio' : context.mime?.startsWith('image/') ? 'image' : undefined);
      if (!kind) continue;
      const {role, label, text, width, height, duration} = context;
      const mediaId = digest([detail.module, detail.id, kind, url, role, kind === 'audio' ? [label, text] : null]);
      if (!items.has(mediaId)) items.set(mediaId, {mediaId, kind, url, role: role ?? kind, label,
        ...(kind === 'audio' ? {text, duration} : {width, height}), path: pointer});
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const current = object(value) ? hint(value, context) : context;
    for (const [key, child] of Object.entries(value).reverse()) {
      const kind = AUDIO_FIELD.test(key) ? 'audio' : IMAGE_FIELD.test(key) ? 'image' : undefined;
      const inherited = /^\d+$/u.test(key) || REF_FIELD.test(key);
      const childContext = kind ? {...current, kind, role: key}
        : inherited ? current : {...current, role: current.role ?? key};
      stack.push({value: child, context: childContext, pointer: pointer + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')});
    }
  }
  return [...items.values()];
}

function linkedVideoTarget(value) {
  const row = object(value) ? value : {href: value};
  const link = firstText(row.href, row.path, row.url, row.targetUrl, row.route,
    typeof row.module === 'string' && typeof row.id === 'string' ? '/' + row.module + '/' + row.id : undefined);
  const href = link?.startsWith(ORIGIN + '/') ? link.slice(ORIGIN.length) : link;
  const match = /^\/([a-z]+)\/([A-Za-z0-9][A-Za-z0-9_-]{0,95})\/?$/u.exec(href ?? '');
  if (!match || !Object.hasOwn(MODULES, match[1])) return null;
  const [, module, id] = match;
  const title = brief(row.title, row.targetTitle, row.entityTitle, row.taskTitle, row.name, row.label, row.text);
  return {href: '/' + module + '/' + id, module, id, ...(title ? {title} : {}), ...(brief(row.label) ? {label: brief(row.label)} : {})};
}
export function videoCatalog(rows) {
  const ids = new Set();
  const items = rows.map(row => {
    if (!object(row) || !validVideoId(row.id) || ids.has(row.id) || typeof row.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/iu.test(row.sha256) || !firstText(row.title)) fail('invalid_response');
    const sha256 = row.sha256.toLowerCase(), url = publicMediaPath(row.url);
    if (url !== '/api/video/v1/' + sha256) fail('invalid_response');
    ids.add(row.id);
    const width = positive(row.width) ?? null, height = positive(row.height) ?? null;
    const poster = publicMediaPath(row.posterUrl);
    return {id: row.id, videoId: row.id, kind: 'video', sha256, url,
      title: brief(row.title), groupLabel: brief(row.groupLabel) ?? null,
      sourceGroup: brief(row.sourceGroup) ?? null,
      sourcePackageVersion: typeof row.sourcePackageVersion === 'number' ? row.sourcePackageVersion : brief(row.sourcePackageVersion) ?? null,
      audioNote: brief(row.audioNote) ?? null, duration: positive(row.duration) ?? null,
      width, height, fps: positive(row.fps) ?? null, resolution: width && height ? width + '×' + height : null,
      posterUrl: poster !== url ? poster : null,
      targets: Array.isArray(row.targets) ? row.targets.map(linkedVideoTarget).filter(Boolean) : []};
  });
  return {items};
}
export function compareVideos(a, b) {
  const label = row => normalize(row.title) + '\0' + normalize(row.groupLabel);
  const score = row => {
    const shortEdge = Math.min(row.width, row.height);
    return shortEdge === 720 ? 0 : shortEdge === 1080 ? 1 : shortEdge > 0 && shortEdge < 1080 ? 2 : shortEdge > 0 ? 3 : 4;
  };
  return label(a).localeCompare(label(b)) || score(a) - score(b) || a.id.localeCompare(b.id);
}
export function videoSizeDetail({title, groupLabel, duration, width, height, posterUrl}) {
  return {title, groupLabel, duration, width, height, posterUrl, wikiUrl: VIDEO_PAGE};
}
