/** The approval levels exposed by the app. Each one is a provider's own
 * permission mode, passed through: Hattera never decides a permission
 * itself (Full access aside, which answers residual prompts because that is
 * what the person granted). The order is the order the selector shows. */
export const APPROVAL_MODES = ["ask", "edits", "auto", "full", "custom"] as const;

export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** Only providers with an implemented permission mapping may expose a level.
 * `edits` (auto-accept edits) exists where the engine has such a mode:
 * Claude and Grok `acceptEdits`, Antigravity `auto_edit`, Qwen `auto-edit`,
 * Gemini `auto_edit`. Codex's Ask already runs `workspace-write`, so an edits
 * level would change nothing there. */
export function supportsApprovalMode(driverKind: string | undefined, mode: ApprovalMode): boolean {
  if (mode === "custom") return driverKind === "codex";
  if (mode === "edits") return ["claudeAgent", "grokAgent", "antigravityAgent", "qwenAgent", "geminiAgent"].includes(driverKind ?? "");
  if (mode !== "full") return true;
  // The chat-completions family has no provider-side reviewer, so Full is
  // implemented in the harness: createOpenAIChatRuntime answers its own tool
  // gate instead of opening a card. Without this a bot on one of these
  // engines could never stop asking — not by its own level, and not through
  // a Chief's delegated Full access either.
  return ["codex", "claudeAgent", "antigravityAgent", "cursorAgent", "grokAgent", "opencodeGo", "qwenAgent", "geminiAgent",
    "clineAgent", "openai-compat", "grok", "minimax", "mistral", "cerebras", "groq"].includes(driverKind ?? "");
}

/** A Full/Custom grant belongs to one provider's tool semantics. Other
 * modes carry across only when the destination actually implements them.
 * Adapted from tahodev's provider-switch guard in PR #1120. */
export function modelSwitchNeedsAsk(
  mode: ApprovalMode,
  fromDriver: string | undefined,
  toDriver: string | undefined,
): boolean {
  return !supportsApprovalMode(toDriver, mode) ||
    ((mode === "full" || mode === "custom") && fromDriver !== toDriver);
}

export function hasNativeAutoReview(driverKind: string | undefined): boolean {
  // Qwen Code's `--approval-mode auto` is an LLM classifier that approves
  // safe actions and blocks risky ones — a reviewer, not a rubber stamp.
  return ["codex", "claudeAgent", "cursorAgent", "grokAgent", "qwenAgent"].includes(driverKind ?? "");
}

/** Per-call permission enforcement (owner decision Q11, P2-23): below Full
 * access, the engine stops before each action its own boundary does not
 * already contain (a file edit, a command, an outside call) and puts it to a
 * gate: Hattera's card, the lead's review, or the engine's own reviewer.
 * Each entry rests on what the driver's code does; a driver not listed here
 * is unknown (null), which routing never reads as yes. A test in
 * server/drivers keeps every registered driver either listed or named as
 * unknown with its reason. */
const PER_CALL_ENFORCEMENT: Readonly<Record<string, boolean>> = {
  // --permission-prompt-tool routes every call the permission mode does not
  // allow to Hattera, on every mode but bypassPermissions (claude.ts).
  claudeAgent: true,
  // approvalPolicy on-request with Hattera as the reviewer of escalations,
  // inside the workspace-write sandbox, which holds writes to the folder and
  // has no network unless granted (codex.ts namedApprovalParams).
  codex: true,
  // --permission-mode default, acceptEdits or auto; bypass only under Full
  // (acp/grok.ts).
  grokAgent: true,
  // --approval-mode default asks; auto is Qwen's own reviewer (acp/qwen.ts).
  qwenAgent: true,
  // Without --yolo or auto_edit, Gemini CLI confirms each edit and command
  // (acp/gemini.ts geminiApprovalArgs).
  geminiAgent: true,
  // --force only under Full; --auto-review is Cursor's own reviewer
  // (acp/cursor.ts).
  cursorAgent: true,
  // Session mode `normal`: reads run, everything else asks (acp/droid.ts).
  droidAgent: true,
  // --auto-approve false: the ACP broker answers every request (acp/cline.ts).
  clineAgent: true,
  // Session mode `default`, checked as applied on every turn (antigravity.ts).
  antigravityAgent: true,
  // The chat-completions family: the harness runs the tools itself and its
  // gate asks before each one marked to ask (openai-chat.ts).
  "openai-compat": true, grok: true, minimax: true, mistral: true, cerebras: true, groq: true,
  // pi's native tools run unasked; Hattera's extension gates only host and
  // custom MCP tools (pi.ts reviewPermission note, pi-mcp-extension.ts
  // `gated`).
  piAgent: false,
};

/** Whether an engine enforces permissions per call; null when unknown. */
export function perCallEnforcement(driverKind: string | undefined): boolean | null {
  return driverKind !== undefined && Object.hasOwn(PER_CALL_ENFORCEMENT, driverKind) ? PER_CALL_ENFORCEMENT[driverKind]! : null;
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === "string" && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** Resolve the durable mode without turning the legacy Auto bit into Full
 * access. Records written before approvalMode existed keep their exact old
 * behavior: autoApprove=true is safe Auto; everything else asks. Unknown
 * persisted values also fail closed to that legacy behavior. */
export function approvalModeFor(bot: {
  approvalMode?: unknown;
  autoApprove?: unknown;
  /** Server-only two-phase grant marker. Until Electron confirms it, the
   * stored elevated selection is deliberately executable only as Ask. */
  approvalGrant?: unknown;
  threadId?: string;
}): ApprovalMode {
  const grant = bot.approvalGrant;
  const otherThread = grant && typeof grant === "object" && "threadOnly" in grant && grant.threadOnly === true &&
    "threadId" in grant && typeof grant.threadId === "string" && typeof bot.threadId === "string" && grant.threadId !== bot.threadId;
  if (grant && !otherThread) return "ask";
  if (isApprovalMode(bot.approvalMode)) return bot.approvalMode;
  return bot.autoApprove === true ? "auto" : "ask";
}

/** A private late-grant recovery may revoke an elevated mode even after a
 * turn began. It can only move to the fail-closed Ask mode; ordinary changes
 * remain blocked while the bot is working. */
export function isEmergencyApprovalDowngrade(
  current: ApprovalMode,
  next: ApprovalMode,
): boolean {
  return next === "ask" && (current === "full" || current === "custom");
}

/** Why a room member runs at a lower level than the room's (SV-08): its
 * engine has no such level. */
export type RoomApprovalStepDown = "no-edits" | "no-full" | "no-custom";

/** The level a member runs at in a room set to `roomMode` (SV-08), and why
 * when it is lower. A level the member's engine does not implement steps
 * down to the next one it has (Full to Approve for me, Auto-accept edits to
 * Ask). Custom is one engine's own settings, not a rung on that ladder, so
 * an engine without it asks. Never higher than the room's level. */
export function roomMemberApprovalMode(
  roomMode: ApprovalMode,
  supports: (mode: ApprovalMode) => boolean,
): { mode: ApprovalMode; stepDown: RoomApprovalStepDown | null } {
  if (supports(roomMode)) return { mode: roomMode, stepDown: null };
  if (roomMode === "custom") return { mode: "ask", stepDown: "no-custom" };
  const ladder: ApprovalMode[] = ["full", "auto", "edits", "ask"];
  const next = ladder.slice(ladder.indexOf(roomMode) + 1).find((mode) => mode === "ask" || supports(mode)) ?? "ask";
  return { mode: next, stepDown: roomMode === "full" ? "no-full" : "no-edits" };
}
