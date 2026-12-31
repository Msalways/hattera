// The hidden checks: node checks.mjs <trip|notebook> <app folder> <1|2>. Prints one
// JSON line, { passed, total, failed }. Stage 2 is all of stage 1 and the change.
// No setup ever sees this file: it is run from outside the app's folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [job, folder, stage] = [process.argv[2], process.argv[3], Number(process.argv[4])];
const temp = mkdtempSync(join(tmpdir(), "token-bench-check-"));
let files = 0;
const newFile = () => join(temp, `data-${(files += 1)}.json`);
const load = (name) => import(pathToFileURL(join(folder, "src", name)).href);
async function withApp(use, file = newFile()) {
  const { createApp } = await load("server.js");
  const app = createApp({ file });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const call = async (method, path, body) => {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, type: response.headers.get("content-type") ?? "", text, json };
  };
  try {
    await use(call);
  } finally {
    app.closeAllConnections?.();
    app.close();
  }
}

const { default: checksOf } = await import(new URL(`./jobs/${job}/checks.mjs`, import.meta.url).href);
const CHECKS = checksOf({ load, newFile, withApp });

const limit = (work) => {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("took over 5 seconds")), 5_000); })]).finally(() => clearTimeout(timer));
};
const due = CHECKS.filter(([from]) => from <= stage);
const failed = [];
for (const [, name, check] of due) {
  try {
    await limit(check());
  } catch (error) {
    failed.push(`${name}: ${String(error?.message ?? error).split("\n")[0].slice(0, 160)}`);
  }
}
rmSync(temp, { recursive: true, force: true });
console.log(JSON.stringify({ passed: due.length - failed.length, total: due.length, failed }));
process.exit(0);
