// Where Claude's model list comes from (engine-updates S3). The list used to
// be compiled into Hattera, so a model Claude Code shipped never reached the
// picker until a Hattera release. It now comes from what runs the turns:
//
// - Signed in with a Claude account (or on Bedrock, Vertex or a gateway):
//   the installed CLI's own list. Its stream-json control channel answers an
//   `initialize` request with the models its /model picker offers this
//   account, each with the value `--model` takes (the Agent SDK's
//   supportedModels() reads the same answer). Neither `--help` (it gives
//   alias examples, not a list) nor `--model` (an unknown id is only refused
//   by the API, mid-turn) lists anything, and the `init` frame names only
//   the model in use.
// - On an API key against Anthropic's own API: the Models API, which lists
//   the exact ids that key can call, the moment they ship. The CLI's list is
//   what is left when that call fails.
//
// Both are `provider-listed`. When neither answers, the driver shows the list
// it ships, labeled `fallback`, and never mixes the two.
import { randomUUID } from "node:crypto";

import { killCliTree, spawnCli } from "../procs.ts";
import { keyedFetch } from "../keyed-fetch.ts";

/** One model as Claude Code or the Models API listed it. */
export interface ListedClaudeModel {
  id: string;
  label: string;
  /** What the source says this id runs now, in its own words: Claude
   * Code's display name for it. An alias (`default`, a family name) keeps
   * its id across updates while what it runs moves on; the pool follows a
   * change here (ModelCatalog option `listedAs`). */
  listedAs?: string;
  /** Input context window, when the source states it. */
  contextWindow?: number;
  /** The concrete model id this row runs now, as the source states it:
   * Claude Code's `resolvedModel` for an alias ("Canonical wire model id
   * this row's value resolves to"), or the Models API's own id. It looks
   * the model up in a price list, and the catalog carries it as `resolvesTo`;
   * never derived from the id text, and absent when the source gave none. */
  resolvedModel?: string;
}

/** The value Claude Code lists for "its own default": the turn passes no
 * `--model`, so the CLI picks the model it would pick by itself. */
export const CLAUDE_CLI_DEFAULT_MODEL = "default";

/** An id the CLI can take as one `--model` argument: no spaces or control
 * characters, and never read as a flag. */
const LISTED_ID = /^[^\s-][^\s]{0,199}$/;

function idOf(value: unknown): string | null {
  return typeof value === "string" && LISTED_ID.test(value) ? value : null;
}

function labelOf(value: unknown, id: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : id;
}

/** The row with its label, and that label as what the id runs when the
 * source named it. */
function named(id: string, name: unknown): ListedClaudeModel {
  const label = labelOf(name, id);
  return typeof name === "string" && name.trim() ? { id, label, listedAs: label } : { id, label };
}

/** The models in Claude Code's answer to `initialize` (its `response`
 * object): `models: [{ value, resolvedModel?, displayName, description }]`.
 * `resolvedModel` is kept when it is a usable id. Nothing else in
 * the answer is read (it also carries the account, commands and session
 * state, which are never kept or logged). The list mixes aliases (`default`,
 * a family name), full and dated ids, and bracketed forms such as a
 * long-context one: each value is kept as Claude Code gave it, the exact
 * `--model` argument, never split or read for meaning. Rows without a usable
 * value are dropped; repeated values keep the first. */
export function parseClaudeInitializeModels(response: unknown): ListedClaudeModel[] {
  const models = response && typeof response === "object" ? (response as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return [];
  const seen = new Set<string>();
  const listed: ListedClaudeModel[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { value?: unknown; displayName?: unknown; resolvedModel?: unknown };
    const id = idOf(row.value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const resolved = idOf(row.resolvedModel);
    listed.push({ ...named(id, row.displayName), ...(resolved ? { resolvedModel: resolved } : {}) });
  }
  return listed;
}

/** Why a listing gave nothing. `answered`: the CLI replied and listed no
 * models, or refused the request (a build without it): the same binary will
 * answer the same way, so the answer can be kept for that binary. Anything
 * else (it did not start, did not answer in time, exited) may pass. */
export class ClaudeListingError extends Error {
  readonly answered: boolean;
  constructor(message: string, answered: boolean) {
    super(message);
    this.answered = answered;
  }
}

/** Ask the installed CLI for its models over the stream-json control
 * channel. No user message is sent, so no model is called; the process is
 * stopped once it has answered. Rejects with ClaudeListingError. */
export function listClaudeCliModels(input: {
  cli: string;
  /** The launch flags a turn would pass for its isolation (version-gated). */
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
}): Promise<ListedClaudeModel[]> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(input.cli, [
        "-p",
        "--output-format", "stream-json",
        "--input-format", "stream-json",
        "--verbose",
        ...input.args,
      ], { cwd: input.cwd, env: input.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(new ClaudeListingError(`Claude Code could not start to list its models: ${error instanceof Error ? error.message : String(error)}`, false));
      return;
    }
    const requestId = randomUUID();
    let settled = false;
    let buffer = "";
    const finish = (outcome: { models: ListedClaudeModel[] } | { error: ClaudeListingError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killCliTree(child).catch(() => false);
      if ("models" in outcome) resolve(outcome.models);
      else reject(outcome.error);
    };
    const timer = setTimeout(
      () => finish({ error: new ClaudeListingError("Claude Code did not list its models in time.", false) }),
      input.timeoutMs ?? 10_000,
    );
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let frame: { type?: unknown; response?: { subtype?: unknown; request_id?: unknown; response?: unknown; error?: unknown } };
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame?.type !== "control_response" || frame.response?.request_id !== requestId) continue;
        if (frame.response.subtype !== "success") {
          const why = typeof frame.response.error === "string" ? `: ${frame.response.error}` : "";
          finish({ error: new ClaudeListingError(`This Claude Code does not list its models${why}.`, true) });
          return;
        }
        const models = parseClaudeInitializeModels(frame.response.response);
        finish(models.length
          ? { models }
          : { error: new ClaudeListingError("Claude Code answered with no models.", true) });
        return;
      }
    });
    // Drained so a chatty CLI never blocks on a full pipe; not shown.
    child.stderr.resume();
    child.on("error", (error) => finish({ error: new ClaudeListingError(`Claude Code could not start to list its models: ${error.message}`, false) }));
    child.on("close", () => finish({ error: new ClaudeListingError("Claude Code exited before listing its models.", false) }));
    child.stdin.on("error", () => { /* a CLI that exited at once; `close` reports it */ });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`);
  });
}

/** Anthropic's own API, where an API-key instance's turns go when nothing
 * points Claude Code elsewhere. */
export const ANTHROPIC_API_ORIGIN = "https://api.anthropic.com";
const MODELS_PAGE_LIMIT = 1000;
const MODELS_MAX_PAGES = 10;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Every model an Anthropic API key can call, from the Models API at
 * `baseUrl` (where Claude Code sends that key's turns; Anthropic's own API by
 * default): newest first, as the API orders them, with the display name and
 * input window it states. Throws on any failure: a partial list is not a
 * list. A test run never reaches a remote API (as for local injects,
 * local-inject.ts): only a base URL the test points at its own local server. */
export async function listAnthropicApiModels(input: {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<ListedClaudeModel[]> {
  const root = (input.baseUrl?.trim() || ANTHROPIC_API_ORIGIN).replace(/\/+$/, "");
  const endpoint = root.endsWith("/v1") ? `${root}/models` : `${root}/v1/models`;
  if (!input.fetch && process.env.VITEST === "true" && !LOOPBACK_HOSTS.has(new URL(endpoint).hostname)) {
    throw new Error("Tests call no Models API but their own local one.");
  }
  const doFetch = input.fetch ?? keyedFetch;
  const listed: ListedClaudeModel[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; page < MODELS_MAX_PAGES; page += 1) {
    const url = new URL(endpoint);
    url.searchParams.set("limit", String(MODELS_PAGE_LIMIT));
    if (after) url.searchParams.set("after_id", after);
    const response = await doFetch(url, {
      headers: { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    });
    if (!response.ok) throw new Error(`The Anthropic Models API answered ${response.status}.`);
    const body = await response.json() as { data?: unknown; has_more?: unknown; last_id?: unknown };
    if (!Array.isArray(body?.data)) throw new Error("The Anthropic Models API answered without a model list.");
    for (const entry of body.data) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as { id?: unknown; display_name?: unknown; max_input_tokens?: unknown };
      const id = idOf(row.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const window = typeof row.max_input_tokens === "number" && Number.isFinite(row.max_input_tokens) && row.max_input_tokens > 0
        ? { contextWindow: row.max_input_tokens }
        : {};
      // The Models API lists the concrete ids the key calls.
      listed.push({ ...named(id, row.display_name), ...window, resolvedModel: id });
    }
    if (body.has_more !== true) return listed;
    if (typeof body.last_id !== "string" || !body.last_id) throw new Error("The Anthropic Models API said there was more but gave no cursor.");
    after = body.last_id;
  }
  throw new Error("The Anthropic Models API kept paging past any real model list.");
}
