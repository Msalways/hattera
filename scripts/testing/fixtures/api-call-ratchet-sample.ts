// Read by scripts/testing/api-call-ratchet.test.ts: two untyped api() calls
// (one split over lines), one typed call that does not count, one fetch.
declare function api<T = unknown>(path: string, init?: RequestInit): Promise<T>;

export async function sample(): Promise<void> {
  await api("/api/one");
  await api(
    "/api/two",
    { method: "POST" },
  );
  await api<{ ok: boolean }>("/api/three");
  await fetch("/api/four");
}
