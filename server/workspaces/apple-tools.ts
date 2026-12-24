// Where Apple's developer tools are on this Mac, found the way the system
// finds them. `cc`, `git`, `make`, `python3` and `swift` in /usr/bin are only
// names: each loads libxcrun from the active developer folder and starts the
// tool of that name in it. Which folder that is, is the owner's choice, by
// `xcode-select` or DEVELOPER_DIR: an Xcode of any name and version, a beta in
// the home folder, or the Command Line Tools alone. So it is asked for, and
// no name of one is written down.
//
// What a confined command may read of it:
// - the active developer folder: libxcrun, and the tools and libraries in it.
//   In an Xcode it is a part of the app, whose tools load frameworks from
//   beside it (Contents/SharedFrameworks and others) and read which version it
//   is (Contents/version.plist), so then the app;
// - the toolchain the compiler is in and the SDK it compiles with, which may
//   be elsewhere: TOOLCHAINS and SDKROOT choose others, and an Xcode uses the
//   Command Line Tools' SDK when it matches the system better.
// Each as it is named and as it really is, since the system goes by the one
// and the sandbox judges the other.
//
// Which SDK is in use, and where each tool is, those names in /usr/bin look
// up by starting Apple's `xcodebuild`, and keep the answers in a file in the
// temp folder (xcrun_db). In the sandbox xcodebuild finds no service of the
// system: it waits for some seconds for every tool that is new to the file,
// and says so in the command's own output when it is asked for the SDK. A
// confined run cannot keep the file either: its temp folder goes with it. So
// the same questions are asked outside, into a file of Hattera's own, and
// every run starts with a copy. The owner's file is not used: it names
// folders of whatever else asked, which are closed to a command.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { canonicalPath } from "./real-path.ts";

const ASK_TIMEOUT_MS = 60_000;
const ASK_OUTPUT_BYTES = 64 * 1024;

/** What a program printed, or null when it failed. */
export type Ask = (file: string, args: readonly string[]) => Promise<string | null>;

/** Asks with the owner's tools in use, in the owner's home folder, and keeps
 * what xcrun finds in `cache`. */
export function askWith(env: NodeJS.ProcessEnv, home: string, cache: string): Ask {
  mkdirSync(dirname(cache), { recursive: true, mode: 0o700 });
  return (file, args) => new Promise((done) => {
    // None of them is given anything to read, so none can wait for it.
    const child = spawn(file, [...args], { cwd: home, env: { ...env, xcrun_db: cache }, stdio: ["ignore", "pipe", "ignore"], timeout: ASK_TIMEOUT_MS });
    let printed = "";
    child.stdout.on("data", (chunk: Buffer) => { if (printed.length < ASK_OUTPUT_BYTES) printed += chunk.toString("utf8"); });
    child.on("error", () => done(null));
    // No tools, or none that work: a command that needs them says so itself.
    child.on("close", (code) => done(code === 0 ? printed.trim() || null : null));
  });
}

const appAround = (path: string) => /^(.*?\.app)\/Contents\//.exec(path)?.[1] ?? path;
const toolchainAround = (path: string) => /^(.*?\.xctoolchain)\//.exec(path)?.[1] ?? path.replace(/\/usr\/bin\/[^/]+$/, "");

/** The places, whether they are there or not. What is asked here is also all
 * that a compiler run needs to have been asked. */
export async function applePlaces(ask: Ask): Promise<string[]> {
  const active = await ask("/usr/bin/xcode-select", ["--print-path"]);
  // Without one `xcrun` is not asked: it would offer the owner to install it.
  if (active === null) return [];
  // One after the other: they write one file.
  const sdk = await ask("/usr/bin/xcrun", ["--show-sdk-path"]);
  const compiler = await ask("/usr/bin/xcrun", ["--find", "clang"]);
  const named = [appAround(active), ...(compiler === null ? [] : [toolchainAround(compiler)]), ...(sdk === null ? [] : [sdk])];
  return [...new Set(named.flatMap((path) => [path, appAround(canonicalPath(path))]))];
}

/** The other tools builds and tests start by their names in /usr/bin, each
 * with arguments that only make it say something. Started as they are, since
 * the file keeps an answer under the name, and the SDK, a tool was started
 * with. A tool that is not among these works too: it costs a confined run
 * the wait, once. */
const COMMON: readonly (readonly [string, ...string[]])[] = [
  ["git", "--version"], ["make", "--version"], ["c++", "--version"], ["python3", "--version"], ["ld", "-v"], ["ar"], ["ranlib"], ["strip"], ["nm", "--version"], ["libtool", "-V"], ["lipo"], ["otool", "--version"],
  ["install_name_tool"], ["dsymutil", "--version"], ["swift", "--version"], ["swiftc", "--version"], ["m4", "--version"], ["bison", "--version"], ["flex", "--version"],
];

/** Has the common tools looked up as well, one after the other. How each
 * ends does not matter. */
export async function askForCommon(ask: Ask): Promise<void> {
  if (await ask("/usr/bin/xcode-select", ["--print-path"]) === null) return;
  for (const [name, ...args] of COMMON) await ask(`/usr/bin/${name}`, args);
}
