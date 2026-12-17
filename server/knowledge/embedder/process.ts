// K-18: the embedder child process (forked by client.ts: with
// ELECTRON_RUN_AS_NODE=1 in the desktop app, a plain fork in the npm
// install). It loads the embedding runtime and the model only from the
// component folders the owner downloaded (load-runtime.ts); with either
// missing it answers "unavailable" and exits.
import { loadRuntime } from "./load-runtime.ts";
import { EMBEDDER_ENV } from "./protocol.ts";
import { serveEmbedder } from "./serve.ts";

await serveEmbedder(() => loadRuntime({
  runtimeFolder: process.env[EMBEDDER_ENV.runtime] ?? "",
  modelFolder: process.env[EMBEDDER_ENV.model] ?? "",
  threads: Number(process.env[EMBEDDER_ENV.threads] ?? 0) || undefined,
}));
