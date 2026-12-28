// A real server with a provider whose connection drops. Before the first word
// the person gets the answer and no error; a turn that does have to end names
// the provider, in the conversation itself.
import { createServer, type ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

const REPLY = "Bring an umbrella tomorrow.";

it("asks again when the provider drops the connection, and says who it was when that does not help", async () => {
  /** What the person's own turns meet, one after the other; then it works. */
  const drops: Array<(res: ServerResponse) => void> = [];
  const asked: string[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
    if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    const request = JSON.parse(body) as { stream?: boolean };
    // Titles and summaries ask without a stream.
    if (!request.stream) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Weather" }, finish_reason: "stop" }] }));
      return;
    }
    asked.push(body);
    const drop = drops.shift();
    if (drop) return drop(res);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("fixture provider has no port");
  const fixture = await launchVerificationServer();
  const api = fixtureApi(fixture.info.url);
  const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const cut = (res: ServerResponse) => { res.destroy(); };
  const cutAfterAWord = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Bring" }, finish_reason: null }] })}\n\n`, () => setTimeout(() => res.destroy(), 100));
  };
  try {
    await api("PUT", "/api/config", {
      openaiCompat: { url: `http://127.0.0.1:${address.port}/v1`, key: "fixture-key", model: "fixture-model" },
      instances: { openaiCompat: { driver: "openai-compat" } },
    });
    const { bot } = await control(["new-bot", "--name", "Dropped connection fixture"]);
    await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
    const turn = async (text: string) => {
      await control(["send", "--bot", bot.id, "--text", text]);
      return control(["wait", "--bot", bot.id, "--timeout", "60"]);
    };
    const conversation = async () => JSON.stringify(await control(["messages", "--bot", bot.id, "--limit", "20"]));

    drops.push(cut);
    expect((await turn("Will it rain tomorrow?")).status).toBe("settled");
    expect(asked).toHaveLength(2);
    expect(await conversation()).toContain(REPLY);
    expect(await conversation()).not.toMatch(/fetch failed|did not answer/);

    // It never comes back: three tries, and the provider is named.
    drops.push(cut, cut, cut);
    expect((await turn("Fix the failing date test.")).status).toBe("failed");
    expect(asked).toHaveLength(5);
    expect(await conversation()).toMatch(/did not answer: the connection failed\./);

    // A word had come: not asked again.
    drops.push(cutAfterAWord);
    expect((await turn("And on Sunday?")).status).toBe("failed");
    expect(asked).toHaveLength(6);
    expect(await conversation()).toMatch(/stopped in the middle of its answer: the connection was lost\./);

    // The conversation goes on.
    expect((await turn("And on Monday?")).status).toBe("settled");
    expect(asked).toHaveLength(7);
  } finally {
    await fixture.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
}, 180_000);
