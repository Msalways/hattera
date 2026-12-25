// The main server's listener, and the WebSocket upgrades on it. A Node server
// has one "upgrade" event per listener, so every route that takes a socket
// over is listed here and the first one that claims the path gets the
// request. Each runs the upgrade through the same authentication gate as HTTP
// (`handle`, runtime.ts handleRequest). A path no route claims is refused.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describeFailure, holdRequests, holdUpgrades, refuseUpgrade } from "../shared/request-listener.mjs";
import { readRequestTarget } from "../shared/request-target.mjs";

type Handle = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

export interface UpgradeRoute {
  /** Whether this route takes upgrades for the path (no query). */
  claims(path: string): boolean;
  accept(req: IncomingMessage, socket: Socket, head: Buffer, handle: Handle): void;
}

const logFailure = (what: string) => (error: unknown, req?: IncomingMessage): void =>
  console.error(`[http] ${what} failed: ${describeFailure(error, req)}`);

/** An upgrade run through `handle`: a refusal is an ordinary HTTP answer on
 * the socket, and so is the 500 of a handler that fails. */
export const holdUpgradeRequest = (handle: Handle) => holdRequests(handle, logFailure("an upgrade"));

/** One of the main server's listeners: the loopback one, and the tunnel's. */
export function createMainListener(handle: Handle, routes: readonly UpgradeRoute[]): Server {
  const server = createServer(holdRequests(handle, logFailure("a request")));
  attachUpgrades(server, handle, routes);
  return server;
}

export function attachUpgrades(server: Server, handle: Handle, routes: readonly UpgradeRoute[]): void {
  server.on("upgrade", holdUpgrades((req, socket, head) => {
    if (!(socket instanceof Socket)) { socket.destroy(); return; }
    const target = readRequestTarget(req.url);
    if (!target) { refuseUpgrade(socket, 400, "Bad Request"); return; }
    const route = routes.find((candidate) => candidate.claims(target.pathname));
    if (!route) { refuseUpgrade(socket, 404, "Not Found"); return; }
    route.accept(req, socket, head, handle);
  }, logFailure("an upgrade")));
}
