// The model a run actually ran on (P1-06), from the session.started event a
// driver emits. Only the engine's own answer, or an explicit switch it
// accepted, counts; a copy of the request is stored as unknown with no model
// (rnd/spikes/SP-3-actual-model.md, model-routing invariant 6).
import type { SessionModelSource } from "../../shared/runtime-events.ts";
import type { ActualSource } from "./runs.ts";

export interface ActualModel {
  actualModel: string | null;
  actualSource: ActualSource;
}

export interface SessionStartedModel {
  model?: string | null;
  /** Absent from a driver that does not say: treated as a copy. */
  modelSource?: SessionModelSource;
}

const unknown = (): ActualModel => ({ actualModel: null, actualSource: "unknown" });

export function actualModelOf(event: SessionStartedModel): ActualModel {
  if (typeof event.model !== "string" || !event.model) return unknown();
  switch (event.modelSource) {
    case "engine":
      return { actualModel: event.model, actualSource: "engine_reported" };
    case "switch_ack":
      return { actualModel: event.model, actualSource: "switch_acknowledged" };
    default:
      return unknown();
  }
}
