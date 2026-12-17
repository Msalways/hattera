// K-17: the one downloader for the vector search add-on's three components
// (manifest.ts). For each component:
//   1. refuse it unless every version, size, hash and licence version is
//      pinned, every URL's origin is listed and every destination path is
//      allowed for its kind; nothing is fetched before all of that holds;
//   2. fetch each entry into a temporary folder under the components folder,
//      following redirects only to listed origins, never past the pinned size,
//      and check its size and hash (an npm tarball by its sha512 integrity,
//      then only its listed paths are extracted, extract.ts);
//   3. move the finished folder into `<kind>/<version>/<platform>-<arch>/`
//      with one rename, then write its `ready` marker.
// A process killed at any point leaves either nothing in place or a folder
// without its marker; the next try removes both and starts clean. Every
// install, failure and deletion is one row in the append-only ledger
// (migration 0056) with the licence versions the owner was shown.
//
// Nothing here runs anything it downloaded.
import { createHash, type Hash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { extractListed } from "./extract.ts";

export { READY_MARKER } from "./manifest.ts";
import {
  allowedComponentPath, COMPONENT_KINDS, READY_MARKER, downloadBytes, entriesFor, platformKey, unpinnedReasons,
  type ComponentEntry, type ComponentKind, type ComponentLicence, type ComponentManifest, type ComponentSpec,
} from "./manifest.ts";

const TEMP_FOLDER = ".tmp";
const MAX_REDIRECTS = 5;

export class ComponentDownloadError extends Error {
  readonly kind: ComponentKind;
  constructor(kind: ComponentKind, message: string) {
    super(`${kind}: ${message}`);
    this.name = "ComponentDownloadError";
    this.kind = kind;
  }
}

export interface DownloadTarget {
  /** `<data folder>/components`. */
  root: string;
  platform: string;
  arch: string;
}

export interface DownloadOptions extends DownloadTarget {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Bytes fetched so far for this component. */
  onProgress?: (bytes: number) => void;
}

export const componentFolder = (target: DownloadTarget, spec: ComponentSpec): string =>
  join(target.root, spec.kind, spec.version, platformKey(target.platform, target.arch));

/** Whether this component is in place: its folder has its `ready` marker. */
export const componentReady = (target: DownloadTarget, spec: ComponentSpec): boolean =>
  Boolean(spec.version) && existsSync(join(componentFolder(target, spec), READY_MARKER));

/** Everything that must hold before a byte is fetched. Returns the entries. */
export function checkComponent(spec: ComponentSpec, target: DownloadTarget): ComponentEntry[] {
  const entries = entriesFor(spec, target.platform, target.arch);
  if (!entries) throw new ComponentDownloadError(spec.kind, `there is no build for ${platformKey(target.platform, target.arch)}`);
  const unpinned = unpinnedReasons(spec, entries);
  if (unpinned.length) throw new ComponentDownloadError(spec.kind, `not pinned yet (${unpinned.join("; ")})`);
  const origins = new Set(spec.origins);
  const destinations = new Set<string>();
  const place = (path: string, nativeLibrary?: boolean) => {
    if (!allowedComponentPath(spec.kind, path, nativeLibrary)) throw new ComponentDownloadError(spec.kind, `${path} is not a file this component may hold`);
    if (path === READY_MARKER || path === "NOTICE" || destinations.has(path)) throw new ComponentDownloadError(spec.kind, `${path} is listed twice or clashes with Hattera's own files`);
    destinations.add(path);
  };
  for (const entry of entries) {
    let origin: string;
    try { origin = new URL(entry.url).origin; } catch { throw new ComponentDownloadError(spec.kind, `${entry.url} is not a URL`); }
    if (!origins.has(origin)) throw new ComponentDownloadError(spec.kind, `${entry.url} is not on a listed host`);
    if (entry.type === "file") place(entry.path, entry.nativeLibrary);
    else for (const file of entry.extract) place(file.to, file.nativeLibrary);
  }
  return entries;
}

interface Expected {
  size: number;
  hasher: () => Hash;
  matches: (digest: Buffer) => boolean;
  label: string;
}

function expectationOf(spec: ComponentSpec, entry: ComponentEntry): Expected {
  if (entry.type === "npm-tarball") {
    const sha512 = entry.integrity.split(/\s+/u).find((part) => part.startsWith("sha512-"));
    if (!sha512) throw new ComponentDownloadError(spec.kind, `${entry.package} has no sha512 integrity`);
    const want = Buffer.from(sha512.slice("sha512-".length), "base64");
    return { size: entry.size, hasher: () => createHash("sha512"), matches: (digest) => digest.equals(want), label: entry.package };
  }
  const want = entry.hash.value.toLowerCase();
  if (entry.hash.algorithm === "git-blob-sha1") {
    return { size: entry.size, hasher: () => createHash("sha1").update(`blob ${entry.size}\0`), matches: (digest) => digest.toString("hex") === want, label: entry.path };
  }
  return { size: entry.size, hasher: () => createHash("sha256"), matches: (digest) => digest.toString("hex") === want, label: entry.path };
}

/** Fetches `url` to `file`, following redirects only to listed origins,
 * and checks the size and hash. A partial file is left for the caller's
 * temporary folder to remove. */
async function fetchChecked(spec: ComponentSpec, url: string, expected: Expected, file: string, options: DownloadOptions, progress: (bytes: number) => void): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const origins = new Set(spec.origins);
  let current = url;
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    response = await fetchImpl(current, { redirect: "manual", signal: options.signal });
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw new ComponentDownloadError(spec.kind, `${expected.label}: a redirect without a location`);
    const next = new URL(location, current);
    if (!origins.has(next.origin)) throw new ComponentDownloadError(spec.kind, `${expected.label}: refused a redirect to ${next.origin}, which is not a listed host`);
    current = next.href;
    response = undefined;
  }
  if (!response) throw new ComponentDownloadError(spec.kind, `${expected.label}: too many redirects`);
  if (!response.ok || !response.body) throw new ComponentDownloadError(spec.kind, `${expected.label}: the download failed (HTTP ${response.status})`);
  const declared = Number(response.headers.get("content-length"));
  if (response.headers.has("content-length") && Number.isFinite(declared) && declared !== expected.size) {
    await response.body.cancel().catch(() => undefined);
    throw new ComponentDownloadError(spec.kind, `${expected.label}: the server offers ${declared} bytes, not the pinned ${expected.size}`);
  }
  const hash = expected.hasher();
  let received = 0;
  const fd = openSync(file, "wx", 0o600);
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
      if (received > expected.size) throw new ComponentDownloadError(spec.kind, `${expected.label}: more than the pinned ${expected.size} bytes`);
      hash.update(chunk);
      writeSync(fd, chunk);
      progress(chunk.byteLength);
    }
  } finally {
    closeSync(fd);
  }
  if (received !== expected.size) throw new ComponentDownloadError(spec.kind, `${expected.label}: received ${received} bytes, not the pinned ${expected.size}`);
  if (!expected.matches(hash.digest())) throw new ComponentDownloadError(spec.kind, `${expected.label}: failed its hash check`);
}

/** What an earlier, killed try left: temporary folders of this kind and a
 * component folder that never got its marker. */
function clearLeftovers(target: DownloadTarget, spec: ComponentSpec): void {
  const temp = join(target.root, TEMP_FOLDER);
  if (existsSync(temp)) {
    for (const name of readdirSync(temp)) if (name.startsWith(`${spec.kind}-`)) rmSync(join(temp, name), { recursive: true, force: true });
  }
  const folder = componentFolder(target, spec);
  if (existsSync(folder) && !existsSync(join(folder, READY_MARKER))) rmSync(folder, { recursive: true, force: true });
}

/** Downloads, checks and puts one component in place. Returns its folder
 * and the bytes fetched (0 when it was already in place). */
export async function downloadComponent(spec: ComponentSpec, options: DownloadOptions): Promise<{ folder: string; bytes: number }> {
  const entries = checkComponent(spec, options);
  const folder = componentFolder(options, spec);
  if (componentReady(options, spec)) return { folder, bytes: 0 };
  clearLeftovers(options, spec);
  mkdirSync(join(options.root, TEMP_FOLDER), { recursive: true });
  const temp = mkdtempSync(join(options.root, TEMP_FOLDER, `${spec.kind}-`));
  let fetched = 0;
  const progress = (bytes: number) => { fetched += bytes; options.onProgress?.(fetched); };
  try {
    const payload = join(temp, "payload");
    mkdirSync(payload);
    for (const [index, entry] of entries.entries()) {
      const download = join(temp, `download-${index}`);
      await fetchChecked(spec, entry.url, expectationOf(spec, entry), download, options, progress);
      if (entry.type === "file") {
        const target = join(payload, entry.path);
        mkdirSync(dirname(target), { recursive: true });
        renameSync(download, target);
      } else {
        await extractListed(download, entry.extract, join(temp, `extract-${index}`), payload).catch((error: unknown) => {
          throw new ComponentDownloadError(spec.kind, `${entry.package}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    const notices = spec.licences.flatMap((licence) => licence.notice ? [licence.notice] : []);
    if (notices.length) writeFileSync(join(payload, "NOTICE"), `${notices.join("\n\n")}\n`, { mode: 0o644 });
    mkdirSync(dirname(folder), { recursive: true });
    renameSync(payload, folder);
    writeFileSync(join(folder, READY_MARKER), `${JSON.stringify({ kind: spec.kind, version: spec.version, bytes: fetched })}\n`, { mode: 0o644 });
    return { folder, bytes: fetched };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// ── The ledger (migration 0056) ──

export type ComponentResult = "installed" | "failed" | "deleted";

export interface ComponentLedgerRow {
  id: number;
  at: number;
  actor: string;
  kind: ComponentKind;
  version: string;
  platform: string;
  bytes: number;
  licences: { id: string; version: string }[];
  result: ComponentResult;
  detail: string | null;
}

export interface ComponentLedger {
  record(row: Omit<ComponentLedgerRow, "id" | "at">): void;
  list(): ComponentLedgerRow[];
}

export function createComponentLedger(db: DatabaseSync, now: () => number = Date.now): ComponentLedger {
  return {
    record(row) {
      db.prepare("INSERT INTO component_download (at, actor, kind, version, platform, bytes, licences_json, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(now(), row.actor, row.kind, row.version, row.platform, row.bytes, JSON.stringify(row.licences), row.result, row.detail);
    },
    list() {
      return (db.prepare("SELECT * FROM component_download ORDER BY id").all() as Array<Record<string, unknown>>).map((row) => ({
        id: Number(row.id), at: Number(row.at), actor: String(row.actor), kind: row.kind as ComponentKind, version: String(row.version),
        platform: String(row.platform), bytes: Number(row.bytes), licences: JSON.parse(String(row.licences_json)) as { id: string; version: string }[],
        result: row.result as ComponentResult, detail: row.detail === null ? null : String(row.detail),
      }));
    },
  };
}

// ── The installer: what the turn-on sheet shows, and acceptance ──

export interface ComponentPlanItem {
  kind: ComponentKind;
  title: string;
  version: string;
  /** Bytes to fetch for this platform; 0 when it has no build. */
  bytes: number;
  supported: boolean;
  installed: boolean;
  licences: ComponentLicence[];
}

export interface ComponentPlan {
  platform: string;
  /** Every component can be downloaded: pinned, and built for this platform. */
  ready: boolean;
  /** Why not, when not. */
  blockers: string[];
  /** Bytes still to fetch: the components not yet in place. */
  totalBytes: number;
  components: ComponentPlanItem[];
}

/** What the owner accepted: the total size and each licence version shown. */
export interface ComponentAcceptance {
  totalBytes: number;
  licences: { id: string; version: string }[];
}

export type ComponentJob =
  | { state: "idle" }
  | { state: "downloading"; kind: ComponentKind; bytes: number }
  | { state: "done"; at: number }
  | { state: "failed"; kind: ComponentKind; error: string };

export class ComponentRefusal extends Error {
  readonly status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = "ComponentRefusal";
    this.status = status;
  }
}

export interface ComponentInstaller {
  plan(): ComponentPlan;
  job(): ComponentJob;
  /** Starts downloading every component not in place, once the acceptance
   * matches what the plan shows. Refuses before any fetch otherwise. */
  accept(acceptance: ComponentAcceptance, actor: string): void;
  /** Deletes every component's folders (turning embeddings off). Returns
   * the kinds removed. */
  remove(actor: string): ComponentKind[];
  /** Settles when the current download ends (tests, shutdown). */
  idle(): Promise<void>;
}

const shownLicences = (items: readonly ComponentPlanItem[]) =>
  items.flatMap((item) => item.licences.map((licence) => ({ id: licence.id, version: licence.version })));

const sameLicences = (a: readonly { id: string; version: string }[], b: readonly { id: string; version: string }[]) => {
  const key = (list: readonly { id: string; version: string }[]) => JSON.stringify(list.map((item) => `${item.id}\u0000${item.version}`).sort());
  return key(a) === key(b);
};

export function createComponentInstaller(deps: DownloadTarget & {
  manifest: ComponentManifest;
  ledger: ComponentLedger;
  fetch?: typeof fetch;
  now?: () => number;
}): ComponentInstaller {
  const now = deps.now ?? Date.now;
  const platform = platformKey(deps.platform, deps.arch);
  let job: ComponentJob = { state: "idle" };
  let running: Promise<void> | null = null;

  function plan(): ComponentPlan {
    const blockers: string[] = [];
    const components = COMPONENT_KINDS.map((kind): ComponentPlanItem => {
      const spec = deps.manifest[kind];
      const entries = entriesFor(spec, deps.platform, deps.arch);
      if (!entries) blockers.push(`${kind}: there is no build for ${platform}`);
      else blockers.push(...unpinnedReasons(spec, entries));
      const installed = componentReady(deps, spec);
      return { kind, title: spec.title, version: spec.version, bytes: entries ? downloadBytes(entries) : 0, supported: Boolean(entries), installed, licences: spec.licences };
    });
    const totalBytes = components.filter((item) => !item.installed).reduce((sum, item) => sum + item.bytes, 0);
    return { platform, ready: blockers.length === 0, blockers, totalBytes, components };
  }

  async function run(items: ComponentPlanItem[], licences: { id: string; version: string }[], actor: string): Promise<void> {
    for (const item of items) {
      const spec = deps.manifest[item.kind];
      job = { state: "downloading", kind: item.kind, bytes: 0 };
      try {
        const { bytes } = await downloadComponent(spec, { ...deps, onProgress: (fetched) => { job = { state: "downloading", kind: item.kind, bytes: fetched }; } });
        deps.ledger.record({ actor, kind: item.kind, version: spec.version, platform, bytes, licences, result: "installed", detail: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.ledger.record({ actor, kind: item.kind, version: spec.version, platform, bytes: 0, licences, result: "failed", detail: message });
        job = { state: "failed", kind: item.kind, error: message };
        return;
      }
    }
    job = { state: "done", at: now() };
  }

  return {
    plan,
    job: () => job,
    accept(acceptance, actor) {
      if (running) throw new ComponentRefusal(409, "A download is already running.");
      const current = plan();
      if (!current.ready) throw new ComponentRefusal(409, `The add-on cannot be downloaded yet: ${current.blockers.join("; ")}.`);
      if (acceptance.totalBytes !== current.totalBytes || !sameLicences(acceptance.licences, shownLicences(current.components))) {
        throw new ComponentRefusal(400, "What you accepted no longer matches the download (its size or a licence changed). Read the sheet again and accept what it shows.");
      }
      const pending = current.components.filter((item) => !item.installed);
      running = run(pending, shownLicences(current.components), actor).finally(() => { running = null; });
    },
    remove(actor) {
      if (running) throw new ComponentRefusal(409, "A download is running. Wait for it to finish before removing the add-on.");
      const removed: ComponentKind[] = [];
      for (const kind of COMPONENT_KINDS) {
        const folder = join(deps.root, kind);
        if (!existsSync(folder)) continue;
        rmSync(folder, { recursive: true, force: true });
        const spec = deps.manifest[kind];
        deps.ledger.record({ actor, kind, version: spec.version, platform, bytes: 0, licences: [], result: "deleted", detail: null });
        removed.push(kind);
      }
      rmSync(join(deps.root, TEMP_FOLDER), { recursive: true, force: true });
      job = { state: "idle" };
      return removed;
    },
    idle: () => running ?? Promise.resolve(),
  };
}
