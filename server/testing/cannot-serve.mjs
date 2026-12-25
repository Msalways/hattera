// Preload for a test that runs the real entry of the CLI or the companion
// only to see it refuse bad input. Under it the process can listen on no port
// or socket and can start no server, desktop app or browser, on CI too: if the
// refusal under test ever stops working, the child fails here instead of
// serving. The server-start guard therefore lets such a child run
// (CANNOT_SERVE in server/testing/server-start-guard.ts).
import { Socket } from "node:dgram";
import { Server } from "node:net";
import { installServerStartGuard } from "./server-start-guard.ts";

const refuse = () => { throw new Error("This process may not listen (server/testing/cannot-serve.mjs)."); };
Server.prototype.listen = refuse;
Socket.prototype.bind = refuse;
installServerStartGuard(undefined, false);
