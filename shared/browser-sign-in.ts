/** The port `hattera` uses when none is named. */
export const DEFAULT_PORT = 8799;

/** The command that signs a browser in to the server on this port, as the
 * CLI, the server and the web page all print it. It names the port when the
 * bare command would look for the server on another one. */
export function browserSignInCommand(port: number = DEFAULT_PORT): string {
  return `hattera open${port === DEFAULT_PORT ? "" : ` --port ${port}`}`;
}

/** The ways to a browser sign-in link that a server has right now. The server
 * alone knows them; every text that names a way reads them from here. */
export interface SignInWays {
  /** Someone can press Enter in the server's own terminal: the `hattera
   * serve` that started it is listening there. */
  servingTerminal: boolean;
  /** `hattera open` is answered here, while no bot is working. False where
   * the server does not trust a command run on this computer. */
  openCommand: boolean;
  /** The port the server listens on. */
  port: number;
}

/** `unknown`: the server did not say, or has not answered yet. It is never
 * read as having a way, nor as having none. */
export type SignInWay = "terminal-or-open" | "terminal" | "open" | "none" | "unknown";

/** The ways as an answer carried them, or null when it did not say. */
export function readSignInWays(value: unknown): SignInWays | null {
  if (!value || typeof value !== "object") return null;
  const servingTerminal: unknown = Reflect.get(value, "servingTerminal");
  const openCommand: unknown = Reflect.get(value, "openCommand");
  const port: unknown = Reflect.get(value, "port");
  return typeof servingTerminal === "boolean" && typeof openCommand === "boolean" && typeof port === "number" ? { servingTerminal, openCommand, port } : null;
}

export function signInWay(ways: SignInWays | null): SignInWay {
  if (!ways) return "unknown";
  if (ways.servingTerminal) return ways.openCommand ? "terminal-or-open" : "terminal";
  return ways.openCommand ? "open" : "none";
}
