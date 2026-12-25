import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

/** Where a held failure goes, with the request it ended when there was one. */
export type FailureLog = (error: unknown, req?: IncomingMessage) => void;

export function describeFailure(error: unknown, req?: Pick<IncomingMessage, "method" | "url">): string;
export function failureMessage(error: unknown): string;
export function failureStatus(error: unknown): number;
export function holdCallback<Args extends unknown[], Result>(
  work: (...args: Args) => Result,
  onFailure: (error: unknown) => void,
): (...args: Args) => Result | undefined;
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
export function holdUpgradeAnswer(
  socket: Duplex,
  onAnswer: (answer: IncomingMessage, remote: Socket, head: Buffer) => void,
  log: FailureLog,
): (answer: IncomingMessage, remote: Socket, head: Buffer) => void;
export function refuseUpgrade(socket: Duplex, status: number, text: string): void;
export function joinSockets(socket: Duplex, remote: Duplex): void;
export function holdConnections(
  open: (connection: Socket) => (chunk: string) => void,
  log: FailureLog,
): (connection: Socket) => void;
export function holdDatagrams<Remote>(
  handle: (message: Buffer, remote: Remote) => void,
  log: FailureLog,
): (message: Buffer, remote: Remote) => void;
