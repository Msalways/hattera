// Secrets planted in this process's environment, for tests that start a child
// and look at what it was given (../child-env.ts).
import { syncCredentialEnv, WORKSPACE_CREDENTIAL_ENV } from "../config.ts";

/** What only a launching shell has. No list of Hattera's names them, so a
 * child kept clean by taking names out still gets these. */
const FROM_THE_SHELL = ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OMB_LICENSE_KEY", "OMB_CLOUD_AI_TOKEN"];

const MARK = "planted-";

/** Plants one value per name: each workspace credential, each key the
 * Settings page saves, through the code that saves it, and the shell's. */
export function plantSecrets(): { names: string[]; leaked(printed: string): string[]; restore(): void } {
  const before = { ...process.env };
  const key = `${MARK}saved`;
  syncCredentialEnv({
    xai: { key }, mistral: { key }, minimax: { key }, cerebras: { key }, groq: { key }, anthropic: { key }, openaiCompat: { key }, openai: { key }, openrouter: { key },
    composio: { apiKey: key }, box: { token: key }, opencodeGo: { apiKey: key }, tts: { key, fishKey: key }, decider: { key }, imageGen: { key, customApiKey: key }, live: { key },
  } as Parameters<typeof syncCredentialEnv>[0]);
  const saved = Object.keys(process.env).filter((name) => process.env[name] === key);
  const names = [...new Set([...saved, ...WORKSPACE_CREDENTIAL_ENV, ...FROM_THE_SHELL])];
  for (const name of names) process.env[name] = `${MARK}${name}`;
  return {
    names,
    /** The planted names whose value is in what the child printed. */
    leaked: (printed) => names.filter((name) => printed.includes(`${MARK}${name}`)),
    restore() {
      for (const name of names) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    },
  };
}
