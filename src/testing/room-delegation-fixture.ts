// The scripted delegation (UI-32): a room task thread where the lead hands
// work out twice inside a discussion, one teammate has reported and one is
// still working, the lead offers choices on an option card, and one member's
// turn asks for two file edits at once. The audit could not drive a real
// delegation, so this is the transcript such a run leaves, in the shape the
// server writes it (roomRequest with botIds on the request line, requestId
// and status on each result line). Names are neutral placeholders.
import type { Bot, Group, Message } from "@/state/store";

const member = (id: string, name: string, color: Bot["color"]): Bot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `${id}-own`, name, title: "", description: "", color,
  notifications: false, unread: false, busy: false, messages: [], modelSelection: { instanceId: "engine-a", model: "model-a" },
});

export const lead = member("pepper", "Pepper", "green");
export const quill = member("quill", "Quill", "purple");
export const scout = member("scout", "Scout", "blue");
export const roomMembers: Bot[] = [lead, quill, scout];

const from = (bot: Bot) => ({ botId: bot.id, name: bot.name, color: bot.color });

export const delegationMessages: Message[] = [
  { id: "ask", role: "user", kind: "text", at: 1, text: "Find a headline for the launch page." },
  { id: "plan", role: "bot", kind: "text", at: 2, from: from(lead), turnId: "lead-1", text: "I will split this between Quill and Scout." },
  // Round 1: Quill writes headlines, and has reported.
  { id: "req-1", role: "bot", kind: "text", at: 3, from: from(lead), text: "@Quill write 3 headlines",
    roomRequest: { id: "node-q", phase: "request", botIds: [quill.id] } },
  { id: "res-1", role: "bot", kind: "activity", at: 4, from: from(quill),
    tool: { name: "Quill replied", ok: true, output: "1. Ship faster\n2. Less waiting\n3. Built for teams" },
    comm: { groupId: "room", threadId: "task-1", withBotId: quill.id, withName: quill.name, withColor: quill.color },
    roomRequest: { id: "node-q", phase: "result", requestId: "node-q", status: "completed" } },
  // Round 2: Scout checks competitors, still working.
  { id: "req-2", role: "bot", kind: "text", at: 5, from: from(lead), text: "@Scout check 4 competitor sites",
    roomRequest: { id: "node-s", phase: "request", botIds: [scout.id] } },
  // The lead offers choices.
  { id: "pick", role: "bot", kind: "options", at: 6, from: from(lead),
    card: { title: "Which headline should we use?", subtitle: "Quill wrote three.", options: ["Use this one", "Ask for 3 more", "Something else"] } },
  // Scout's turn asks for two edits at once.
  { id: "edit-1", role: "bot", kind: "options", at: 7, from: from(scout), turnId: "scout-1",
    card: { title: "Approval needed", subtitle: "{\"file_path\":\"notes/competitors.md\"}", options: ["Allow", "Deny"], tool: "Edit", requestId: "r-1", requestType: "permission" } },
  { id: "edit-2", role: "bot", kind: "options", at: 7, from: from(scout), turnId: "scout-1",
    card: { title: "Approval needed", subtitle: "{\"file_path\":\"notes/sources.md\"}", options: ["Allow", "Deny"], tool: "Write", requestId: "r-2", requestType: "permission" } },
];

export function delegationRoom(messages: Message[] = delegationMessages): Group {
  return {
    id: "room", name: "Launch", threadId: "task-1", memberIds: roomMembers.map((bot) => bot.id), messages, unread: false,
    tasks: [{ threadId: "task-1", title: "Launch headline", createdAt: 1, kind: "task", status: "open", hasCard: true, cardVersion: 1,
      discussion: { discussionId: "d1", status: "open", roundsUsed: 2, budget: 3 } }],
  } as unknown as Group;
}
