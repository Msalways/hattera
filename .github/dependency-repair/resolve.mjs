import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SHA = /^[a-f0-9]{40}$/;
const SUITE = /^(?:preflight|vitest-[1-8])(?:,(?:preflight|vitest-[1-8]))*$/;
const ROUTES = new Set(["auto", "fast", "reasoning", "manual"]);
export function classify(title) {
  // Grouped or non-semver updates are conservatively treated as high risk.
  const hit = /\bfrom v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]+)? to v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]+)?$/i.exec(title || "");
  if (!hit || /\bgroup\b/i.test(title)) return "major";
  if (hit[1] !== hit[4]) return "major";
  if (hit[2] !== hit[5]) return "minor";
  return "patch";
}
export function selectChecks(conclusion, jobs) {
  if (conclusion === "success") return "preflight";
  if (conclusion !== "failure") return null;
  const failed = jobs.filter(j => j.conclusion === "failure");
  const checks = new Set();
  for (const job of failed) {
    if (job.name === "typecheck + lint") checks.add("preflight");
    const shard = /^vitest \(ubuntu-[^,]+, shard ([1-8])\/8\)$/.exec(job.name || "");
    if (shard) checks.add("vitest-" + shard[1]);
  }
  return [...checks].join(",") || null;
}
export function validFiles(files) {
  return files.length > 0 && files.every(f => f.status === "modified" &&
    (f.filename === "pnpm-lock.yaml" || /(^|\/)package\.json$/.test(f.filename)));
}
export function validatePR(pr, repo, defaultBranch, trigger) {
  if (pr?.state !== "open" || pr.user?.login !== "dependabot[bot]" ||
      pr.head?.repo?.full_name !== repo || pr.base?.repo?.full_name !== repo ||
      pr.base.ref !== defaultBranch || !pr.head.ref.startsWith("dependabot/") ||
      pr.mergeable !== true || ![pr.base.sha, pr.head.sha, pr.merge_commit_sha].every(s => SHA.test(s || ""))) {
    return false;
  }
  if (trigger && (pr.head.ref !== trigger.head_branch || pr.head.sha !== trigger.head_sha ||
      !trigger.pull_requests?.some(p => p.number === pr.number && p.head?.sha === pr.head.sha && p.base?.sha === pr.base.sha))) return false;
  return true;
}
async function github(path) {
  const response = await fetch(new URL(path, "https://api.github.com"), {
    headers: { Authorization: "Bearer " + process.env.GH_TOKEN, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("GitHub metadata lookup failed: " + response.status);
  return response.json();
}
async function collect(path, field) {
  const result = [];
  for (let page=1; page<=30; page++) {
    const value = await github(path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page);
    const items = field ? value[field] : value;
    if (!Array.isArray(items)) throw new Error("Invalid paginated response");
    result.push(...items);
    if (items.length < 100) return result;
  }
  throw new Error("Metadata pagination exceeded safety bound");
}
function output(values) {
  for (const [key,value] of Object.entries(values)) {
    if (/[\r\n]/.test(String(value))) throw new Error("Invalid output");
    appendFileSync(process.env.GITHUB_OUTPUT, key+"="+value+"\n");
  }
}
function skip(reason) {
  output({eligible:"false"});
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, reason+"\n");
}
async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,"utf8"));
  const repo = process.env.GITHUB_REPOSITORY;
  const defaultBranch = event.repository.default_branch;
  const automatic = process.env.GITHUB_EVENT_NAME === "workflow_run";
  let prNumber, check, route = "auto", manualModel = "", trigger;
  if (automatic) {
    trigger = event.workflow_run;
    // Never consume artifacts from the initiating workflow.
    if (trigger?.event !== "pull_request" || trigger.path !== ".github/workflows/ci.yml" ||
        trigger.head_repository?.full_name !== repo || !trigger.head_branch?.startsWith("dependabot/") ||
        !["success","failure"].includes(trigger.conclusion)) return skip("Not an eligible Dependabot CI completion.");
    const prs = trigger.pull_requests?.filter(p => p.head?.sha === trigger.head_sha && p.base?.ref === defaultBranch) || [];
    if (prs.length !== 1) return skip("CI completion does not identify exactly one current pull request.");
    prNumber = prs[0].number;
    const jobs = trigger.conclusion === "success" ? [] : await collect("/repos/"+repo+"/actions/runs/"+trigger.id+"/jobs","jobs");
    check = selectChecks(trigger.conclusion,jobs);
    if (!check) return skip("Failed CI job is not reproducible by the Linux repair pilot. Maintainer review required.");
  } else {
    if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" || process.env.GITHUB_REF !== "refs/heads/"+defaultBranch) return skip("Manual run must use the default branch.");
    prNumber = Number(process.env.MANUAL_PR);
    check = process.env.MANUAL_CHECK;
    route = process.env.MANUAL_ROUTE || "auto";
    manualModel = process.env.MANUAL_MODEL || "";
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !SUITE.test(check || "") ||
      !ROUTES.has(route) || (route === "manual" && !/^opencode\/[A-Za-z0-9._/-]+$/.test(manualModel))) throw new Error("Invalid dispatch inputs");
  let pr;
  for (let i=0;i<5;i++) {
    pr = await github("/repos/"+repo+"/pulls/"+prNumber);
    if (pr.mergeable !== null) break;
    await new Promise(r=>setTimeout(r,3000));
  }
  if (!validatePR(pr,repo,defaultBranch,trigger)) return skip("PR is stale, conflicting, closed, or not an original same-repository Dependabot PR.");
  const files = await collect("/repos/"+repo+"/pulls/"+prNumber+"/files");
  if (!validFiles(files)) return skip("PR already contains source changes or is not a manifest/lockfile update. This prevents repair loops.");
  const again = await github("/repos/"+repo+"/pulls/"+prNumber);
  if (!validatePR(again,repo,defaultBranch,trigger) || again.head.sha!==pr.head.sha || again.base.sha!==pr.base.sha || again.merge_commit_sha!==pr.merge_commit_sha) return skip("PR moved during resolution.");
  output({eligible:"true", pr:prNumber, base:pr.base.sha, head:pr.head.sha, merge:pr.merge_commit_sha,
    branch:pr.head.ref, check, risk:classify(pr.title), route, manual_model:manualModel});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
}
