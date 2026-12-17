// K-18: the embedder child for tests: the real protocol (serve.ts) around
// the fake backend (fake.ts), plus knobs a test sets in the environment:
//   FAKE_EMBEDDER_BUSY_MS     burn this much CPU per request, to show the
//                             server's event loop is not blocked;
//   FAKE_EMBEDDER_CRASH_ON    die by SIGKILL when a text equals it;
//   FAKE_EMBEDDER_UNAVAILABLE answer "unavailable" with this reason;
//   FAKE_EMBEDDER_ENV_OUT     write the child's environment to this file.
// Never spawned by the server outside tests.
import { writeFileSync } from "node:fs";

import { fakeBackend } from "./fake.ts";
import { RuntimeMissingError } from "./protocol.ts";
import { serveEmbedder } from "./serve.ts";

const busyMs = Number(process.env.FAKE_EMBEDDER_BUSY_MS ?? 0);
const crashOn = process.env.FAKE_EMBEDDER_CRASH_ON;
const unavailable = process.env.FAKE_EMBEDDER_UNAVAILABLE;
if (process.env.FAKE_EMBEDDER_ENV_OUT) writeFileSync(process.env.FAKE_EMBEDDER_ENV_OUT, JSON.stringify(process.env));

await serveEmbedder(async () => {
  if (unavailable) throw new RuntimeMissingError(unavailable);
  return {
    modelId: fakeBackend.modelId,
    async embed(texts, mode) {
      if (crashOn && texts.includes(crashOn)) process.kill(process.pid, "SIGKILL");
      const until = Date.now() + busyMs;
      while (Date.now() < until) { /* busy, as a model would be */ }
      return fakeBackend.embed(texts, mode);
    },
  };
});
