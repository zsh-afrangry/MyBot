import {isMediaToken, MediaError, READ_FAILURES, readEvidence, videoLink, videoRef} from './policy.js';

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
    const start = videoLink(url);
    if (!start.shortUrl) return start;
    const result = await connector.resolveShort(start.shortUrl, options);
    checkResult(result);
    if (result.status === 'unavailable') throw new MediaError(result.reason);
    // The connector must validate every hop before issuing the next request.
    return videoLink(result.location, {short: false});
  }
  return {
    async frames(url, {signal} = {}) {
      signal?.throwIfAborted();
      const ref = await resolve(url, {signal});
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
    async read(url, {signal} = {}) {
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
      if (!['login_required', 'no_subtitles', 'evidence_unavailable'].includes(result.evidenceReason)) {
        throw new MediaError('invalid_response');
      }
      return {status: 'metadata_only', reason: result.evidenceReason, video, evidence};
    },
    async discover({signal} = {}) {
      signal?.throwIfAborted();
      const result = await connector.discover({signal});
      signal?.throwIfAborted();
      checkResult(result);
      if (result.status === 'unavailable') return unavailable(result.reason);
      if (!Array.isArray(result.items) || typeof result.source !== 'string'
          || !['popular', 'recommendations', 'following'].includes(result.source)) throw new MediaError('invalid_response');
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
  };
}

function checkResult(result) {
  if (result?.status === 'ok' || (result?.status === 'unavailable' && READ_FAILURES.has(result.reason))) return;
  throw new MediaError('invalid_response');
}
