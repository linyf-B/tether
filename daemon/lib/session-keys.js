import { extractCursorUuid, formatCursorSessionId } from './cursor-store.js';

export function cursorUuidOf(sessionId) {
  return extractCursorUuid(sessionId);
}

export function canonicalSessionId(sessionId) {
  const uuid = extractCursorUuid(sessionId);
  if (uuid) return formatCursorSessionId(uuid);
  return String(sessionId || '');
}

export function sameSessionId(a, b) {
  if (!a || !b) return false;
  if (String(a) === String(b)) return true;
  const ua = extractCursorUuid(a);
  const ub = extractCursorUuid(b);
  return Boolean(ua && ub && ua === ub);
}

export function approvalBelongsToSession(approval, sessionId) {
  if (!approval) return false;
  if (!approval.sessionId) return true;
  return sameSessionId(approval.sessionId, sessionId);
}

export function metaForSession(allMeta, sessionId) {
  if (!allMeta || !sessionId) return null;
  if (allMeta[sessionId]) return allMeta[sessionId];
  const uuid = extractCursorUuid(sessionId);
  if (!uuid) return null;
  const canon = formatCursorSessionId(uuid);
  if (allMeta[canon]) return allMeta[canon];
  if (allMeta[uuid]) return allMeta[uuid];
  for (const [key, value] of Object.entries(allMeta)) {
    if (extractCursorUuid(key) === uuid) return value;
  }
  return null;
}
