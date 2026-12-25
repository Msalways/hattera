export const ALLOW_SERVERS: string;
export const REFUSED_CODE: string;
export function mayStartServers(env?: Record<string, string | undefined>): boolean;
export function guardState(): {
  installed?: { open: boolean; testFile?: string };
  /** The tests running now. */
  running: Set<object>;
  /** With no test running: the suite whose hooks run, or the file loading. */
  scope?: object;
  refusals: Array<{ what: string; during: object[] }>;
};
export function assertMayStartServer(what: string): void;
