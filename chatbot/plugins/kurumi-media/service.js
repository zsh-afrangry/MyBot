import {readReplyNotifications} from './interaction.js';
import {isMediaToken, mediaDiscovery, MediaError, READ_FAILURES, readEvidence, VIDEO_ID, videoLink, videoRef} from './policy.js';

const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const unavailable = reason => ({status: 'unavailable', reason});
const closedConnector = {
  async resolveShort() { return unavailable('provider_unavailable'); },
  async discover() { return unavailable('provider_unavailable'); },
  async read() { return unavailable('provider_unavailable'); },
  async discussion() { return unavailable('provider_unavailable'); },
};

export function createMediaService(connector = closedConnector) {
  async function resolve(url, options) {
    let ref = videoLink(url);
    if (ref.shortUrl) {
      const result = await connector.resolveShort(ref.shortUrl, options);
      checkResult(result);
      if (result.status === 'unavailable') throw new MediaError(result.reason);
      // The connector must validate every hop before issuing the next request.
      ref = videoLink(result.location, {short: false});
    }
    if (!ref.aid) return ref;
    if (!connector.resolveAid) throw new MediaError('provider_unavailable');
    const result = await connector.resolveAid(ref.aid, options);
    checkResult(result);
    if (result.status === 'unavailable') throw new MediaError(result.reason);
    if (result.aid !== ref.aid || typeof result.id !== 'string' || !VIDEO_ID.test(result.id)) {
      throw new MediaError('invalid_response');
    }
    return videoRef(result.id, ref.part);
  }

  async function frame(ref, signal) {
    if (!connector.frames) return {...unavailable('provider_unavailable'), video: ref};
    const result = await connector.frames({id: ref.id, part: ref.part}, {signal});
    signal?.throwIfAborted();
    checkResult(result);
    if (result.status === 'unavailable') return {...unavailable(result.reason), video: ref};
    if (result.id !== ref.id || result.part !== ref.part || !Number.isFinite(result.atSeconds) || result.atSeconds < 0
        || typeof result.data !== 'string' || result.data.length > 160000 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/u.test(result.data)) {
      throw new MediaError('invalid_response');
    }
    return {status: 'frame_available', video: ref, atSeconds: result.atSeconds, image: result.data};
  }

  async function collectAudio(ref, signal) {
    let result;
    try {
      result = await connector.audio({id: ref.id, part: ref.part}, {signal});
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MediaError && error.code === 'provider_unavailable') return unavailable(error.code);
      throw error;
    }
    signal?.throwIfAborted();
    checkResult(result);
    if (result.status === 'unavailable') return result;
    if (result.id !== ref.id || result.part !== ref.part) throw new MediaError('invalid_response');
    const evidence = readEvidence(result.evidence);
    if (!evidence.length || evidence.some(item => item.kind !== 'audio')) throw new MediaError('invalid_response');
    return {status: 'read', video: ref, evidence};
  }

  return {
    async frames(url, {signal} = {}) {
      signal?.throwIfAborted();
      const ref = await resolve(url, {signal});
      return frame(ref, signal);
    },
    async discussion(url, {parent, signal} = {}) {
      if (parent !== undefined && !isMediaToken(parent)) throw new MediaError('invalid_floor');
      signal?.throwIfAborted();
      const video = await resolve(url, {signal});
      signal?.throwIfAborted();
      if (!connector.discussion) return unavailable('provider_unavailable');
      const result = await connector.discussion({id: video.id, parent, signal});
      signal?.throwIfAborted();
      checkResult(result);
      if (result.status === 'unavailable') return unavailable(result.reason);
      if (result.id !== video.id || !Array.isArray(result.items) || result.items.length > 30) {
        throw new MediaError('invalid_response');
      }
      const seen = new Set();
      const items = result.items.map(row => {
        if (!isMediaToken(row?.id) || seen.has(row.id) || (parent !== undefined && row.id !== parent)
            || !text(row.author, 100) || !text(row.text, 1000)) throw new MediaError('invalid_response');
        seen.add(row.id);
        return {id: row.id, author: text(row.author, 100), text: text(row.text, 1000)};
      });
      return {status: 'listed', video, items};
    },
    async read(url, {signal, fallbacks = false} = {}) {
      const options = {signal};
      signal?.throwIfAborted();
      const ref = await resolve(url, options);
      signal?.throwIfAborted();
      const result = await connector.read({id: ref.id, part: ref.part}, options);
      signal?.throwIfAborted();
      checkResult(result);
      if (result.status === 'unavailable') return {...unavailable(result.reason), video: ref};
      if (result.id !== ref.id || result.part !== ref.part || !text(result.title, 200) || !text(result.author, 100)) {
        throw new MediaError('invalid_response');
      }
      const evidence = readEvidence(result.evidence);
      const video = {...ref, title: text(result.title, 200), author: text(result.author, 100),
        description: text(result.description, 3000)};
      if (evidence.length) return {status: 'read', video, evidence};
      const reason = result.evidenceReason;
      const missing = reason === 'no_subtitles' || reason === 'evidence_unavailable';
      if (!missing && !['login_required', 'challenge', 'rate_limited'].includes(reason)) {
        throw new MediaError('invalid_response');
      }
      const metadata = {status: 'metadata_only', reason, video, evidence};
      if (!fallbacks || !missing || !VIDEO_ID.test(video.id)) return metadata;
      const audio = connector.audio && await collectAudio(video, signal);
      if (audio?.status === 'read') return audio;
      const visual = await frame(video, signal);
      const fallback = {frame: visual.reason, audio: audio?.reason};
      return visual.status === 'frame_available' ? {...visual, evidence, fallback} : {...metadata, fallback};
    },
    async discover({signal, source, keyword} = {}) {
      signal?.throwIfAborted();
      const query = mediaDiscovery({source, keyword});
      const result = await connector.discover({...query, signal});
      signal?.throwIfAborted();
      checkResult(result);
      if (result.status === 'unavailable') return unavailable(result.reason);
      if (!Array.isArray(result.items) || result.source !== query.source) throw new MediaError('invalid_response');
      const seen = new Set();
      const items = [];
      for (const item of result.items.slice(0, 8)) {
        const ref = videoRef(item.id, 1);
        const title = text(item.title, 200), author = text(item.author, 100);
        if (!title || !author) throw new MediaError('invalid_response');
        if (!seen.has(ref.id)) items.push({...ref, title, author});
        seen.add(ref.id);
      }
      return {status: 'listed', source: result.source, items};
    },
    async notifications(account, {url, signal} = {}) {
      signal?.throwIfAborted();
      if (!isMediaToken(account) || !connector.notifications) return unavailable('provider_unavailable');
      const ids = url === undefined ? undefined : [(await resolve(url, {signal})).id];
      const items = await connector.notifications({account, ids, signal});
      signal?.throwIfAborted();
      return {status: 'listed', items: readReplyNotifications(items, account, ids)};
    },
  };
}

function checkResult(result) {
  if (result?.status === 'ok' || (result?.status === 'unavailable' && READ_FAILURES.has(result.reason))) return;
  throw new MediaError('invalid_response');
}
