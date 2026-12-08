// Output allowlist, applied AFTER parsing/correlation/auditing. This is data
// minimization, not anonymization: retained opaque IDs can still identify people.
const containers = new Set(['events', 'calls', 'timeline', 'turns', 'items', 'access', 'nestedToolCallIds',
  'denied', 'retries', 'failures', 'recoveries', 'clarificationRetries', 'correlation', 'data', 'summary', 'evidence',
  'diagnostics', 'functions', 'schemas', 'tools', 'fingerprints', 'targetResults', 'modelTurns', 'models', 'usage', 'sources', 'settings', 'ids', 'contextEvents',
  'nodes','node','detail','details','references','links','sourceStatus','issues','backgroundRequests','backgroundUsage','feedback','notification',
  'inboundMetrics', 'replyMetrics', 'memoryTrace', 'hits', 'toolCalls', 'recordChanges', 'modelAttempts']);
const identifiers = new Set(['id', 'receiptId', 'sessionId', 'sessionKey', 'session', 'runId', 'traceId', 'spanId', 'parentSpanId',
  'qqMessageId', 'replyToId', 'proposalId', 'payloadHash', 'reminderId', 'cronJobId', 'taskId', 'conversationId',
  'senderId', 'recipientId', 'eventKey', 'draftId', 'grantId', 'itemId', 'confirmationMessageId', 'sourceMessageId', 'groupId',
  'presentationMessageId', 'messageId', 'eventRef', 'toolCallId', 'parentToolCallId', 'failedToolCallId', 'recoveredToolCallId',
  'barrierToolCallId', 'loadId', 'sha256', 'resultFingerprint', 'ledgerId','bvid','commentId','executionId','spanId','parentSpanId','parentId','recordId']);
const labels = new Set(['source', 'kind', 'view', 'tool', 'declaredTool', 'outcome', 'errorCode', 'code',
  'type', 'level', 'subsystem', 'status', 'hostStatus', 'decision', 'permission', 'domain', 'business','relationship','captureStatus','scope','coverage','actionKind', 'action', 'failureCode',
  'consumptionResult', 'lastStatus', 'lastDeliveryStatus', 'scheduleKind', 'sessionTarget', 'correlationQuality',
  'metadataTrust', 'replyToSource', 'ingressKind', 'fingerprintScope', 'component', 'name', 'consistency', 'table', 'finalOutcome', 'storage', 'executionOutcome', 'businessOutcome', 'textCompleteness', 'model', 'provider', 'stopReason', 'payloadKind', 'reason', 'deliveryState', 'platformStatus', 'recipientStatus', 'receiptSource', 'clientDelivery', 'readStatus', 'knownCode', 'method', 'resource', 'cache', 'direction', 'storedComparison', 'contextRole', 'countBasis', 'businessAttemptBasis','imageStatus']);
const dates = new Set(['at', 'from', 'to', 'snapshotAt', 'scheduleAt', 'recordedAt']);
const facts = new Set(['schemaVersion', 'epochMs', 'durationMs', 'count', 'total', 'shown', 'hiddenRaw', 'orphanEvents','childCount','executions','unassignedEvents','requests','unknownUsageRequests','missingRequestDetails','expectedRequests','reasoningTokens','cacheReadTokens','cacheWriteTokens','usageKnown',
  'flagged', 'textLength', 'displayTruncated', 'limit', 'offset', 'nextOffset', 'truncated', 'noText', 'enabled', 'ok', 'isError', 'idempotent','businessAttemptCount','unkeyedErrorRecords','errorRecords','exceptionRecordedInAudit','validationRecordedInAudit','generationReferenceRecorded',
  'requiresUserInput', 'resultConflict', 'structuredOutcome', 'snapshotOfCurrentState', 'partialPage','recordCount','correlationGroups','contextBefore','contextAfter','contextAnchors','contextWithinQueryWindow','detailsExpanded',
  'part', 'parts', 'frameAtSeconds', 'windowStart', 'candidateCount', 'itemCount', 'attempts', 'failures', 'outbound', 'errors', 'denied', 'aborted', 'pid', 'quoteLoaded', 'replyToAvailableToAgent',
  'replyToIsQuote', 'isTailDispatch', 'loadedSurfaceKnown', 'activeProcessVerified', 'createdAtMs', 'updatedAtMs', 'nextRunAtMs', 'lastRunAtMs', 'presentationOrder',
  'createdAtUtc', 'updatedAtUtc', 'committedAtUtc', 'expiresAtUtc', 'issuedAtUtc', 'consumedAtUtc', 'presentedAtUtc', 'sentAtUtc',
  'scheduledAtUtc', 'dispatchedAtUtc', 'deliveredAtUtc', 'version', 'expectedVersion', 'generation', 'revision', 'revisionBefore', 'revisionAfter', 'summaries', 'bytes', 'nameVersion', 'available', 'metadataOnly', 'totalRows', 'hiddenKnown', 'failureRate', 'averageDurationMs', 'measured', 'startedAtMs', 'finishedAtMs', 'exitCodeAvailable', 'exitCode','historicalRecord','historyAvailable','generationSucceeded','notificationDelivered','listBodyPresent','bodyPresent', 'known', 'usageAvailable', 'input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'inputTokens', 'outputTokens', 'fallbackKnown', 'cacheHit', 'stale', 'resultCount', 'missing', 'compacted', 'tokensBefore', 'tokensAfter', 'summaryChars',
  'characters', 'hasLongHash', 'stderrRecorded', 'recalledCount', 'injectedChars', 'score']);
// Summary is opt-in presentation, not an authorization boundary. Preserve
// identifiers/codes verbatim: Unicode, slashes and spaces are valid diagnostics.
const identifier = value => typeof value === 'string';
const label = value => typeof value === 'string';

export function noTextProjection(value, key = '') {
  if (value === null) return !key || containers.has(key) || identifiers.has(key) || labels.has(key) || dates.has(key) || facts.has(key) ? null : undefined;
  if (facts.has(key) && (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value))) return value;
  if (identifiers.has(key)) return identifier(value) ? value : undefined;
  if (labels.has(key)) return label(value) ? value : undefined;
  if (dates.has(key)) return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/u.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
  if (key === 'counts') return Object.fromEntries(Object.entries(value ?? {}).filter(([code, count]) => label(code) && Number.isFinite(count)));
  if (key && !containers.has(key)) return undefined;
  if (Array.isArray(value)) return value.flatMap(item => {
    const projected = typeof item === 'string' ? (identifier(item) ? item : undefined) : noTextProjection(item);
    return projected === undefined ? [] : [projected];
  });
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
    const projected = noTextProjection(item, name);
    return projected === undefined ? [] : [[name, projected]];
  }));
  return undefined;
}
