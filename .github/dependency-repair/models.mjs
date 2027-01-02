import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function eligible(m) {
  const cost = m?.cost?.text;
  const cache = [cost?.input?.cache?.read, cost?.input?.cache?.write, cost?.output?.cache?.read, cost?.output?.cache?.write];
  return m?.object === "model" && m.owned_by === "opencode" && m.type === "chat" && m.capabilities?.tools?.supported === true &&
    typeof m.id === "string" && /^[A-Za-z0-9._/-]+$/.test(m.id) &&
    m.modalities?.input?.includes("text") && m.modalities?.output?.includes("text") &&
    Number.isFinite(m.limit?.context) && m.limit.context >= 32768 &&
    Number.isFinite(m.limit?.output) && m.limit.output >= 4096 &&
    cost?.input?.price === 0 && cost?.output?.price === 0 &&
    cache.every(x => x === undefined || x === 0);
}
export function rankModels(catalog,{route="auto",risk="major",manual="",priority=[],available}={}) {
  // Do not infer that Go subscriptions, connected third-party accounts, or
  // missing prices are free. Only the public OpenCode Models catalog.
  const rows = (Array.isArray(catalog?.data) ? catalog.data : []).filter(eligible).map(m=>({
    id:"opencode/"+m.id, reasoning:m.capabilities.reasoning?.supported === true,
    context:m.limit.context, output:m.limit.output, date:m.release_date || "",
  }));
  const candidates=available ? rows.filter(m=>available.has(m.id)) : rows;
  if (route === "manual") return candidates.some(m=>m.id===manual) ? [manual] : [];
  const pref = id => {const i=priority.indexOf(id);return i<0 ? priority.length : i;};
  const preferReasoning = route==="reasoning" || (route==="auto" && risk==="major");
  // These are capability heuristics, not measured model quality/latency.
  candidates.sort((a,b)=>pref(a.id)-pref(b.id) ||
    (preferReasoning ? Number(b.reasoning)-Number(a.reasoning) : route==="fast" ? Number(a.reasoning)-Number(b.reasoning) : 0) ||
    b.context-a.context || b.output-a.output || b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return [...new Set(candidates.map(m=>m.id))].slice(0,3);
}
// The public inference list contains paid and free models. Filter on actual
// metadata, not model-name suffixes; send no authentication credentials.
export async function fetchCatalog(fetcher=fetch) {
  const response=await fetcher("https://opencode.ai/inference/v1/models",{
    redirect:"error",signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw new Error("OpenCode catalog unavailable: HTTP "+response.status);
  const catalog=await response.json();
  if(catalog?.object!=="list" || !Array.isArray(catalog.data)) throw new Error("Unexpected OpenCode catalog format");
  return catalog;
}
export function parseAvailable(text) {
  // The pinned CLI lists provider/model IDs one per line. Ignore every
  // other provider and any diagnostic output.
  return new Set(text.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^opencode\/[A-Za-z0-9._/-]+$/.test(s)));
}
async function main() {
  const file=process.env.OPENCODE_AVAILABLE_MODELS_FILE;
  if (!file) throw new Error("Signed-out OpenCode model listing is required");
  const available=parseAvailable(readFileSync(file,"utf8"));
  if (process.argv[2] === "--assert-eligible") {
    const model=process.argv[3];
    const models=rankModels(await fetchCatalog(),{route:"manual",manual:model,available});
    if (!models.length) throw new Error("Selected model is no longer eligible for free repair");
    return;
  }
  let priority=[];
  if (process.env.MODEL_PRIORITY) {
    try {priority=JSON.parse(process.env.MODEL_PRIORITY);} catch {throw new Error("OPENCODE_MODEL_PRIORITY must be a JSON array of model IDs");}
    if(!Array.isArray(priority) || !priority.every(x=>typeof x==="string")) throw new Error("Invalid model priority");
  }
  const models=rankModels(await fetchCatalog(),{route:process.env.ROUTE,risk:process.env.RISK,manual:process.env.MANUAL_MODEL,priority,available});
  for(let i=0;i<3;i++) appendFileSync(process.env.GITHUB_OUTPUT,"model"+(i+1)+"="+(models[i]||"")+"\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,models.length ? "Eligible model order: "+models.map(x=>"`"+x+"`").join(", ")+"\n" : "No verified zero-price, tool-capable model available; no model call made.\n");
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(e=>{console.error(e.message);process.exitCode=1;});
