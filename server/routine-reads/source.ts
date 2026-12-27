// What Hattera reads from an app for a run ("also get"). One small interface,
// as for the starts (server/routine-events/source.ts), so that the common part
// (reader.ts) is the same for every way an app can be connected.
//
// A source offers only what changes nothing in the app, and calls it the way
// every other call to a connected app goes, with that way's own checks and log.
import type { OfferedRead } from "../../shared/routine-reads.ts";
import type { StartSetting } from "../../shared/routine-starts.ts";

export interface ReadCall {
  app: string;
  connection: string;
  read: string;
  args: Record<string, StartSetting>;
}

export interface ReadAnswer {
  /** The files, messages or other whole things it is made of, in the app's
   * own order. Never one long text that would be cut in the middle. */
  items: unknown[];
  /** How many there are in the app, when it says so and gave fewer. */
  of?: number;
  /** There are more, and it did not say how many. */
  more?: true;
}

export interface ReadSource {
  /** How connections of this source begin: `<id>:<its own name for it>`. */
  readonly id: string;
  /** Everything it can read, for the connections there are now. */
  reads(signal: AbortSignal): Promise<OfferedRead[]>;
  /** Throws a WatchProblem that says why when it cannot. */
  get(call: ReadCall, signal: AbortSignal): Promise<ReadAnswer>;
}
