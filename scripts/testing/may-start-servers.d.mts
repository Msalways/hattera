import type { NotRunEntry } from "./not-run-note.mjs";

type Env = Record<string, string | undefined>;
export const ALLOW_SERVERS: string;
export const REFUSED_CODE: string;
export const NOT_RUN_LOG: string;
export const LAUNCHERS: Record<string, string>;
export function mayStartServers(env?: Env): boolean;
export function openNotice(env?: Env): string;
export function guardState(): {
  installed?: { open: boolean; testFile?: string };
  /** The tests running now. */
  running: Set<object>;
  /** With no test running: the suite whose hooks run, or the file loading. */
  scope?: object;
  refusals: Array<{ what: string; during: object[] }>;
};
export function recordNotRun(entries: NotRunEntry[], env?: Env): boolean;
export function assertMayStartServer(what: string): void;
export function skipUnlessAllowed(what: string, file: string): string | false;
