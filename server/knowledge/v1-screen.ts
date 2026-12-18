// After the owner's switch to Hattera's knowledge (features.knowledgeMemory)
// v1 memory is read-only and leaves the prompts, except team memory, which
// every bot of a section still reads. v2 keeps a health or other sensitive
// fact out of a bot's prompt unless the owner grants that bot sensitive
// facts (audience.ts), and never stores a secret (never-save.ts). v1 text
// carries no sensitivity of its own, so a v1 line that names health or
// safety, or holds a secret, is held back from prompts. It stays saved,
// shown where the owner manages it and imported as a legacy episode.
import { alwaysCore } from "../memory-entries.ts";
import { hasNeverSave } from "./never-save.ts";

/** Whether a v1 line stays out of prompts after the switch. */
export function heldBackFromPrompts(text: string): boolean {
  return alwaysCore(text) || hasNeverSave(text);
}
