// The price_change Needs-you notice against a real server: a model the owner
// put in a level while its catalog price was free is listed metered later. The owner is told on Needs you, and Keep (the pool's own
// "Keep at this price") clears it. The engine is an own provider (Add
// provider) on a fake local endpoint, the one price source a fixture can
// change offline: the pool follows every source's price the same way.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-hattera.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

it("tells the owner when a free model they placed turns metered, and Keep clears it", async () => {
  const upstream: Server = createServer(async (req, res) => {
    for await (const _part of req) { /* drain */ }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, { routingSpine: true, enforcementAutoCheck: false });
  const api = fixtureApi(fixture.info.url);
  const poll = async <T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
      await new Promise((wait) => setTimeout(wait, 200));
    }
  };
  try {
    const provider = (price: { input: number; output: number }) => ({ kind: "chat-completions", displayName: "Local box", url,
      auth: { scheme: "none" }, headers: [], listModels: false, models: [{ id: "pickle", contextWindow: 32768, price }] });
    const { instanceId } = await api("POST", "/api/custom-providers", provider({ input: 0, output: 0 }));
    const entry = async () => ((await api("GET", "/api/routing/pool")).entries as Array<{ instanceId: string; model: string; status: string; usable: boolean; placedBy: string | null; priceChange: unknown }>)
      .find((one) => one.instanceId === instanceId && one.model === "pickle");
    const setupItems = async () => ((await api("GET", "/api/needs-you")).items as Array<{ kind: string; id: string; subject?: { instanceId: string; model?: string; became?: string } }>)
      .filter((item) => item.kind === "price_change" && item.subject?.instanceId === instanceId);

    // Usable from the start, with no admission (the levels brief, rule 3); the owner puts it in a level.
    const offered = await poll(entry, (one) => one !== undefined, "the free model to be offered");
    expect(offered).toMatchObject({ status: "offered", usable: true, whyNot: null, priceChange: null });
    await api("PATCH", "/api/routing/pool", { entries: [{ instanceId, model: "pickle", level: "normal" }] });
    expect(await entry()).toMatchObject({ placedBy: "owner", usable: true, priceChange: null });
    expect(await setupItems()).toEqual([]);

    // Its listed price turns metered: the pool says so, Needs you tells the
    // owner, and it waits for their yes to money (rule 3).
    await api("PATCH", `/api/custom-providers/${instanceId}`, provider({ input: 1, output: 2 }));
    await poll(entry, (one) => Boolean(one?.priceChange), "the pool to note the price change");
    expect(await entry()).toMatchObject({ placedBy: "owner", usable: false, whyNot: "needs-yes", priceChange: { from: "free", to: "metered" } });
    const [notice, ...more] = await poll(setupItems, (items) => items.length > 0, "the price_change notice");
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ kind: "price_change", subject: { instanceId, model: "pickle", became: "metered" } });

    // Keep at this price: the model stays, and the notice is gone.
    await api("PATCH", "/api/routing/pool", { entries: [{ instanceId, model: "pickle", status: "in_pool" }] });
    expect(await entry()).toMatchObject({ placedBy: "owner", priceChange: null });
    expect(await setupItems()).toEqual([]);
  } finally {
    await fixture.close();
    upstream.closeAllConnections();
    await new Promise((done) => upstream.close(done));
  }
}, 120_000);
