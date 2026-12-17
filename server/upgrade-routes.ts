// WebSocket upgrades on the server's listeners. A Node server has one
// "upgrade" event per listener, so every route that takes a socket over is
// listed here and the first one that claims the path gets the request. Each
// runs the upgrade through the same authentication gate as HTTP
// (`handle`, runtime.ts handleRequest). A path no route claims is refused.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";

export interface UpgradeRoute {
  /** Whether this route takes upgrades for the path (no query). */
  claims(path: string): boolean;
  accept(req: IncomingMessage, socket: Socket, head: Buffer, handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>): void;
}

export function attachUpgrades(server: Server, handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>, routes: readonly UpgradeRoute[]): void {
  server.on("upgrade", (req, socket, head) => {
    if (!(socket instanceof Socket)) { socket.destroy(); return; }
    let path: string;
    try { path = new URL(req.url ?? "", "http://localhost").pathname; }
    catch { refuse(socket, 400, "Bad Request"); return; }
    const route = routes.find((candidate) => candidate.claims(path));
    if (!route) { refuse(socket, 404, "Not Found"); return; }
    route.accept(req, socket, head, handle);
  });
}

function refuse(socket: Socket, status: number, text: string): void {
  socket.on("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
