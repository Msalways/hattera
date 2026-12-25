// What a command says when a server gives it no way in: worded once, from the
// refusal's code and the ways to sign in that it carried, never from its text.
import { browserSignInCommand, readSignInWays, signInWay, type SignInWays } from "../shared/browser-sign-in.ts";
import { SERVICE_TRUST_CODE, WIDEN_NEEDS_PERSON_CODE, namesInWords } from "./request-auth.ts";

/** The ways to sign a browser in to the server on this port, as the end of a
 * sentence. Names only those the server says it has; empty when it says none. */
function waysToSignIn(port: number, signIn: SignInWays | null): string {
  if (!signIn) return "";
  const page = `http://127.0.0.1:${port}/pair`;
  const ways = [
    signIn.servingTerminal && "press Enter in the terminal where Hattera runs",
    signIn.setupCode === "open" && `enter the one-time setup code from the server's log at ${page}`,
    signIn.setupCode === "restart" && `restart the server, then enter the one-time setup code it writes to its log at ${page}`,
    signIn.accountSignIn && `sign in with your account at ${page}`,
    signIn.pairingCode && "make a pairing code in a browser that is already signed in (Settings → Remote access)",
  ].filter((way) => typeof way === "string");
  return ways.length ? ` To sign a browser in: ${ways.join("; or ")}.` : "";
}

/** What to say when a server treats this command as a local service rather
 * than its owner (OMB_LOOPBACK_TRUST=service, the default without hattera web). */
export function serviceTrustHelp(port: number, signIn: SignInWays | null): string {
  return `This server does not treat commands on this computer as its owner, so it will not pair devices or list sessions for them. A signed-in browser does both in Settings → Remote access.${waysToSignIn(port, signIn)}`;
}

/** Why the server gave no sign-in link, worded once for every command. It
 * names only the ways to one that the server says it has. */
export class BrowserSignInRefused extends Error {
  readonly code: typeof WIDEN_NEEDS_PERSON_CODE | typeof SERVICE_TRUST_CODE;
  readonly workingBots: readonly string[];
  readonly signIn: SignInWays | null;
  constructor(port: number, refusal: { code: BrowserSignInRefused["code"]; workingBots?: readonly string[]; signIn: SignInWays | null }) {
    const { code, workingBots = [], signIn } = refusal;
    const enter = "Press Enter in the terminal where Hattera runs";
    const open = `${browserSignInCommand(port)} once no bot is working.`;
    const way = signInWay(signIn);
    super(code === SERVICE_TRUST_CODE
      ? `This server gives no sign-in link to a command run on this computer.${waysToSignIn(port, signIn)}`
      : `${namesInWords(workingBots)} ${workingBots.length > 1 ? "are" : "is"} working. ${{
        "terminal-or-open": `${enter}, or run ${open}`, terminal: `${enter}.`, open: `Run ${open}`,
        none: "Try again once no bot is working.", unknown: "Try again once no bot is working.",
      }[way]}`);
    this.name = "BrowserSignInRefused";
    this.code = code;
    this.workingBots = workingBots;
    this.signIn = signIn;
  }
}

/** The refusal this answer is, or null when it is another one: those keep the server's own words. */
export function browserSignInRefused(port: number, body: unknown): BrowserSignInRefused | null {
  if (!body || typeof body !== "object") return null;
  const code: unknown = Reflect.get(body, "code");
  if (code !== WIDEN_NEEDS_PERSON_CODE && code !== SERVICE_TRUST_CODE) return null;
  const named: unknown = Reflect.get(body, "workingBots");
  const workingBots = Array.isArray(named) ? named.filter((name: unknown): name is string => typeof name === "string") : [];
  return new BrowserSignInRefused(port, { code, workingBots, signIn: readSignInWays(Reflect.get(body, "signIn")) });
}
