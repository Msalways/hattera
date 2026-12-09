// The live stream's frames (GET /api/events), as a schema the client checks
// each frame against at the stream boundary in development and in tests
// (src/lib/live-frame.ts), the way src/lib/api.ts checks a route's answer
// (UI-03). One member per ServerFrame kind. Records another module already
// types (a bot, a room, a message, a routine) are checked by shape, as the
// route contracts do: an object carrying the fields the store keys on.
import { z } from "zod";
import type { DataSheet } from "../data-surface.ts";
import type { Notification } from "../notification.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { RuntimeEvent } from "../runtime-events.ts";
import type { WebhookAttempt, WebhookTrigger } from "../webhooks.ts";
import type { LiveCallState, ServerFrame, WireBot, WireGroup, WireMessage } from "../wire.ts";
import { configStatusSchema } from "./config.ts";
import { recordWith } from "./contract.ts";

const message = recordWith<WireMessage>("a message", ["id", "role", "kind", "at"]);
const bot = recordWith<WireBot>("a bot", ["id", "threadId", "name", "modelSelection"]);
const group = recordWith<WireGroup>("a room", ["id", "threadId", "name", "memberIds"]);
const queued = z.record(z.string(), z.array(z.object({ queueId: z.string(), text: z.string(), reason: z.enum(["capacity", "group-turn"]).optional() })));

const frameSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sections"), sections: z.array(z.string()) }),
  z.object({ kind: z.literal("bot.queued"), queues: queued }),
  z.object({ kind: z.literal("message"), threadId: z.string(), message }),
  z.object({ kind: z.literal("message.patch"), threadId: z.string(), message }),
  z.object({ kind: z.literal("thread"), threadId: z.string(), activeLeafId: z.string() }),
  z.object({ kind: z.literal("bot"), bot }),
  z.object({ kind: z.literal("group"), group }),
  z.object({ kind: z.literal("notify"), notification: recordWith<Notification>("a notification", ["kind", "botId", "threadId"]) }),
  z.object({ kind: z.literal("group.deleted"), groupId: z.string() }),
  z.object({ kind: z.literal("routine"), routine: recordWith<Routine>("a routine", ["id", "botId"]) }),
  z.object({ kind: z.literal("routine.deleted"), routineId: z.string() }),
  z.object({ kind: z.literal("routine.run"), run: recordWith<RoutineRun>("a routine run", ["id", "routineId"]) }),
  z.object({ kind: z.literal("webhook"), webhook: recordWith<WebhookTrigger>("a webhook", ["id", "botId"]) }),
  z.object({ kind: z.literal("webhook.attempt"), attempt: recordWith<WebhookAttempt>("a webhook attempt", ["id", "webhookId"]) }),
  z.object({ kind: z.literal("webhook.deleted"), webhookId: z.string() }),
  z.object({ kind: z.literal("runtime"), event: recordWith<RuntimeEvent>("a runtime event", ["eventId", "type", "threadId"]) }),
  z.object({ kind: z.literal("screen"), botId: z.string(), threadId: z.string(), png: z.string(), mime: z.string().optional() }),
  z.object({ kind: z.literal("computer"), botId: z.string(), state: z.enum(["provisioning", "waking"]), place: z.literal("cloud").optional() }),
  z.object({ kind: z.literal("computer-control"), botId: z.string(), held: z.boolean(), helpReason: z.string().nullable() }),
  z.object({ kind: z.literal("data"), botId: z.string(), sheet: recordWith<DataSheet>("a data sheet", ["botId", "cards"]) }),
  z.object({ kind: z.literal("bot.deleted"), botId: z.string() }),
  z.object({ kind: z.literal("live.call"), botId: z.string(), threadId: z.string(), call: recordWith<LiveCallState>("a live call", ["callId", "botId", "threadId", "status"]).nullable() }),
  configStatusSchema.extend({ kind: z.literal("config"), seq: z.number().optional() }),
]);

/** Every frame the app consumes. A kind outside this list is one the server
 * does not send to the app, or one the transport keeps (hello, ping). */
export const serverFrameSchema: z.ZodType<ServerFrame> = frameSchema;

/** The kinds above, for the stream's cheap production check. */
export const SERVER_FRAME_KINDS: ReadonlySet<string> = new Set(frameSchema.options.map((option) => option.shape.kind.value));
