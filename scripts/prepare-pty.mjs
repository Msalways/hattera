// Stage the Terminal tab's pty module (node-pty) outside ASAR, one tree per
// platform and CPU: dist-native/pty/<platform>-<arch>/node_modules/node-pty/
// holding its package.json, its JavaScript (lib/, tests and source maps
// left out) and exactly one native folder:
//
//   macOS    prebuilds/darwin-<arch>/{pty.node, spawn-helper}   (shipped by node-pty)
//   Windows  prebuilds/win32-<arch>/{pty.node, conpty.node, conpty_console_list.node,
//            winpty.dll, winpty-agent.exe, conpty/{conpty.dll, OpenConsole.exe}}
//   Linux    build/Release/pty.node                             (node-gyp built it at install)
//
// The packaged app ships no node_modules (the server is an esbuild bundle),
// so the tree travels as extraResources and server/terminal/pty.ts loads it
// through createRequire, as the Data engine loads DuckDB. node-pty is an
// N-API addon, so the binary built for or shipped with Node also runs on
// Electron's own Node. On macOS the helper gets its exec bit here (node-pty
// 1.1.0's tarball drops it, and the signed app must never need to set it at
// run time) and both Mach-O files get an ad-hoc signature; electron-builder
// signs them again with the app's identity.
import { execFile } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveCuaMacArches } from "./cua-mac-arches.mjs";
import { LIPO_ARCH, isMachO, machOArchs } from "./mac-thin.mjs";

const run = promisify(execFile);
export const PTY_PACKAGE = "node-pty";

/** The exact x.y.z package.json pins; a range could stage a binary the
 *  server's types were never checked against. */
export function pinnedPtyVersion(root) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const pin = manifest.dependencies?.[PTY_PACKAGE];
  if (!pin || !/^\d+\.\d+\.\d+$/.test(pin)) {
    throw new Error(`package.json must pin ${PTY_PACKAGE} to an exact x.y.z version; found ${pin ?? "nothing"}`);
  }
  return pin;
}

/** The native files a staged tree must hold, relative to the package. */
export function nativeFiles(platform, arch) {
  if (platform === "darwin") return [`prebuilds/darwin-${arch}/pty.node`, `prebuilds/darwin-${arch}/spawn-helper`];
  if (platform === "win32") {
    const dir = `prebuilds/win32-${arch}`;
    return [`${dir}/pty.node`, `${dir}/conpty.node`, `${dir}/conpty_console_list.node`, `${dir}/winpty.dll`, `${dir}/winpty-agent.exe`, `${dir}/conpty/conpty.dll`, `${dir}/conpty/OpenConsole.exe`];
  }
  if (platform === "linux") return ["build/Release/pty.node"];
  throw new Error(`No node-pty build for platform ${platform}`);
}

/** The folder holding the native files: copied whole, nothing else native is. */
function nativeFolder(platform, arch) {
  if (platform === "linux") return "build/Release";
  return `prebuilds/${platform}-${arch}`;
}

/** The trees to stage on this host: both mac arches on macOS (each app is
 *  single-arch; node-pty ships both), the native arch on Linux (built here
 *  by node-gyp), x64 for Windows packaging. */
export function targetsFor(platform = process.platform, env = process.env, arch = process.arch) {
  if (platform === "darwin") return resolveCuaMacArches(env).map((each) => ({ platform, arch: each }));
  if (platform === "linux") {
    if (arch !== "x64" && arch !== "arm64") throw new Error(`Unsupported Linux pty architecture: ${arch}`);
    return [{ platform, arch }];
  }
  return [{ platform, arch: "x64" }];
}

export function installedPty(root) {
  try {
    return realpathSync(dirname(createRequire(join(root, "package.json")).resolve(`${PTY_PACKAGE}/package.json`)));
  } catch {
    return null;
  }
}

function requireRegularFile(file) {
  let details;
  try {
    details = lstatSync(file);
  } catch {
    throw new Error(`pty resource is missing: ${file}`);
  }
  if (!details.isFile() || details.isSymbolicLink()) throw new Error(`pty resource must be a regular file: ${file}`);
}

/** Copy lib/ without tests and source maps. */
function copyLib(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (path) => !path.endsWith(".test.js") && !path.endsWith(".map"),
  });
}

/** A staged or packaged tree is complete, pinned, holds only this platform's
 *  and arch's native code, and its helper can run. */
export async function verifyPtyTree(directory, platform, arch, version) {
  const pkg = join(directory, "node_modules", PTY_PACKAGE);
  requireRegularFile(join(pkg, "package.json"));
  const found = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  if (version && found !== version) throw new Error(`${PTY_PACKAGE} in ${directory} is ${found}; package.json pins ${version}`);
  requireRegularFile(join(pkg, "lib", "index.js"));
  for (const file of nativeFiles(platform, arch)) requireRegularFile(join(pkg, file));
  // Only this target's native folder is staged.
  const prebuilds = join(pkg, "prebuilds");
  if (existsSync(prebuilds)) {
    const others = readdirSync(prebuilds).filter((entry) => entry !== `${platform}-${arch}`);
    if (others.length) throw new Error(`${prebuilds} holds other targets: ${others.join(", ")}`);
  }
  if (platform !== "linux" && existsSync(join(pkg, "build"))) throw new Error(`${pkg}/build must not be staged for ${platform}`);
  for (const test of walk(join(pkg, "lib"))) {
    if (test.endsWith(".test.js")) throw new Error(`a node-pty test file was staged: ${test}`);
  }
  if (platform === "darwin") {
    const helper = join(pkg, `prebuilds/darwin-${arch}/spawn-helper`);
    if ((statSync(helper).mode & 0o111) === 0) throw new Error(`${helper} is not executable`);
    const wanted = LIPO_ARCH[arch];
    if (!wanted) throw new Error(`Unsupported macOS architecture for node-pty: ${arch}`);
    for (const file of nativeFiles(platform, arch)) {
      const path = join(pkg, file);
      if (!(await isMachO(path))) throw new Error(`${path} is not a Mach-O file`);
      const archs = await machOArchs(path);
      if (archs.join(" ") !== wanted) throw new Error(`${path} is [${archs.join(" ")}], must be exactly ${wanted}`);
    }
  }
}

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

export async function stagePty({
  root,
  source = installedPty(root),
  stage = join(root, "dist-native", "pty"),
  targets = targetsFor(),
  sign = process.platform === "darwin",
  log = console.log,
}) {
  const version = pinnedPtyVersion(root);
  if (!source) throw new Error(`${PTY_PACKAGE} is not installed; run pnpm install`);
  const installed = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
  if (installed !== version) throw new Error(`${PTY_PACKAGE} at ${source} is ${installed}; package.json pins ${version}`);
  const staged = [];
  for (const { platform, arch } of targets) {
    const destination = join(stage, `${platform}-${arch}`);
    rmSync(destination, { recursive: true, force: true });
    const pkg = join(destination, "node_modules", PTY_PACKAGE);
    mkdirSync(pkg, { recursive: true });
    cpSync(join(source, "package.json"), join(pkg, "package.json"));
    cpSync(join(source, "LICENSE"), join(pkg, "LICENSE"));
    copyLib(join(source, "lib"), join(pkg, "lib"));
    const folder = nativeFolder(platform, arch);
    const from = join(source, folder);
    if (!existsSync(from)) {
      throw new Error(platform === "linux"
        ? `${from} is missing: node-pty builds it with node-gyp at install, which needs python3, make and a C++ compiler; install them and run pnpm install again`
        : `${from} is missing from ${PTY_PACKAGE} ${version}`);
    }
    cpSync(from, join(pkg, folder), {
      recursive: true,
      dereference: true,
      // Windows debug symbols are not shipped.
      filter: (path) => !path.endsWith(".pdb") && !relative(from, path).split(sep).includes("obj.target"),
    });
    if (platform === "darwin") {
      const helper = join(pkg, folder, "spawn-helper");
      chmodSync(helper, 0o755);
      if (sign) {
        for (const file of ["pty.node", "spawn-helper"]) await run("/usr/bin/codesign", ["--force", "--sign", "-", join(pkg, folder, file)]);
      }
    }
    await verifyPtyTree(destination, platform, arch, version);
    staged.push(destination);
    log?.(`Staged ${PTY_PACKAGE} ${version} for ${platform}-${arch} at ${destination}`);
  }
  return staged;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await stagePty({ root: join(dirname(fileURLToPath(import.meta.url)), "..") });
}
