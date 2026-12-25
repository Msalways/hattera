/** JSON with sorted keys: two identical tool inputs read alike however the
 * engine ordered them. "Always allow this session" is kept against this, so
 * it covers the exact action the owner saw and nothing wider. */
export function stableJson(value: unknown): string {
  const stable = (part: unknown): unknown =>
    Array.isArray(part)
      ? part.map(stable)
      : part && typeof part === "object"
        ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, stable(inner)]))
        : part;
  return JSON.stringify(stable(value));
}
