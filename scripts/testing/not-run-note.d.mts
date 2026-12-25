/** Tests of one file that were refused a start, or one whole check. */
export interface NotRunEntry {
  what: string;
  tests?: number;
  file?: string;
  /** The file could not be loaded, so its tests are not known. */
  unlisted?: boolean;
  /** Its setup caught the refusal; its tests ran without what was refused. */
  wentOn?: boolean;
  /** A step of `pnpm test` that is not a test file. */
  step?: string;
}
export function notRunNote(entries: NotRunEntry[]): string;
