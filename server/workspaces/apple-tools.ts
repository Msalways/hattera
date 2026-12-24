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
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { canonicalPath } from "./real-path.ts";

const run = promisify(execFile);
const ASK_TIMEOUT_MS = 20_000;

/** What a program printed, or null when it failed. */
export type Ask = (file: string, args: readonly string[]) => Promise<string | null>;

const asked = (env: NodeJS.ProcessEnv, home: string): Ask => async (file, args) => {
  try {
    return (await run(file, [...args], { cwd: home, env, timeout: ASK_TIMEOUT_MS })).stdout.trim() || null;
  } catch {
    // No tools, or none that work: a command that needs them says so itself.
    return null;
  }
};

const appAround = (path: string) => /^(.*?\.app)\/Contents\//.exec(path)?.[1] ?? path;
const toolchainAround = (path: string) => /^(.*?\.xctoolchain)\//.exec(path)?.[1] ?? path.replace(/\/usr\/bin\/[^/]+$/, "");

/** The places, whether they are there or not. */
export async function applePlaces(env: NodeJS.ProcessEnv, home: string, ask: Ask = asked(env, home)): Promise<string[]> {
  const active = await ask("/usr/bin/xcode-select", ["--print-path"]);
  // Without one `xcrun` is not asked: it would offer the owner to install it.
  if (active === null) return [];
  const [compiler, sdk] = await Promise.all([ask("/usr/bin/xcrun", ["--find", "clang"]), ask("/usr/bin/xcrun", ["--show-sdk-path"])]);
  const named = [appAround(active), ...(compiler === null ? [] : [toolchainAround(compiler)]), ...(sdk === null ? [] : [sdk])];
  return [...new Set(named.flatMap((path) => [path, appAround(canonicalPath(path))]))];
}
