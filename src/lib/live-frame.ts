// The live stream's boundary for application frames (UI-03). The transport
// (lib/live-events) parses only its envelope; here each frame becomes a
// ServerFrame by checking it against its kind's schema (shared/api/frames.ts),
// never by a cast. A frame that does not match is reported and dropped, so a
// server that drifts from the frame it promised fails loudly instead of
// feeding the store a shape it does not expect.
//
// Unlike request() (src/lib/api.ts), the check also runs in a production
// build: skipping it there would need an unchecked cast, and the schema is
// shallow (records are checked by the fields the store keys on, never
// cloned), so a streamed token delta costs one discriminant lookup and a
// handful of field tests.
import { SERVER_FRAME_KINDS, serverFrameSchema } from "../../shared/api/frames";
import type { ServerFrame } from "../../shared/wire";
import type { LiveFrame } from "./live-events";

/** A frame that does not match its kind's schema, or a kind the app does
 * not know. */
export class FrameContractError extends Error {
  readonly kind: string;
  readonly issues: string[];
  constructor(kind: string, issues: string[]) {
    super(`the live stream sent a "${kind}" frame that does not match its contract: ${issues.join("; ")}`);
    this.name = "FrameContractError";
    this.kind = kind;
    this.issues = issues;
  }
}

const reportToConsole = (error: FrameContractError) => console.error(error);

function isServerFrame(frame: LiveFrame, report: (error: FrameContractError) => void): frame is LiveFrame & ServerFrame {
  if (!SERVER_FRAME_KINDS.has(frame.kind)) {
    report(new FrameContractError(frame.kind, ["no frame of this kind is part of the app's stream"]));
    return false;
  }
  const checked = serverFrameSchema.safeParse(frame);
  if (checked.success) return true;
  report(new FrameContractError(frame.kind, checked.error.issues.map((issue) => `${issue.path.join(".") || "frame"}: ${issue.message}`)));
  return false;
}

/** The application frame a transport frame carries, or null when it does
 * not match its contract (reported to the console, or to `report`). The
 * frame itself is returned, not the schema's parsed copy: a schema that
 * leaves an optional field out must not strip it from what the store gets. */
export function readServerFrame(frame: LiveFrame, report: (error: FrameContractError) => void = reportToConsole): ServerFrame | null {
  return isServerFrame(frame, report) ? frame : null;
}
