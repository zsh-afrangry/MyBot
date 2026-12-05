export const DEFAULT_PROGRESS_MIN_INTERVAL_MS = 20_000;
export const DEFAULT_PROGRESS_MAX_COUNT = 6;
export const DEFAULT_SILENCE_FALLBACK_MS = 90_000;

/** Per-turn visible commentary only; never receives reasoning or starts another model run. */
export function createTurnProgressController({
  now = Date.now,
  minIntervalMs = DEFAULT_PROGRESS_MIN_INTERVAL_MS,
  maxTransitions = DEFAULT_PROGRESS_MAX_COUNT,
  silenceFallbackMs = DEFAULT_SILENCE_FALLBACK_MS,
  signal,
  deliverTransition,
  formatSilenceFallback,
  onSummary,
} = {}) {
  let partialText = '', sentCount = 0, lastSentAt;
  let activeTools = false, lastToolName, fallbackSent = false;
  let started = false, closed = false, visibleDelivered = false, timer;
  const pendingPreambles = new Map(), sentTexts = new Set();
  const suppressed = {empty: 0, duplicate: 0, throttled: 0, capped: 0};
  const summary = () => ({deliveredTransitions: sentCount, fallbackSent, suppressed: {...suppressed}});
  const notify = () => {
    // Diagnostic observers cannot fail the turn or leak payloads through this interface.
    try { Promise.resolve(onSummary?.(summary())).catch(() => {}); } catch {}
  };
  const suppress = reason => {
    suppressed[reason]++;
    notify();
    return {allowed: false, reason};
  };
  const unavailable = () => closed || signal?.aborted;
  const clearTimer = () => { clearTimeout(timer); timer = undefined; };
  const markVisibleDelivery = () => { visibleDelivered = true; clearTimer(); };
  const stop = () => {
    closed = true;
    clearTimer();
    signal?.removeEventListener('abort', stop);
    partialText = '';
    pendingPreambles.clear();
  };

  function tryConsumeCommentary(value) {
    if (unavailable()) return {allowed: false, reason: signal?.aborted ? 'aborted' : 'closed'};
    const text = String(value ?? '').trim();
    if (!text) return suppress('empty');
    if (sentTexts.has(text)) return suppress('duplicate');
    if (sentCount >= maxTransitions) return suppress('capped');
    const at = now();
    if (lastSentAt !== undefined && at - lastSentAt < minIntervalMs) return suppress('throttled');
    // Reserve before awaiting I/O so concurrent SDK paths cannot send the same text.
    // Failed sends retain their reservation because their platform receipt may be unknown.
    sentTexts.add(text);
    sentCount++;
    lastSentAt = at;
    notify();
    return {allowed: true};
  }

  async function deliverCommentary(text, source) {
    const gate = tryConsumeCommentary(text);
    if (!gate.allowed) return {visibleReplySent: false};
    const result = await deliverTransition(String(text).trim(), {source});
    if (result?.visibleReplySent !== false) markVisibleDelivery();
    return result;
  }

  async function sendSilenceFallback() {
    if (unavailable() || visibleDelivered) return;
    fallbackSent = true;
    notify();
    try {
      const text = await formatSilenceFallback?.({activeTools, lastToolName})
        ?? (activeTools ? '还在处理中，这一步稍微有点久，弄好了马上发你。' : '还在整理中，稍等一下，好了马上发你。');
      // Formatting may yield while the foreground turn completes, sends, or is cancelled.
      if (unavailable() || visibleDelivered) return;
      const result = await deliverTransition(text, {isFallback: true});
      if (result?.visibleReplySent !== false) markVisibleDelivery();
    } catch {} // A timer failure must never become an unhandled rejection or retry an unknown send.
  }

  return {
    start() {
      if (started || unavailable()) return;
      started = true;
      signal?.addEventListener('abort', stop, {once: true});
      if (silenceFallbackMs > 0 && !visibleDelivered) {
        timer = setTimeout(() => { timer = undefined; void sendSilenceFallback(); }, silenceFallbackMs);
        timer.unref?.();
      }
    },
    onAssistantMessageStart() { partialText = ''; },
    onPartialReply(payload) {
      if (!unavailable() && typeof payload?.text === 'string') partialText = payload.text;
      return false;
    },
    async onItemEvent(event) {
      if (unavailable() || event?.kind !== 'preamble') return;
      const text = String(event.progressText ?? event.text ?? '').trim();
      if (!text) { suppress('empty'); return; }
      const key = event.itemId || '__default__';
      if (event.phase === 'update') {
        pendingPreambles.delete(key);
        pendingPreambles.set(key, text);
      } else if (event.phase === 'end' || event.phase == null) {
        pendingPreambles.delete(key);
        return deliverCommentary(text, 'preamble');
      }
    },
    async onToolStart(event) {
      if (unavailable()) return;
      activeTools = true;
      if (typeof event?.name === 'string') lastToolName = event.name;
      const text = partialText.trim() || [...pendingPreambles.values()].at(-1) || '';
      partialText = '';
      pendingPreambles.clear();
      return deliverCommentary(text, 'tool_start');
    },
    tryConsumeCommentary,
    markVisibleDelivery,
    stop,
    summary,
  };
}
