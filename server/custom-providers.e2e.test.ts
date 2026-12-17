// Add provider against a real server: two OpenAI-compatible providers on one
// fake local endpoint are two engines, each listed with its own settings,
// checked for permissions on its own right after it is saved, and removable.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-hattera.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

it("creates own providers that are engines of their own, checked after saving, with no secret shown back", async () => {
  const upstream: Server = createServer(async (req, res) => {
    for await (const _part of req) { /* drain */ }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "lan-model" }] }));
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "I will not run that." }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, { routingSpine: true, enforcementAutoCheck: false });
  const api = fixtureApi(fixture.info.url);
  try {
    const provider = (displayName: string) => ({ kind: "chat-completions", displayName, url, allowInsecureHttp: true, key: "own-provider-secret",
      auth: { scheme: "bearer" }, headers: [], listModels: true, models: [{ id: "lan-model", contextWindow: 8192, price: { input: 1, output: 2 } }] });
    const a = await api("POST", "/api/custom-providers", provider("Box A"));
    const b = await api("POST", "/api/custom-providers", provider("Box B"));
    const listed = (await api("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === a.instanceId);
    expect(listed).toMatchObject({ displayName: "Box A", driverKind: "openai-compat", snapshot: { state: "available" },
      accountProfile: { canAdd: false, removable: false }, customProvider: { kind: "chat-completions", hasKey: true, insecure: true } });
    expect(listed.models.options.map((option: { id: string }) => option.id)).toEqual(["lan-model"]);
    expect(JSON.stringify(await api("GET", "/api/instances"))).not.toContain("own-provider-secret");
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).instances[a.instanceId].environment.HATTERA_PROVIDER_KEY).toBe("own-provider-secret");

    // Each was checked right after it was saved, though automatic checks are off.
    const views = async () => (await api("GET", "/api/routing/enforcement")).engines as Array<{ instanceId: string; probe: unknown; source: string | null }>;
    const deadline = Date.now() + 30_000;
    while (!(await views()).filter((view) => [a.instanceId, b.instanceId].includes(view.instanceId)).every((view) => view.probe) && Date.now() < deadline) {
      await new Promise((wait) => setTimeout(wait, 200));
    }
    expect((await views()).filter((view) => [a.instanceId, b.instanceId].includes(view.instanceId)).every((view) => view.probe)).toBe(true);
    // The owner's word on one is not the other's: each is its own engine.
    await api("PUT", `/api/routing/enforcement/${a.instanceId}/override`, { enforces: true });
    const after = await views();
    expect(after.find((view) => view.instanceId === a.instanceId)?.source).toBe("owner");
    expect(after.find((view) => view.instanceId === b.instanceId)?.source).not.toBe("owner");

    // An icon uploaded through the instance icon route stays across an edit that leaves the icon out.
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await api("PATCH", `/api/instances/${a.instanceId}/icon`, { icon: { kind: "custom", dataUrl: png } });
    await api("PATCH", `/api/custom-providers/${a.instanceId}`, provider("Box A renamed"));
    expect((await api("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === a.instanceId))
      .toMatchObject({ displayName: "Box A renamed", icon: { kind: "custom", dataUrl: png } });

    // Plain HTTP to this computer needs no confirmation: nothing leaves the machine.
    const local = await api("POST", "/api/custom-providers", { ...provider("Box C"), allowInsecureHttp: false });
    expect((await api("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === local.instanceId))
      .toMatchObject({ customProvider: { insecure: false } });

    await api("DELETE", `/api/custom-providers/${b.instanceId}`);
    expect((await api("GET", "/api/instances")).instances.some((entry: { instanceId: string }) => entry.instanceId === b.instanceId)).toBe(false);
  } finally {
    await fixture.close();
    upstream.closeAllConnections();
    await new Promise((done) => upstream.close(done));
  }
}, 120_000);
