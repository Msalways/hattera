// K-18: the embedder child's side of the protocol (protocol.ts). The entry
// files (process.ts for the real runtime, fake-process.ts for tests) call
// serveEmbedder with how to load their backend. The backend is loaded
// once, on start; requests are answered one at a time, in order.
import { RuntimeMissingError, type EmbedderBackend, type FromEmbedder, type ToEmbedder } from "./protocol.ts";

export interface EmbedderChannel {
  send(message: FromEmbedder): void;
  onMessage(listener: (message: ToEmbedder) => void): void;
  exit(code: number): void;
}

/** The IPC channel of a forked child. */
export function processChannel(): EmbedderChannel {
  if (!process.send) throw new Error("The embedder runs as a forked child process with an IPC channel.");
  return {
    send: (message) => { process.send!(message); },
    onMessage: (listener) => { process.on("message", (message) => listener(message as ToEmbedder)); },
    exit: (code) => { process.exit(code); },
  };
}

export async function serveEmbedder(load: () => Promise<EmbedderBackend>, channel: EmbedderChannel = processChannel()): Promise<void> {
  let backend: EmbedderBackend;
  try {
    backend = await load();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof RuntimeMissingError) {
      channel.send({ type: "unavailable", reason });
      channel.exit(0);
      return;
    }
    throw error;
  }
  let queue = Promise.resolve();
  channel.onMessage((message) => {
    if (message.type === "shutdown") {
      queue = queue.then(() => channel.exit(0));
      return;
    }
    if (message.type !== "embed") return;
    queue = queue.then(async () => {
      try {
        channel.send({ type: "vectors", id: message.id, vectors: await backend.embed(message.texts, message.mode) });
      } catch (error) {
        channel.send({ type: "failed", id: message.id, error: error instanceof Error ? error.message : String(error) });
      }
    });
  });
  channel.send({ type: "ready", modelId: backend.modelId });
}
