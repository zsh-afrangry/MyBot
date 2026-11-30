export const MEDIA_TOOL = 'kurumi_media';
export const MEDIA_WRITE_TOOL = 'kurumi_media_interaction';
export const MEDIA_CONFIRMATION_DOMAIN = 'media_interaction';
export const VIDEO_ID = /^BV[0-9A-Za-z]{10}$/u;
export const DYNAMIC_ID = /^opus-([1-9][0-9]{0,19})$/u;
export const isBilibiliId = value => typeof value === 'string' && (VIDEO_ID.test(value) || DYNAMIC_ID.test(value));
export const isMediaToken = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/u.test(value);
export const SHORT_HOST = 'b23.tv';
export const DISCOVERY_SOURCES = ['popular', 'recommendations', 'following', 'search'];
const VIDEO_HOST = 'www.bilibili.com';
const VIDEO_HOSTS = new Set([VIDEO_HOST, 'm.bilibili.com', 'bilibili.com']);
const MAX_AID = 2 ** 51 - 1;

export class MediaError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function videoLink(input, {short = true} = {}) {
  if (typeof input !== 'string' || input.length > 2048 || /[\\\s\u0000-\u001F\u007F]/u.test(input)) {
    throw new MediaError('invalid_link');
  }
  let url;
  try { url = new URL(input); } catch { throw new MediaError('invalid_link'); }
  if (!/^https:\/\/(?:(?:www\.|m\.|t\.)?bilibili\.com|b23\.tv)\//iu.test(input)
      || /(?:^|\/)(?:\.{1,2}|%2e(?:%2e|\.)?|\.%2e)(?:\/|[?#]|$)/iu.test(input.split(/[?#]/u, 1)[0])
      || url.protocol !== 'https:' || url.username || url.password || url.port) throw new MediaError('invalid_link');
  if (short && url.hostname === SHORT_HOST && /^\/[A-Za-z0-9]{1,24}\/?$/u.test(url.pathname)) {
    return {shortUrl: 'https://' + SHORT_HOST + url.pathname};
  }
  const dynamicPath = url.hostname === 't.bilibili.com' ? /^\/([1-9][0-9]{0,19})\/?$/u
    : VIDEO_HOSTS.has(url.hostname) ? /^\/opus\/([1-9][0-9]{0,19})\/?$/u : null;
  const dynamic = dynamicPath?.exec(url.pathname);
  if (dynamic && !url.searchParams.has('p')) {
    return {id: 'opus-' + dynamic[1], part: 1, url: 'https://' + VIDEO_HOST + '/opus/' + dynamic[1]};
  }
  const match = /^\/video\/(BV[0-9A-Za-z]{10}|av([1-9][0-9]{0,15}))\/?$/u.exec(url.pathname);
  const parts = url.searchParams.getAll('p');
  const part = parts[0] ?? '1';
  if (!VIDEO_HOSTS.has(url.hostname) || !match || parts.length > 1 || !/^[1-9][0-9]{0,5}$/u.test(part)) {
    throw new MediaError('invalid_link');
  }
  const [, id, aid] = match;
  if (aid) {
    if (Number(aid) > MAX_AID) throw new MediaError('invalid_link');
    return {aid, part: Number(part), url: 'https://' + VIDEO_HOST + '/video/' + id + '/' + (part === '1' ? '' : '?p=' + part)};
  }
  return videoRef(id, Number(part));
}

export function videoRef(id, part) {
  if (typeof id !== 'string' || !VIDEO_ID.test(id) || !Number.isInteger(part) || part < 1 || part > 999999) {
    throw new MediaError('invalid_video');
  }
  return {id, part, url: 'https://' + VIDEO_HOST + '/video/' + id + '/' + (part === 1 ? '' : '?p=' + part)};
}

export function mediaDiscovery({source = 'popular', keyword} = {}) {
  const clean = typeof keyword === 'string' ? keyword.trim() : '';
  if (!DISCOVERY_SOURCES.includes(source)
      || (source === 'search' ? !clean || Array.from(clean).length > 80 : keyword !== undefined)) {
    throw new MediaError('invalid_discovery');
  }
  return source === 'search' ? {source, keyword: clean} : {source};
}

export const READ_FAILURES = new Set(['not_found', 'login_required', 'challenge', 'rate_limited', 'provider_unavailable',
  'no_storyboard', 'audio_unavailable']);
const EVIDENCE_KINDS = new Set(['subtitle', 'visual', 'audio']);

export function readEvidence(entries) {
  if (!Array.isArray(entries)) throw new MediaError('invalid_response');
  return entries.slice(0, 16).map((item, index) => {
    if (!item || !EVIDENCE_KINDS.has(item.kind)
        || !Number.isFinite(item.fromSeconds) || !Number.isFinite(item.toSeconds)
        || item.fromSeconds < 0 || item.toSeconds < item.fromSeconds
        || typeof item.text !== 'string' || !item.text.trim()) throw new MediaError('invalid_response');
    return {id: 'e' + (index + 1), kind: item.kind, fromSeconds: item.fromSeconds,
      toSeconds: item.toSeconds, text: item.text.slice(0, 2000)};
  });
}
