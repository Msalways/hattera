// A room member's turn that failed before its engine got it: what the room
// shows, how the member's step ends, and whether the round goes on.
import type { FailedTurnTool } from "../shared/failed-turn.ts";
import { failedTurnTool } from "../shared/failed-turn.ts";
import { PlaceUnavailableError } from "./surface.ts";
import { EngineNotReadyError, MoneyYesMissingError } from "./turn-engine-check.ts";

export type RoomSetupOutcome = "dispatch_failed" | "engine_not_ready" | "spend_capped";

export interface RoomSetupFailure {
  message: string;
  tool: FailedTurnTool;
  outcome: RoomSetupOutcome;
  /** The cause, for whoever asked for this member's step. */
  stopReason?: string;
  /** The next member still answers: the cause is this member's own settings. */
  roundGoesOn: boolean;
}

const codeOf = (error: unknown) => (typeof error === "object" && error !== null ? (error as { code?: string }).code : undefined);

export function roomSetupFailure(error: unknown): RoomSetupFailure {
  const message = error instanceof Error ? error.message : "Local VM setup failed";
  const engineNotReady = error instanceof EngineNotReadyError;
  const outcome = codeOf(error) === "spend_cap" ? "spend_capped" : engineNotReady ? "engine_not_ready" : "dispatch_failed";
  return {
    message,
    tool: failedTurnTool(message, error instanceof PlaceUnavailableError ? { place: error.row } : engineNotReady ? { setup: error.setup } : {}),
    outcome,
    ...(outcome === "dispatch_failed" ? {} : { stopReason: message }),
    roundGoesOn: codeOf(error) === "tool_scope" || engineNotReady || error instanceof MoneyYesMissingError,
  };
}

/** Outcomes a goal step tries once more: a blip may pass. The spend cap and
 * an engine that is not ready are left out: the same refusal would come back
 * and only repeat its line in the room. */
export function goalStepMayPass(outcome: string | undefined): boolean {
  return outcome === "provider_failed" || outcome === "dispatch_failed" || outcome === "stalled" || outcome === "timed_out";
}

/** Outcomes that block a goal rather than fail it: a person has to act. */
export function goalStepBlocked(outcome: string | undefined): boolean {
  return outcome === "spend_capped" || outcome === "engine_not_ready";
}
