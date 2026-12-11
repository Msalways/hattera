// What the app does when the live stream cannot replay what it missed
// (UI-05). Each resource (conversations, engines, config, routines,
// webhooks, the live call, keyed server reads) asks the server again on its
// own. A frame waits only for the resource it belongs to: the chat does not
// wait for a slow routines answer, and a routine frame is not folded into a
// list its snapshot is about to replace.
//
// A frame that arrives before its resource has answered once is held too:
// the first load is the first gap.

export interface GapResource {
  key: string;
  /** Ask the server again and fold the answer in. A rejection means nothing
   * was folded; a resource that handles its own failure (a retry later)
   * resolves instead. */
  refetch: () => Promise<void>;
  /** The stream's cursor may move on only once this one has answered:
   * refetchAfterGap() resolves with its outcome. */
  required?: boolean;
}

interface Lane<Frame> {
  resource: GapResource;
  /** Frames wait while this is true: before the first answer, and while a
   * refetch is out. */
  holding: boolean;
  held: Frame[];
  running: Promise<boolean> | null;
  again: boolean;
}

export function createGapRefetch<Frame>(options: {
  resources: readonly GapResource[];
  /** The resource a frame belongs to. */
  ownerOf: (frame: Frame) => string;
  apply: (frame: Frame) => void;
}) {
  const lanes = new Map<string, Lane<Frame>>(
    options.resources.map((resource) => [resource.key, { resource, holding: true, held: [], running: null, again: false }]),
  );
  const laneOf = (frame: Frame): Lane<Frame> => {
    const lane = lanes.get(options.ownerOf(frame));
    if (!lane) throw new Error(`gap-refetch: no resource "${options.ownerOf(frame)}"`);
    return lane;
  };
  const run = (lane: Lane<Frame>): Promise<boolean> => {
    if (lane.running) {
      // A gap while this answer is out: the answer may predate it.
      lane.again = true;
      return lane.running;
    }
    lane.holding = true;
    lane.running = (async () => {
      let loaded = false;
      do {
        lane.again = false;
        try {
          await lane.resource.refetch();
          loaded = true;
        } catch {
          loaded = false;
        }
      } while (lane.again);
      lane.running = null;
      // A required resource that failed keeps its frames until a later gap
      // loads it; any other one has dealt with its failure itself.
      if (loaded || !lane.resource.required) {
        lane.holding = false;
        for (const frame of lane.held.splice(0)) options.apply(frame);
      }
      return loaded;
    })();
    return lane.running;
  };
  return {
    receive(frame: Frame) {
      const lane = laneOf(frame);
      if (lane.holding) lane.held.push(frame);
      else options.apply(frame);
    },
    /** Every resource asks again. Resolves once the required ones have
     * answered and their held frames are applied, with whether they loaded. */
    refetchAfterGap(): Promise<boolean> {
      const required: Promise<boolean>[] = [];
      for (const lane of lanes.values()) {
        const loaded = run(lane);
        if (lane.resource.required) required.push(loaded);
      }
      return Promise.all(required).then((results) => results.every(Boolean));
    },
    /** Frames held from a stream that was replaced belong to no snapshot. */
    discardHeld() {
      for (const lane of lanes.values()) lane.held.length = 0;
    },
  };
}
