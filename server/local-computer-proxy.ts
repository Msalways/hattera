// Near-side gate for the host CUA process. The descriptor and turn token
// travel in environment variables, never command-line arguments or logs.
import { childEnv, DESKTOP_SESSION, DIRECT } from "./child-env.ts";
import { runMcpBridge } from "./mcp-bridge.ts";
import { augmentedPath } from "./env-path.ts";

const {
  OMB_CUA_COMMAND: command,
  OMB_CUA_ARGS: encodedArgs,
  OMB_CONTROL_URL: url,
  OMB_CONTROL_TOKEN: token,
  OMB_CUA_ENV: encodedEnv,
} = process.env;

let args: string[];
let driverEnv: Record<string, string>;
try {
  const parsed: unknown = JSON.parse(encodedArgs ?? "");
  const own: unknown = JSON.parse(encodedEnv ?? "{}");
  const endpoint = new URL(url ?? "");
  if (!command?.trim() || command.includes("\0") ||
      !Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
      !own || typeof own !== "object" || Array.isArray(own) || !Object.values(own).every((value) => typeof value === "string") ||
      !token || !["http:", "https:"].includes(endpoint.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || endpoint.username || endpoint.password) {
    throw new Error("invalid connection");
  }
  args = parsed;
  driverEnv = own as Record<string, string>;
} catch {
  process.stderr.write("invalid local computer proxy connection\n");
  process.exit(2);
}

runMcpBridge({
  command: command!,
  args,
  // Never process.env: the engine that started this gate has its own
  // provider's key in it (child-env.ts).
  env: childEnv({ pass: [...DIRECT, ...DESKTOP_SESSION], set: { ...driverEnv, PATH: augmentedPath() } }),
  label: "Local Cua Driver",
  gate: { url: url!, token: token! },
});
