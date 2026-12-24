import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

/** Where a held failure goes. */
export type FailureLog = (error: unknown) => void;

export function holdRequests(
  handle: (req: IncomingMessage, res: ServerResponse) => unknown,
  log: FailureLog,
): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export function holdAnswer(
  res: ServerResponse,
  onAnswer: (answer: IncomingMessage) => void,
  log: FailureLog,
): (answer: IncomingMessage) => void;
export function holdUpgrades(
  handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => unknown,
  log: FailureLog,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
export function refuseUpgrade(socket: Duplex, status: number, text: string): void;
export function joinSockets(socket: Duplex, remote: Duplex): void;
export function holdConnections(
  open: (connection: Socket) => (chunk: string) => void,
  log: FailureLog,
): (connection: Socket) => void;
