// The pieces every engine's permission review (ProviderInstance
// .reviewPermission, SV-12) shares. A review is the lead deciding one risky
// request for the owner, so on every engine it is:
//
// - isolated: a fresh request, session or process, never a chat's, so the
//   review lands in no conversation's history;
// - tool-free: no tools and no MCP servers are mounted, and anything the
//   engine still asks for (a permission, a file, a terminal) is refused and
//   ends the call. A review can never act;
// - private: the prompt goes in a request body or on stdin, never in argv,
//   where process listings and diagnostics would show the request's command;
// - bounded: abortable by the caller's signal, a timeout of its own, and an
//   answer cap; an engine process works in an empty temp folder that is
//   removed after.
//
// The same call writes the summary of a long conversation on an engine that
// has no lighter text call (toolFreeText), so every engine can write one.
//
// The model is the engine's own cheapest listed model (reviewModel): a
// review is one short JSON answer, so a small fast model is the right one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog, ProviderInstance, TextGenerationOptions } from "../contracts.ts";
import { listPriceFor } from "../model-prices.ts";

/** An engine's own cap on one review call; the lead review's own clock
 * (LEAD_REVIEW_TIMEOUT_MS) is shorter and aborts it first. */
export const REVIEW_TIMEOUT_MS = 60_000;
/** Far more than one verdict object needs; past it the answer is refused. */
export const REVIEW_MAX_CHARS = 20_000;
/** The same for a question asked through the isolated call (plainText). */
export const PLAIN_TEXT_MAX_CHARS = 60_000;
/** Temp folders of engine-process reviews start with this. */
export const REVIEW_FOLDER_PREFIX = "omb-review-";

type CatalogOption = ModelCatalog["options"][number];

/** What one million input plus output tokens cost on a model, from the
 * catalog's own price or the built-in list price; undefined when neither
 * says. A free or subscription basis says nothing about the model's size. */
function costOf(option: CatalogOption, at: Date): number | undefined {
  const reported = option.price;
  if (reported?.basis === "metered" && reported.usdPerMTok) return reported.usdPerMTok.input + reported.usdPerMTok.output;
  const listed = listPriceFor(option.id, at);
  return listed ? listed.inputPerMillion + listed.outputPerMillion : undefined;
}

/** The model a review runs on: the catalog's cheapest priced model (price is
 * the one data-backed sign of a small, fast model), else the catalog's own
 * default. Never a name: it decides by catalog data only. Empty when the
 * catalog offers nothing, which leaves the engine on its own default. */
export function reviewModel(catalog: ModelCatalog, at: Date = new Date()): string {
  let best: { id: string; cost: number } | undefined;
  for (const option of catalog.options) {
    if (!option.id.trim() || option.ownChoice) continue;
    const cost = costOf(option, at);
    if (cost !== undefined && (!best || cost < best.cost)) best = { id: option.id, cost };
  }
  return best?.id ?? (catalog.default.trim() || catalog.options.find((option) => option.id.trim())?.id || "");
}

/** The price reviewModel chose by, for ranking engines against each other;
 * undefined when the engine's review model has no known price. */
export function reviewModelCost(catalog: ModelCatalog, at: Date = new Date()): number | undefined {
  const id = reviewModel(catalog, at);
  const option = catalog.options.find((candidate) => candidate.id === id);
  return option ? costOf(option, at) : undefined;
}

/** Run `review` in a fresh empty temp folder, removed afterwards whatever
 * the outcome. A cleanup failure (Windows can hold the folder a moment after
 * the process exits) never replaces the review's own result or error. */
export async function inReviewFolder<T>(engine: string, review: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), `${REVIEW_FOLDER_PREFIX}${engine.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-`));
  try {
    return await review(cwd);
  } finally {
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left for the OS */ }
  }
}

/** The answer, trimmed; an empty or oversized one is an error. */
export function reviewAnswer(text: string, engine: string, maxChars = REVIEW_MAX_CHARS): string {
  const answer = text.trim();
  if (!answer) throw new Error(`${engine} review returned no answer`);
  if (answer.length > maxChars) throw new Error(`${engine} review answer exceeded its limit`);
  return answer;
}

/** A tool-free text call on any engine: its own (generateText), else the
 * isolated call above, which is stricter. That one starts a process on most
 * engines, so this is for rare work such as a summary, not for titles. It
 * reports no usage. */
export function toolFreeText(instance: Pick<ProviderInstance, "generateText" | "reviewPermission">): ((prompt: string, options?: TextGenerationOptions) => Promise<string>) | undefined {
  if (instance.generateText) return instance.generateText.bind(instance);
  const isolated = instance.reviewPermission?.bind(instance);
  return isolated && ((prompt, options) => isolated(prompt, options?.signal));
}

/** The error a review rejects with when its caller gave up. */
export const reviewAborted = (engine: string) => new Error(`${engine} review aborted`);
