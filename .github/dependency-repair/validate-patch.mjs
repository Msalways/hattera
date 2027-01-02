// Only stage small source/test changes. Run again in the independent verifier.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const sourcePath = /^(?:src|server|shared|electron|companion|apps|cloudflare|enterprise|site)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css)$/;
const protectedPath = /(?:^|\/)(?:\.[^/]+|testing|fixtures?|__fixtures__|node_modules)(?:\/|$)|(?:^|\/)[^/]*(?:\.config\.|\.setup\.)[^/]*$|(?:^|\/)(?:setup|config)\.[^/]+$/i;

export function validateStaged(cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  const raw = git("diff", "--cached", "--raw", "-z", "--no-renames");
  const fields = raw.split("\0").filter(Boolean);
  if (!fields.length) throw new Error("No migration changes proposed");
  if (fields.length % 2 !== 0 || fields.length > 40) throw new Error("Patch exceeds the 20-file limit");
  for (let i = 0; i < fields.length; i += 2) {
    const header = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([AM])$/.exec(fields[i]);
    const path = fields[i + 1];
    if (!header || header[2] !== "100644" || !["000000", "100644"].includes(header[1]) ||
        !sourcePath.test(path) || protectedPath.test(path)) {
      throw new Error("Disallowed migration change: " + JSON.stringify(path));
    }
  }
  const patch = git("diff", "--cached", "--binary", "--no-ext-diff");
  if (Buffer.byteLength(patch) > 200_000 || patch.includes("GIT binary patch") || patch.includes("\nBinary files ")) {
    throw new Error("Patch is binary or exceeds 200 KB");
  }
  git("diff", "--cached", "--check");
  return patch;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(validateStaged(process.cwd()));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
