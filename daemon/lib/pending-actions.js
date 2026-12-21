const pending = new Map();

export function register(approvalId, fn) {
  pending.set(approvalId, fn);
}

export function take(approvalId) {
  const fn = pending.get(approvalId);
  pending.delete(approvalId);
  return fn;
}

export function has(approvalId) {
  return pending.has(approvalId);
}