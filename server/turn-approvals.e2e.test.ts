// SV-06 acceptance on a real isolated server and the native Claude permission
// broker: in Ask, "Apply all in this turn" answers the three edit cards the
// owner saw and not a fourth that arrived after the click; "Skip all" denies
// the edits it names; a command card named with them is left alone. No real
// model calls, user profiles or live application data are used.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-hattera.ts";

it("answers exactly the open edit cards of one turn that the owner named", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "hang" });
  const { url, dataDir, logPath } = fixture.info;
  const sockets: Socket[] = [];
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const messages = async (thread: string): Promise<any[]> => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages;
  const cardMessage = async (thread: string, id: string) => (await messages(thread)).find((message) => message.card?.requestId === id);
  const start = async (bot: any) => {
    const dump = join(dataDir, "fake-claude-dump.json");
    rmSync(dump, { force: true });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Hold this turn while its edit approvals are answered." }, 202);
    await expect.poll(() => existsSync(dump), { timeout: 15_000 }).toBe(true);
    return JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.ogb.args.at(-1) as string;
  };
  const ask = async (socketPath: string, tool: string, input: Record<string, unknown>) => {
    const socket = connect(socketPath);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const id = randomUUID();
    let answer: any;
    let buffer = "";
    const reply = new Promise<any>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", () => reject(new Error(`Permission socket closed before its reply: ${id}`)));
      socket.setTimeout(10_000, () => socket.destroy(new Error(`Permission reply timed out: ${id}`)));
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (!buffer.includes("\n")) return;
        answer = JSON.parse(buffer.split("\n")[0]!);
        socket.setTimeout(0);
        resolve(answer);
      });
    });
    void reply.catch(() => {});
    socket.write(JSON.stringify({ t: "ask", id, tool, input }) + "\n");
    return { id, answer: () => answer, reply };
  };
  const edit = (socketPath: string, file: string) => ask(socketPath, "Edit", { file_path: join(dataDir, file), old_string: "a", new_string: "b" });
  const opened = async (thread: string, id: string) => {
    await expect.poll(async () => Boolean((await cardMessage(thread, id))?.card)).toBe(true);
    return cardMessage(thread, id);
  };
  try {
    const bot = (await api("POST", "/api/bots", { name: "Turn edits fixture", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { approvalMode: "ask" });
    const socket = await start(bot);

    // Apply all: three edits the owner sees, then a fourth after the click.
    const seen = [await edit(socket, "a.ts"), await edit(socket, "b.ts"), await edit(socket, "c.ts")];
    const firstCard = await opened(bot.threadId, seen[0]!.id);
    for (const request of seen.slice(1)) await opened(bot.threadId, request.id);
    const turnId = firstCard.turnId as string;
    expect(turnId).toBeTruthy();
    // The tray knows the same turn for each edit item.
    await expect.poll(async () => (await api("GET", "/api/needs-you")).items
      .filter((item: any) => seen.some((request) => request.id === item.requestId))
      .map((item: any) => item.edit?.turnId)).toEqual([turnId, turnId, turnId]);
    const command = await ask(socket, "Bash", { command: "printf 'not an edit'" });
    await opened(bot.threadId, command.id);
    const later = await edit(socket, "d.ts");
    await opened(bot.threadId, later.id);

    // A card is never answered under another turn's id.
    const wrongTurn = await api("POST", `/api/threads/${bot.threadId}/answer-turn`, { turnId: "another-turn", behavior: "allow", requestIds: [later.id] });
    expect(wrongTurn).toEqual({ answered: [], skipped: [{ requestId: later.id, reason: "other-turn" }] });

    const applied = await api("POST", `/api/threads/${bot.threadId}/answer-turn`, {
      turnId, behavior: "allow", requestIds: [...seen.map((request) => request.id), command.id],
    });
    expect(applied.answered).toEqual(seen.map((request) => ({ requestId: request.id, outcome: "allowed-once" })));
    expect(applied.skipped).toEqual([{ requestId: command.id, reason: "not-edit" }]);
    for (const request of seen) expect(await request.reply).toMatchObject({ id: request.id, behavior: "allow" });
    // The fourth edit and the command still wait for the owner.
    expect(later.answer()).toBeUndefined();
    expect(command.answer()).toBeUndefined();
    expect((await cardMessage(bot.threadId, later.id)).card.answered).toBeUndefined();

    // Answering again is a no-op: those cards are settled.
    const again = await api("POST", `/api/threads/${bot.threadId}/answer-turn`, { turnId, behavior: "allow", requestIds: [seen[0]!.id] });
    expect(again).toEqual({ answered: [], skipped: [{ requestId: seen[0]!.id, reason: "settled" }] });

    // Skip all denies the edit it names; the turn is told no.
    const skipped = await api("POST", `/api/threads/${bot.threadId}/answer-turn`, { turnId, behavior: "deny", requestIds: [later.id] });
    expect(skipped.answered).toEqual([{ requestId: later.id, outcome: "rejected" }]);
    expect(await later.reply).toMatchObject({ id: later.id, behavior: "deny" });

    await api("POST", `/api/threads/${bot.threadId}/answer-turn`, { turnId, behavior: "maybe", requestIds: [command.id] }, 400);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    console.info(`Turn edit approvals real-server verification passed; isolated log: ${logPath}`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await fixture.close();
  }
}, 90_000);
