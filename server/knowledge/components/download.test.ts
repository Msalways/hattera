// K-17 acceptance tests, against a local fixture HTTP server only: nothing
// here reaches npm or Hugging Face. Each test builds its own manifest whose
// hashes are the fixture files' own.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../../hdb/open.ts";
import {
  checkComponent, ComponentDownloadError, componentFolder, createComponentInstaller, createComponentLedger, downloadComponent, READY_MARKER,
  type ComponentLedger,
} from "./download.ts";
import {
  allowedComponentPath, COMPONENT_KINDS, entriesFor, GEMMA_NOTICE, SHIPPED_COMPONENT_MANIFEST, unpinnedReasons,
  type ComponentManifest, type ComponentSpec,
} from "./manifest.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
  for (const hdb of opened.splice(0)) hdb.close();
});

const PLATFORM = "fixtureos";
const ARCH = "fx64";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sha512Integrity = (bytes: Buffer) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const gitBlobSha1 = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

interface Fixture {
  origin: string;
  /** Requests per path. */
  hits: Map<string, number>;
  total(): number;
  files: Record<string, Buffer>;
}

/** The fixture server: static files, redirects, and a body cut short. */
async function fixtureServer(files: Record<string, Buffer>): Promise<Fixture> {
  const hits = new Map<string, number>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
    const redirect = url.searchParams.get("to");
    if (url.pathname === "/redirect" && redirect) {
      res.writeHead(302, { location: redirect });
      res.end();
      return;
    }
    if (url.pathname === "/cut") {
      // Promises the whole file, sends half, then the connection dies.
      const body = files["/model.onnx"]!;
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, body.length >> 1), () => res.destroy());
      return;
    }
    const body = files[url.pathname];
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, hits, files, total: () => [...hits.values()].reduce((sum, n) => sum + n, 0) };
}

/** An npm-style tarball whose package.json has an install script that would
 * leave a marker file, plus files that must never be extracted. */
async function packageTarball(): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "omb-pkg-"));
  const pkg = join(dir, "package");
  mkdirSync(join(pkg, "lib"), { recursive: true });
  writeFileSync(join(pkg, "vec0.dylib"), "fake loadable");
  writeFileSync(join(pkg, "lib", "binding.node"), "fake binding");
  writeFileSync(join(pkg, "other-platform.so"), "not ours");
  writeFileSync(join(pkg, "install.js"), "require('fs').writeFileSync('INSTALL_SCRIPT_RAN', '1')");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fixture-vec", version: "1.0.0", scripts: { install: "node install.js", postinstall: "node install.js" } }));
  symlinkSync("/etc/hosts", join(pkg, "linked.dylib"));
  const out = join(dir, "fixture.tgz");
  await tar.c({ gzip: true, cwd: dir, file: out, portable: true }, ["package"]);
  return readFileSync(out);
}

const MODEL = Buffer.from("fixture onnx weights ".repeat(64));
const CONFIG = Buffer.from(JSON.stringify({ hidden_size: 8 }));

async function setup(): Promise<{ fixture: Fixture; manifest: ComponentManifest; root: string; ledger: ComponentLedger; hdb: Hdb }> {
  const tarball = await packageTarball();
  const fixture = await fixtureServer({ "/vec.tgz": tarball, "/runtime.tgz": tarball, "/model.onnx": MODEL, "/config.json": CONFIG });
  const { origin } = fixture;
  const manifest: ComponentManifest = {
    "sqlite-vec": {
      kind: "sqlite-vec", title: "vec", version: "1.0.0", origins: [origin],
      licences: [{ id: "vec", name: "vec", terms: "MIT", version: "MIT", url: "https://example.test/vec" }],
      entries: [],
      platforms: { [`${PLATFORM}-${ARCH}`]: [{ type: "npm-tarball", package: "fixture-vec@1.0.0", url: `${origin}/vec.tgz`, size: tarball.length, integrity: sha512Integrity(tarball), extract: [{ from: "package/vec0.dylib", to: "vec0.dylib" }] }] },
    },
    runtime: {
      kind: "runtime", title: "runtime", version: "2.0.0", origins: [origin],
      licences: [{ id: "runtime", name: "runtime", terms: "Apache-2.0", version: "Apache-2.0", url: "https://example.test/runtime" }],
      entries: [{ type: "npm-tarball", package: "fixture-runtime@2.0.0", url: `${origin}/runtime.tgz`, size: tarball.length, integrity: sha512Integrity(tarball),
        extract: [{ from: "package/lib/binding.node", to: "lib/binding.node", sha256: sha256(Buffer.from("fake binding")) }, { from: "package/package.json", to: "package.json" }] }],
    },
    model: {
      kind: "model", title: "model", version: "abc123", origins: [origin],
      licences: [{ id: "terms", name: "Model terms", terms: "Model terms", version: "2026-01", url: "https://example.test/terms", notice: GEMMA_NOTICE }],
      entries: [
        { type: "file", url: `${origin}/model.onnx`, path: "onnx/model.onnx", size: MODEL.length, hash: { algorithm: "sha256", value: sha256(MODEL) } },
        { type: "file", url: `${origin}/config.json`, path: "config.json", size: CONFIG.length, hash: { algorithm: "git-blob-sha1", value: gitBlobSha1(CONFIG) } },
      ],
    },
  };
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-components-db-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { fixture, manifest, root: join(mkdtempSync(join(tmpdir(), "omb-components-")), "components"), ledger: createComponentLedger(hdb.db, () => 1_000), hdb };
}

const target = (root: string) => ({ root, platform: PLATFORM, arch: ARCH });
const withModel = (manifest: ComponentManifest, change: (model: ComponentSpec) => ComponentSpec): ComponentSpec => change(structuredClone(manifest.model));
const filesUnder = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1).split(sep).join("/")).sort()
  : [];

describe("component downloader (K-17)", () => {
  it("downloads all three after acceptance, extracts only the listed paths, and records one ledger row each", async () => {
    const { fixture, manifest, root, ledger } = await setup();
    const installer = createComponentInstaller({ ...target(root), manifest, ledger });
    const plan = installer.plan();
    expect(plan.ready).toBe(true);
    expect(plan.totalBytes).toBe(fixture.files["/vec.tgz"]!.length * 2 + MODEL.length + CONFIG.length);
    installer.accept({ totalBytes: plan.totalBytes, licences: [{ id: "vec", version: "MIT" }, { id: "runtime", version: "Apache-2.0" }, { id: "terms", version: "2026-01" }] }, "person");
    await installer.idle();
    expect(installer.job()).toMatchObject({ state: "done" });

    const vec = componentFolder(target(root), manifest["sqlite-vec"]);
    expect(vec).toBe(join(root, "sqlite-vec", "1.0.0", `${PLATFORM}-${ARCH}`));
    expect(filesUnder(vec)).toEqual(["ready", "vec0.dylib"]);
    expect(filesUnder(componentFolder(target(root), manifest.runtime))).toEqual(["lib/binding.node", "package.json", "ready"]);
    const model = componentFolder(target(root), manifest.model);
    expect(filesUnder(model)).toEqual(["NOTICE", "config.json", "onnx/model.onnx", "ready"]);
    expect(readFileSync(join(model, "NOTICE"), "utf8")).toContain("Gemma Terms of Use");
    // The package's install scripts never ran, and nothing else of it landed anywhere.
    expect(filesUnder(join(root, "..")).filter((path) => path.includes("INSTALL_SCRIPT_RAN"))).toEqual([]);
    expect(existsSync(join(process.cwd(), "INSTALL_SCRIPT_RAN"))).toBe(false);
    expect(filesUnder(root).filter((path) => /install\.js|other-platform|linked/u.test(path))).toEqual([]);
    expect(filesUnder(join(root, ".tmp"))).toEqual([]);

    const rows = ledger.list();
    expect(rows.map((row) => [row.kind, row.version, row.platform, row.result, row.actor])).toEqual([
      ["sqlite-vec", "1.0.0", `${PLATFORM}-${ARCH}`, "installed", "person"],
      ["runtime", "2.0.0", `${PLATFORM}-${ARCH}`, "installed", "person"],
      ["model", "abc123", `${PLATFORM}-${ARCH}`, "installed", "person"],
    ]);
    expect(rows[2]!.bytes).toBe(MODEL.length + CONFIG.length);
    expect(rows[0]!.licences).toEqual(expect.arrayContaining([{ id: "terms", version: "2026-01" }, { id: "vec", version: "MIT" }]));
    // Already in place: a second plan has nothing left to fetch.
    expect(installer.plan().totalBytes).toBe(0);
  });

  it("fetches nothing before the owner accepts what the sheet shows", async () => {
    const { fixture, manifest, root, ledger } = await setup();
    const installer = createComponentInstaller({ ...target(root), manifest, ledger });
    const plan = installer.plan();
    const licences = [{ id: "vec", version: "MIT" }, { id: "runtime", version: "Apache-2.0" }, { id: "terms", version: "2026-01" }];
    expect(() => installer.accept({ totalBytes: plan.totalBytes - 1, licences }, "person")).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => installer.accept({ totalBytes: plan.totalBytes, licences: licences.slice(1) }, "person")).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => installer.accept({ totalBytes: plan.totalBytes, licences: [...licences.slice(0, 2), { id: "terms", version: "2025-01" }] }, "person")).toThrow(expect.objectContaining({ status: 400 }));
    expect(fixture.total()).toBe(0);
    expect(ledger.list()).toEqual([]);
  });

  it("refuses a component whose hash, integrity or size is empty, before any fetch", async () => {
    const { fixture, manifest, root, ledger } = await setup();
    const blank = structuredClone(manifest);
    (blank.model.entries[0] as { hash: { value: string } }).hash.value = "";
    const installer = createComponentInstaller({ ...target(root), manifest: blank, ledger });
    expect(installer.plan()).toMatchObject({ ready: false, blockers: ["model: onnx/model.onnx has no pinned hash"] });
    expect(() => installer.accept({ totalBytes: installer.plan().totalBytes, licences: [] }, "person")).toThrow(expect.objectContaining({ status: 409 }));
    await expect(downloadComponent(blank.model, target(root))).rejects.toThrow(/not pinned yet/u);
    const noIntegrity = structuredClone(manifest["sqlite-vec"]);
    (noIntegrity.platforms![`${PLATFORM}-${ARCH}`]![0] as { integrity: string }).integrity = "";
    await expect(downloadComponent(noIntegrity, target(root))).rejects.toThrow(/no pinned integrity/u);
    expect(fixture.total()).toBe(0);
  });

  it("rejects a wrong hash or size and moves nothing into place", async () => {
    const { manifest, root } = await setup();
    const wrongHash = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, hash: { algorithm: "sha256", value: "0".repeat(64) } } as never] }));
    await expect(downloadComponent(wrongHash, target(root))).rejects.toThrow(/failed its hash check/u);
    const wrongSize = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, size: MODEL.length - 1 } as never] }));
    await expect(downloadComponent(wrongSize, target(root))).rejects.toThrow(/not the pinned/u);
    const wrongBlob = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[1]!, hash: { algorithm: "git-blob-sha1", value: sha256(CONFIG).slice(0, 40) } } as never] }));
    await expect(downloadComponent(wrongBlob, target(root))).rejects.toThrow(/failed its hash check/u);
    const badTarball = structuredClone(manifest.runtime);
    (badTarball.entries[0] as { integrity: string }).integrity = sha512Integrity(Buffer.from("something else"));
    await expect(downloadComponent(badTarball, target(root))).rejects.toThrow(/failed its hash check/u);
    expect(filesUnder(root)).toEqual([]);
  });

  it("refuses a destination outside the kind's extensions, a path that escapes, and a URL on an unlisted host, before any fetch", async () => {
    const { fixture, manifest, root } = await setup();
    for (const path of ["model.bin", "model.py", "weights.pkl", "../model.onnx", "/abs/model.onnx", "ready"]) {
      const spec = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, path } as never] }));
      expect(() => checkComponent(spec, target(root)), path).toThrow(ComponentDownloadError);
    }
    const runtime = structuredClone(manifest.runtime);
    runtime.entries = [{ type: "file", url: `${fixture.origin}/model.onnx`, path: "libonnxruntime.dylib", size: MODEL.length, hash: { algorithm: "sha256", value: sha256(MODEL) } }];
    // A native library is allowed in the runtime only when the manifest lists it as one.
    expect(() => checkComponent(runtime, target(root))).toThrow(/may hold/u);
    expect(() => checkComponent({ ...runtime, entries: [{ ...runtime.entries[0]!, nativeLibrary: true } as never] }, target(root))).not.toThrow();
    const elsewhere = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, url: "http://localhost:9/model.onnx" } as never] }));
    expect(() => checkComponent(elsewhere, target(root))).toThrow(/not on a listed host/u);
    expect(fixture.total()).toBe(0);
  });

  it("follows a redirect to a listed host and refuses one to an unlisted host", async () => {
    const { fixture, manifest, root } = await setup();
    const via = (to: string) => withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, url: `${fixture.origin}/redirect?to=${encodeURIComponent(to)}` } as never] }));
    await expect(downloadComponent(via(`${fixture.origin.replace("127.0.0.1", "localhost")}/model.onnx`), target(root))).rejects.toThrow(/not a listed host/u);
    expect(fixture.hits.get("/model.onnx")).toBeUndefined();
    expect(filesUnder(root)).toEqual([]);
    const { folder } = await downloadComponent(via(`${fixture.origin}/model.onnx`), target(root));
    expect(readFileSync(join(folder, "onnx", "model.onnx"))).toEqual(MODEL);
  });

  it("refuses a tarball that lacks a listed path or lists a link, and never takes unlisted paths", async () => {
    const { manifest, root } = await setup();
    const missing = structuredClone(manifest["sqlite-vec"]);
    missing.platforms![`${PLATFORM}-${ARCH}`]![0] = { ...missing.platforms![`${PLATFORM}-${ARCH}`]![0]!, extract: [{ from: "package/vec1.dylib", to: "vec1.dylib" }] } as never;
    await expect(downloadComponent(missing, target(root))).rejects.toThrow(/not a file in the package/u);
    const link = structuredClone(manifest["sqlite-vec"]);
    link.platforms![`${PLATFORM}-${ARCH}`]![0] = { ...link.platforms![`${PLATFORM}-${ARCH}`]![0]!, extract: [{ from: "package/linked.dylib", to: "vec0.dylib" }] } as never;
    await expect(downloadComponent(link, target(root))).rejects.toThrow(/not a file in the package/u);
    const badSecond = structuredClone(manifest.runtime);
    (badSecond.entries[0] as { extract: { sha256?: string }[] }).extract[0]!.sha256 = "0".repeat(64);
    await expect(downloadComponent(badSecond, target(root))).rejects.toThrow(/sha256 check/u);
    expect(filesUnder(root)).toEqual([]);
  });

  it("leaves no partial folder when a download dies midway, and the next try starts clean", async () => {
    const { fixture, manifest, root } = await setup();
    const cut = withModel(manifest, (model) => ({ ...model, entries: [{ ...model.entries[0]!, url: `${fixture.origin}/cut` } as never] }));
    await expect(downloadComponent(cut, target(root))).rejects.toThrow(/terminated|received \d+ bytes|socket|aborted/iu);
    expect(filesUnder(root)).toEqual([]);
    // A process killed outright leaves its temporary folder, or a moved
    // folder without its marker; the next try clears both.
    const folder = componentFolder(target(root), manifest.model);
    mkdirSync(join(root, ".tmp", "model-killed", "payload"), { recursive: true });
    writeFileSync(join(root, ".tmp", "model-killed", "payload", "half.onnx"), "half");
    mkdirSync(join(folder, "onnx"), { recursive: true });
    writeFileSync(join(folder, "onnx", "model.onnx"), "stale half");
    const { bytes } = await downloadComponent(manifest.model, target(root));
    expect(bytes).toBe(MODEL.length + CONFIG.length);
    expect(readFileSync(join(folder, "onnx", "model.onnx"))).toEqual(MODEL);
    expect(existsSync(join(folder, READY_MARKER))).toBe(true);
    expect(filesUnder(join(root, ".tmp"))).toEqual([]);
  });

  it("records a failed download in the ledger and stops there", async () => {
    const { manifest, root, ledger } = await setup();
    const broken = structuredClone(manifest);
    (broken.runtime.entries[0] as { integrity: string }).integrity = sha512Integrity(Buffer.from("other"));
    const installer = createComponentInstaller({ ...target(root), manifest: broken, ledger });
    const plan = installer.plan();
    installer.accept({ totalBytes: plan.totalBytes, licences: [{ id: "vec", version: "MIT" }, { id: "runtime", version: "Apache-2.0" }, { id: "terms", version: "2026-01" }] }, "person");
    await installer.idle();
    expect(installer.job()).toMatchObject({ state: "failed", kind: "runtime" });
    expect(ledger.list().map((row) => [row.kind, row.result])).toEqual([["sqlite-vec", "installed"], ["runtime", "failed"]]);
    expect(ledger.list()[1]!.detail).toMatch(/hash check/u);
  });

  it("deletes all three on request and records it; the ledger is append-only", async () => {
    const { manifest, root, ledger, hdb } = await setup();
    const installer = createComponentInstaller({ ...target(root), manifest, ledger });
    const plan = installer.plan();
    installer.accept({ totalBytes: plan.totalBytes, licences: [{ id: "vec", version: "MIT" }, { id: "runtime", version: "Apache-2.0" }, { id: "terms", version: "2026-01" }] }, "person");
    await installer.idle();
    expect(installer.remove("person")).toEqual(["sqlite-vec", "runtime", "model"]);
    expect(filesUnder(root)).toEqual([]);
    expect(ledger.list().filter((row) => row.result === "deleted").map((row) => row.kind)).toEqual(["sqlite-vec", "runtime", "model"]);
    expect(installer.plan().components.every((item) => !item.installed)).toBe(true);
    expect(() => hdb.db.prepare("UPDATE component_download SET actor = 'x'").run()).toThrow(/append-only/u);
    expect(() => hdb.db.prepare("DELETE FROM component_download").run()).toThrow(/append-only/u);
  });
});

describe("the shipped manifest (K-17, until the owner pins it)", () => {
  it("carries the planned versions and hosts but no hashes, so every component is refused", () => {
    expect(SHIPPED_COMPONENT_MANIFEST["sqlite-vec"].version).toBe("0.1.9");
    expect(SHIPPED_COMPONENT_MANIFEST.runtime.entries.map((entry) => entry.type === "npm-tarball" && entry.package))
      .toEqual(["onnxruntime-node@1.30.0", "onnxruntime-common@1.30.0", "@huggingface/transformers@4.3.2"]);
    for (const [platform, arch] of [["darwin", "arm64"], ["darwin", "x64"], ["linux", "x64"], ["linux", "arm64"], ["win32", "x64"]] as const) {
      for (const kind of COMPONENT_KINDS) {
        const spec = SHIPPED_COMPONENT_MANIFEST[kind];
        const entries = entriesFor(spec, platform, arch);
        expect(entries, `${kind} ${platform}-${arch}`).not.toBeNull();
        expect(unpinnedReasons(spec, entries!).length, `${kind} ${platform}-${arch}`).toBeGreaterThan(0);
        for (const entry of entries!) {
          expect(spec.origins).toContain(new URL(entry.url).origin);
          if (entry.type === "file") expect(allowedComponentPath(kind, entry.path, entry.nativeLibrary)).toBe(true);
          else for (const file of entry.extract) expect(allowedComponentPath(kind, file.to, file.nativeLibrary)).toBe(true);
        }
      }
    }
    expect(SHIPPED_COMPONENT_MANIFEST.model.licences[0]!.notice).toBe(GEMMA_NOTICE);
  });
});
