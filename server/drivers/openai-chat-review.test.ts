// A lead's permission review on the API chat family (reviewPermission,
// SV-12): one chat completion with no tools in the request, the prompt only in
// the request body, on the catalog's review model, abortable, and refusing a
// reply that calls a tool anyway. Every chat driver shares this runtime
// (createOpenAIChatRuntime); one built on it each covers the rest.
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderDriver, ProviderInstance } from "../contracts.ts";
import { CerebrasDriver } from "./cerebras.ts";
import { GroqDriver } from "./groq.ts";
import { MistralDriver } from "./mistral.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { reviewModel } from "./review-call.ts";

const VERDICT = '{"verdict":"approve","reason":"needed"}';
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const answer = (content: string | null, extra: Record<string, unknown> = {}) => reply({ choices: [{ message: { content, ...extra }, finish_reason: "stop" }] });

let instance: ProviderInstance | undefined;
afterEach(async () => {
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllGlobals();
});

async function create<Config>(driver: ProviderDriver<Config>, environment: Record<string, string>, respond: (body: any, signal: AbortSignal) => Response | Promise<Response>) {
  ensureDirs();
  const calls: any[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/chat/completions")) return new Response("{}", { status: 404 });
    const body = JSON.parse(init!.body as string);
    calls.push({ body, signal: init!.signal });
    return respond(body, init!.signal as AbortSignal);
  }));
  instance = await driver.create({ instanceId: `review-${driver.driverKind}`, displayName: "Review", enabled: true, environment, config: driver.defaultConfig() });
  return { engine: instance, calls };
}

describe("API chat permission review", () => {
  it.each([
    ["openai-compat", OpenAICompatDriver as ProviderDriver<unknown>, { OPENAI_COMPAT_API_KEY: "k" }],
    ["groq", GroqDriver as ProviderDriver<unknown>, { GROQ_API_KEY: "k" }],
    ["mistral", MistralDriver as ProviderDriver<unknown>, { MISTRAL_API_KEY: "k" }],
    ["cerebras", CerebrasDriver as ProviderDriver<unknown>, { CEREBRAS_API_KEY: "k" }],
  ])("sends one tool-free request on %s with the prompt in the body only", async (_name, driver, environment) => {
    const { engine, calls } = await create(driver, environment, () => answer(VERDICT));
    await expect(engine.reviewPermission!("review this request")).resolves.toBe(VERDICT);
    expect(calls).toHaveLength(1);
    const { body } = calls[0];
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
    expect(body.messages).toEqual([{ role: "user", content: "review this request" }]);
    expect(body.model).toBe(reviewModel(engine.models));
  });

  it("refuses a reply that calls a tool, and an empty one", async () => {
    const { engine } = await create(OpenAICompatDriver as ProviderDriver<unknown>, { OPENAI_COMPAT_API_KEY: "k" },
      () => answer(null, { tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{}" } }] }));
    await expect(engine.reviewPermission!("p")).rejects.toThrow(/tool calls/);
    await engine.dispose();
    const empty = await create(OpenAICompatDriver as ProviderDriver<unknown>, { OPENAI_COMPAT_API_KEY: "k" }, () => answer(""));
    await expect(empty.engine.reviewPermission!("p")).rejects.toThrow(/no answer/);
  });

  it("aborts on the caller's signal, and fails at once without a key", async () => {
    const { engine, calls } = await create(OpenAICompatDriver as ProviderDriver<unknown>, { OPENAI_COMPAT_API_KEY: "k" },
      (_body, signal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const controller = new AbortController();
    const pending = engine.reviewPermission!("p", controller.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toThrow(/review aborted/);
    await engine.dispose();
    const keyless = await create(MistralDriver as ProviderDriver<unknown>, {}, () => answer(VERDICT));
    await expect(keyless.engine.reviewPermission!("p")).rejects.toThrow(/Mistral API key/);
    expect(keyless.calls).toEqual([]);
  });
});
