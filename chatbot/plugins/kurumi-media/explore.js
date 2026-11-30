import {MediaError} from './policy.js';

// A decision receives only the current list or the selected video's evidence.
export async function exploreMedia({media, decide, discovery, signal}) {
  const catalog = await media.discover({...discovery, signal});
  if (catalog.status !== 'listed') return catalog;
  if (!catalog.items.length) return {status: 'silent', reason: 'no_candidates'};
  const selectedId = await decide('select', catalog, {signal});
  signal?.throwIfAborted();
  if (selectedId === null) return {status: 'silent'};
  const candidate = catalog.items.find(item => item.id === selectedId);
  if (!candidate) throw new MediaError('invalid_selection');
  let reading = await media.read(candidate.url, {signal, fallbacks: true});
  if (reading.status === 'frame_available') {
    const {image, ...frame} = reading;
    const description = await decide('describe', {image, atSeconds: frame.atSeconds}, {signal});
    signal?.throwIfAborted();
    if (description == null) return frame;
    if (typeof description !== 'string' || !description.trim() || description.length > 2000) {
      throw new MediaError('invalid_frame_description');
    }
    reading = {...frame, status: 'read', evidence: [{id: 'e1', kind: 'visual', text: description.trim(),
      fromSeconds: frame.atSeconds, toSeconds: frame.atSeconds}]};
  }
  if (reading.status !== 'read') return reading;
  const decision = await decide('understand', reading, {signal});
  signal?.throwIfAborted();
  if (decision === null) return {status: 'silent', video: reading.video};
  if (!decision || typeof decision.observation !== 'string' || !decision.observation.trim()
      || decision.observation.length > 500 || !reading.evidence.some(item => item.id === decision.evidenceId)) {
    throw new MediaError('invalid_evidence_reference');
  }
  return {...reading, decision: {observation: decision.observation, evidenceId: decision.evidenceId}};
}
