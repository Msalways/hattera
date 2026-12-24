// Owner decision (memory fix P4): Hattera's memory replaces an engine's own
// memory. While Hattera's memory serves a bot (its Memory switch, on unless
// the owner turned it off; v1 memory and, after the owner's switch, the
// knowledge store both go by it), each turn asks the engine to keep its own
// memory off (SendTurnInput.engineMemoryOff). A bot whose memory the owner
// turned off is left as its engine is set up.
import type { BotRecord } from "./store.ts";

export function engineMemoryOff(bot: Pick<BotRecord, "memoryEnabled">): boolean {
  return bot.memoryEnabled !== false;
}
