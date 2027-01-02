import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function eligible(m) {
  const cost = m.cost?.text;
  const cache = [cost?.input?.cache?.read, cost?.input?.cache?.write, cost?.output?.cache?.read, cost?.output?.cache?.write];
  return m.type === "chat" && m.capabilities?.tools?.supported === true &&
    /^[A-Za-z0-9._/-]+$/.test(m.id || "") &&
    m.modalities?.input?.includes("text") && m.modalities?.output?.includes("text") &&
    Number.isFinite(m.limit?.context) && m.limit.context >= 32768 &&
    Number.isFinite(m.limit?.output) && m.limit.output >= 4096 &&
    cost?.input?.price === 0 && cost?.output?.price === 0 &&
    cache.every(x => x === undefined || x === 0);
}
export function rankModels(catalog,{route="auto",risk="major",manual="",priority=[]}={}) {
  // Do not infer that Go subscriptions, connected third-party accounts, or
  // missing prices are free. Only the authenticated OpenCode Models catalog.
  const provider = catalog?.opencode;
  const rows = Object.entries(provider?.models || {}).filter(([id,m]) => id === m.id && eligible(m)).map(([,m])=>({
    id:"opencode/"+m.id, reasoning:m.capabilities.reasoning?.supported === true,
    context:m.limit.context, output:m.limit.output, date:m.release_date || "",
  }));
  if (route === "manual") return rows.filter(m=>m.id===manual).map(m=>m.id);
  const pref = id => {const i=priority.indexOf(id);return i<0 ? priority.length : i;};
  const preferReasoning = route==="reasoning" || (route==="auto" && risk==="major");
  // These are capability heuristics, not measured model quality/latency.
  rows.sort((a,b)=>pref(a.id)-pref(b.id) ||
    (preferReasoning ? Number(b.reasoning)-Number(a.reasoning) : route==="fast" ? Number(a.reasoning)-Number(b.reasoning) : 0) ||
    b.context-a.context || b.output-a.output || b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return [...new Set(rows.map(m=>m.id))].slice(0,3);
}
async function main() {
  if (!process.env.OPENCODE_API_KEY) throw new Error("Set OPENCODE_API_KEY (Models Read + inference access) to discover free models in your workspace.");
  let priority=[];
  if (process.env.MODEL_PRIORITY) {
    try {priority=JSON.parse(process.env.MODEL_PRIORITY);} catch {throw new Error("OPENCODE_MODEL_PRIORITY must be a JSON array of model IDs");}
    if(!Array.isArray(priority) || !priority.every(x=>typeof x==="string")) throw new Error("Invalid model priority");
  }
  const response=await fetch("https://opencode.ai/console/api/v1/models",{
    headers:{Authorization:"Bearer "+process.env.OPENCODE_API_KEY},redirect:"error",signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw new Error("OpenCode catalog unavailable: HTTP "+response.status);
  const models=rankModels(await response.json(),{route:process.env.ROUTE,risk:process.env.RISK,manual:process.env.MANUAL_MODEL,priority});
  for(let i=0;i<3;i++) appendFileSync(process.env.GITHUB_OUTPUT,"model"+(i+1)+"="+(models[i]||"")+"\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,models.length ? "Eligible model order: "+models.map(x=>"`"+x+"`").join(", ")+"\n" : "No verified zero-price, tool-capable model available; no model call made.\n");
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(e=>{console.error(e.message);process.exitCode=1;});
