export function readAdminInt(
  params: URLSearchParams, key: string, fallback: number, min: number, max: number,
): number {
  const raw = params.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`invalid task ${key}`);
  }
  return value;
}
