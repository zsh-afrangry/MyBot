import {MediaError} from './policy.js';

// A decision receives only the current list or the selected video's evidence.
export async function exploreMedia({media, decide, signal}) {
  const catalog = await media.discover({signal});
  if (catalog.status !== 'listed') return catalog;
  if (!catalog.items.length) return {status: 'silent', reason: 'no_candidates'};
  const selectedId = await decide('select', catalog, {signal});
  signal?.throwIfAborted();
  if (selectedId === null) return {status: 'silent'};
  const candidate = catalog.items.find(item => item.id === selectedId);
  if (!candidate) throw new MediaError('invalid_selection');
  const reading = await media.read(candidate.url, {signal});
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
