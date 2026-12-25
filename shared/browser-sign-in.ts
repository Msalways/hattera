/** The port `hattera` uses when none is named. */
export const DEFAULT_PORT = 8799;

/** The command that signs a browser in to the server on this port, as the
 * CLI, the server and the web page all print it. It names the port when the
 * bare command would look for the server on another one. */
export function browserSignInCommand(port: number = DEFAULT_PORT): string {
  return `hattera open${port === DEFAULT_PORT ? "" : ` --port ${port}`}`;
}

/** The ways to sign a browser in that a server has right now. The server
 * alone knows them; every text that names a way reads them from here. */
export interface SignInWays {
  /** Someone can press Enter in the server's own terminal: the `hattera
   * serve` that started it is listening there. Null: it cannot tell. */
  servingTerminal: boolean | null;
  /** The server treats a command run on this computer as its owner's, so it
   * answers `hattera open` and `hattera pair` while no bot is working. */
  openCommand: boolean;
  /** The port the server listens on. */
  port: number;
  /** The one-time setup code (server/setup-code.ts). `open`: the one in the
   * server's log works now. `restart`: a restart writes a new one. */
  setupCode: "open" | "restart" | "none";
  /** The sign-in page takes a GitHub or email sign-in. */
  accountSignIn: boolean;
  /** Someone is signed in as an owner or admin, and can make a pairing code. */
  pairingCode: boolean;
}

/** `unknown`: the server did not say, or has not answered yet. It is never
 * read as having a way, nor as having none. */
export type SignInWay = "terminal-or-open" | "terminal" | "open" | "none" | "unknown";

/** The ways as an answer carried them, or null when it did not say. */
export function readSignInWays(value: unknown): SignInWays | null {
  if (!value || typeof value !== "object") return null;
  const field = (name: keyof SignInWays): unknown => Reflect.get(value, name);
  const servingTerminal = field("servingTerminal"), openCommand = field("openCommand"), port = field("port");
  const setupCode = field("setupCode"), accountSignIn = field("accountSignIn"), pairingCode = field("pairingCode");
  if (typeof servingTerminal !== "boolean" && servingTerminal !== null) return null;
  if (typeof openCommand !== "boolean" || typeof port !== "number" || typeof accountSignIn !== "boolean" || typeof pairingCode !== "boolean") return null;
  if (setupCode !== "open" && setupCode !== "restart" && setupCode !== "none") return null;
  return { servingTerminal, openCommand, port, setupCode, accountSignIn, pairingCode };
}

/** Which of the two ways to a sign-in link to name: the terminal and `hattera open`. */
export function signInWay(ways: SignInWays | null): SignInWay {
  if (!ways) return "unknown";
  if (ways.servingTerminal) return ways.openCommand ? "terminal-or-open" : "terminal";
  if (ways.openCommand) return "open";
  return ways.servingTerminal === null ? "unknown" : "none";
}
