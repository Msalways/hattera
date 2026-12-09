// The live stream's boundary for application frames (UI-03). The transport
// (lib/live-events) parses only its envelope; here each frame becomes a
// ServerFrame by checking it against its kind's schema (shared/api/frames.ts),
// never by a cast. A frame that does not match is reported and dropped, so a
// server that drifts from the frame it promised fails loudly instead of
// feeding the store a shape it does not expect.
//
// Like request() (src/lib/api.ts), the schema check runs in development and
// tests only. A production build keeps the cheap kind check (a kind the app
// does not know has no handler anyway) and trusts the shape: a schema that
// is stricter than the server must never silently drop a real update in the
// released app. Development and every test still fail loudly on drift.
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

/** A constant in a production build, so the schema check is dropped there. */
const CHECK_FRAMES = import.meta.env.DEV;

function isServerFrame(frame: LiveFrame, report: (error: FrameContractError) => void, checkShape: boolean): frame is LiveFrame & ServerFrame {
  if (!SERVER_FRAME_KINDS.has(frame.kind)) {
    report(new FrameContractError(frame.kind, ["no frame of this kind is part of the app's stream"]));
    return false;
  }
  // Production: the kind is known and the server is trusted for its shape
  // (see the header). This is the one place the app takes a frame unchecked.
  if (!checkShape) return true;
  const checked = serverFrameSchema.safeParse(frame);
  if (checked.success) return true;
  report(new FrameContractError(frame.kind, checked.error.issues.map((issue) => `${issue.path.join(".") || "frame"}: ${issue.message}`)));
  return false;
}

/** The application frame a transport frame carries, or null when it does
 * not match its contract (reported to the console, or to `report`). The
 * frame itself is returned, not the schema's parsed copy: a schema that
 * leaves an optional field out must not strip it from what the store gets. */
export function readServerFrame(
  frame: LiveFrame,
  report: (error: FrameContractError) => void = reportToConsole,
  checkShape: boolean = CHECK_FRAMES,
): ServerFrame | null {
  return isServerFrame(frame, report, checkShape) ? frame : null;
}
