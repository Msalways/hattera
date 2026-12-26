// Contracts for the routing spine's routes (v2): /api/routing/*. The types are
// shared/routing.ts's; each schema here is typed against its interface, so the
// two cannot drift apart without the compiler saying so.
import { z } from "zod";
import { APPROVAL_MODES } from "../approval-mode.ts";
import { LEFT_OUT_REASONS, NO_GATE_REASONS, OWN_CHECK_REASONS, type CheckState } from "../check-state.ts";
import { PROJECT_COMMAND_KINDS } from "../projects.ts";
import {
  AUTH_CHECK_OUTCOMES,
  FACT_SOURCES,
  NOT_CHECKED_OUTCOMES,
  UNKNOWN_MODEL_REASONS,
  type ModelIdentity,
  ONE_SHOT_SUPPORT,
  ENFORCEMENT_RESULTS,
  REPORT_DURABILITY_GAPS,
  ROOM_THREAD_KINDS,
  RUN_STATUSES,
  RUN_WAIT_KINDS,
  WRITER_CLASSES,
  ACCOUNT_BILLING,
  ASSURANCE_REVIEWS,
  LEVELS,
  ASSURANCE_DIVERSITY,
  type AssurancePolicy,
  OUTPUT_SCHEMAS,
  POOL_RULE_AUTH,
  POOL_RULE_PRICE_BASES,
  POOL_RULE_PRICE_SOURCES,
  PRICE_LIST_REFRESH_OFF,
  PRICE_LIST_SOURCES,
  type PriceListStatus,
  type QuotaPolicyPatch,
  type QuotaPolicyView,
  type PoolAdmissionRule,
  type PoolRuleAuth,
  type PoolRulePriceBasis,
  type PoolRulePriceSource,
  CATALOG_LIST_SOURCES,
  type CatalogState,
  type EngineCapabilitiesResponse,
  type EngineCapability,
  type EngineEnforcementView,
  type EnforcementOverrideRequest,
  type EnforcementResponse,
  type LeadSelection,
  type Level,
  type LeadSelectionView,
  type AuthCheckRequest,
  type AuthCheckResponse,
  type ModelAuth,
  type ModelAuthCheck,
  type ModelAuthEvidence,
  type PoolAccount,
  type PoolDraft,
  type PoolEntry,
  type PoolGroups,
  type PoolKey,
  type PoolDraftResponse,
  type PoolPatch,
  type PoolResponse,
  type ReportBytes,
  type ReportChecks,
  type ReportDurability,
  type ReportDurations,
  type ReportOutcome,
  type ReportPrefixReuse,
  type ReportSelection,
  type ReportSuccess,
  type RolePolicy,
  type RolesPatch,
  type RoleVersionsResponse,
  type RolesResponse,
  type RoomDiscussionState,
  type RoomOverridesResponse,
  type RoomThreadKind,
  type RoomThreadsResponse,
  type RoomThreadView,
  type ReportAssurance,
  type ReportChainEnds,
  type ReportFindings, ReportModelRecord,
  type ReportSpend,
  type RoutingReportResponse,
  type RunLevelRequest,
  type RunsResponse,
  type RunStatusView,
  type RunWaitKindView,
  type ReviewSamplingResponse,
  type RunView,
  type ShareFigures,
  type SpineHealthResponse,
  type SpineOperation,
  type SpineStart,
  type TaskCard,
} from "../routing.ts";
import { EFFORT_LEVELS } from "../wire.ts";
import { route } from "./contract.ts";

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const runStatus: z.ZodType<RunStatusView> = z.enum(RUN_STATUSES as [RunStatusView, ...RunStatusView[]]);
const threadKind: z.ZodType<RoomThreadKind> = z.enum(ROOM_THREAD_KINDS);
const requestedModel = z.object({ instanceId: z.string(), model: z.string(), variant: z.string().optional(), effort: z.string().optional() });

// ── engines ──
const catalogState: z.ZodType<CatalogState> = z.object({
  source: z.enum(CATALOG_LIST_SOURCES).optional(),
  state: z.enum(["ok", "empty", "probe_failed"]),
  reason: nullable(z.string()),
  observedAt: nullable(z.number()),
  models: z.number(),
});
const engineCapability: z.ZodType<EngineCapability> = z.object({
  instanceId: z.string(),
  driverKind: z.string(),
  vendors: nullable(z.array(z.string())),
  needsLogin: nullable(z.enum(["none", "account", "key"])),
  state: z.enum(["ready", "signed-out", "refused", "disabled", "unavailable"]),
  reason: nullable(z.string()),
  sessionModelSwitch: nullable(z.enum(["in-session", "unsupported"])),
  effortLevels: nullable(z.array(z.enum(EFFORT_LEVELS))),
  variants: nullable(z.boolean()),
  toolScopeSupport: nullable(z.enum(["native-and-mcp", "mcp"])),
  approvalModes: nullable(z.array(z.enum(APPROVAL_MODES))),
  perCallEnforcement: nullable(z.boolean()),
  images: nullable(z.boolean()),
  contextWindow: nullable(z.number()),
  agentsMcp: nullable(z.boolean()),
  oneShot: nullable(z.enum(ONE_SHOT_SUPPORT)),
  place: z.literal("host"),
  provenance: z.record(z.string(), z.object({ source: z.literal("protocol-schema"), liveCheck: z.literal("pending"), ref: z.string() })),
  catalog: catalogState.nullable().optional(),
});
const engines: z.ZodType<EngineCapabilitiesResponse> = z.object({ engines: z.array(engineCapability) });
const engineEnforcement: z.ZodType<EngineEnforcementView> = z.object({
  instanceId: z.string(),
  driverKind: z.string(),
  displayName: z.string(),
  engineVersion: nullable(z.string()),
  ready: z.boolean(),
  checking: z.boolean(),
  probe: nullable(z.object({ result: z.enum(ENFORCEMENT_RESULTS), detail: z.string(), checkedAt: z.number() })),
  owner: nullable(z.object({ enforces: z.boolean(), at: z.number() })),
  perCallEnforcement: nullable(z.boolean()),
  source: nullable(z.enum(["probed", "owner"])),
  recheck: nullable(z.object({ version: z.string(), enforces: z.boolean(), at: z.number() })).optional(),
});
const enforcement: z.ZodType<EnforcementResponse> = z.object({ automatic: z.boolean(), engines: z.array(engineEnforcement) });
const oneEnforcement = z.object({ engine: engineEnforcement });

// ── price list ──
const priceList: z.ZodType<PriceListStatus> = z.object({
  source: z.enum(PRICE_LIST_SOURCES),
  updatedAt: nullable(z.number()),
  off: nullable(z.enum(PRICE_LIST_REFRESH_OFF)),
  refreshing: z.boolean(),
  lastSuccessAt: nullable(z.number()),
  lastFailure: nullable(z.object({ at: z.number(), reason: z.string() })),
  nextAt: nullable(z.number()),
});

// ── quota thresholds ──
const quotaPolicy: z.ZodType<QuotaPolicyView> = z.object({
  avoidAbovePercent: z.number(),
  waitWithinMinutes: z.number(),
  leadReservePercent: z.number(),
  version: z.number(),
  updatedAt: nullable(z.number()),
  updatedBy: nullable(z.string()),
});

// ── pool ──
const factSource = z.enum([...FACT_SOURCES, "unknown"]);
const modelAuth: z.ZodType<ModelAuth> = z.union([
  z.object({ value: z.enum(["none", "present", "missing"]), source: factSource }),
  z.object({ value: z.literal("unknown"), source: z.literal("unknown") }),
]);
const modelAuthCheck: z.ZodType<ModelAuthCheck> = z.object({
  outcome: z.enum(AUTH_CHECK_OUTCOMES), detail: z.string(), checkedAt: z.number(), automatic: z.boolean(),
});
const modelAuthEvidence: z.ZodType<ModelAuthEvidence> = z.object({
  refusedAt: nullable(z.number()), lastCheck: nullable(modelAuthCheck), checking: z.boolean(),
});
const modelIdentity: z.ZodType<ModelIdentity> = z.union([
  z.object({
    known: z.literal(true), maker: z.string(), id: z.string(), name: nullable(z.string()), base: nullable(z.string()), released: nullable(z.string()),
    source: z.enum(["engine-reported", "engine-listing", "maker-catalog"]),
  }),
  z.object({ known: z.literal(false), why: z.enum(UNKNOWN_MODEL_REASONS) }),
]);
const poolKey: z.ZodType<PoolKey> = z.object({ instanceId: z.string(), model: z.string(), variant: z.string() });
const poolEntry: z.ZodType<PoolEntry> = z.object({
  identity: modelIdentity.optional(),
  resolvesTo: z.string().optional(),
  instanceId: z.string(),
  model: z.string(),
  variant: z.string(),
  vendor: nullable(z.string()),
  vendorSource: z.enum(["engine", "owner"]),
  tier: nullable(z.string()),
  tierSource: z.enum(["suggested", "owner"]),
  tierBasis: z.enum(["free", "price", "no_price", "owner"]),
  check: z.boolean(),
  status: z.enum(["in_pool", "offered", "removed_by_owner"]),
  place: z.literal("host"),
  addedAt: z.number(),
  addedReason: z.enum(["seed", "catalog_new", "migration"]),
  updatedAt: z.number(),
  available: z.boolean(),
  unavailableReason: nullable(z.string()),
  auth: nullable(modelAuth),
  authEvidence: modelAuthEvidence.optional(),
  admittedByRule: nullable(z.string()),
  priceChange: nullable(z.object({ from: z.literal("free"), to: z.enum(["metered", "subscription", "unknown", "gone"]), at: z.number() })),
  modelChange: nullable(z.object({ from: z.string(), to: z.string(), at: z.number() })),
  usable: z.boolean(),
  whyNot: nullable(z.enum(["removed", "needs-yes", "unavailable"])),
  isNew: z.boolean(),
  suggestedGroup: nullable(z.enum(LEVELS)),
  placedBy: nullable(z.enum(["owner", "hattera"])),
  olderThan: nullable(poolKey),
  shownAs: z.object({ name: z.string(), exactId: nullable(z.string()), from: nullable(z.enum(["run", "listing", "identity"])), disagrees: z.boolean() }),
  alsoAs: z.array(z.string()),
});
/** One value for every level. */
const perLevel = <T extends z.ZodType>(value: T) => z.object(Object.fromEntries(LEVELS.map((level) => [level, value])) as Record<Level, T>);
const poolGroups: z.ZodType<PoolGroups> = perLevel(z.array(poolKey));
const poolDraft: z.ZodType<PoolDraft> = z.object({
  groups: poolGroups, notPlaced: z.array(z.object({ key: poolKey, why: z.string() })),
});
const poolAccount: z.ZodType<PoolAccount> = z.object({ instanceId: z.string(), billing: z.enum(ACCOUNT_BILLING), yesAt: nullable(z.number()), needsYes: z.boolean() });
const poolAdmissionRule: z.ZodType<PoolAdmissionRule> = z.object({
  id: z.string(),
  instanceId: z.string(),
  priceBasis: nullable(z.enum(POOL_RULE_PRICE_BASES as [PoolRulePriceBasis, ...PoolRulePriceBasis[]])),
  priceSource: nullable(z.enum(POOL_RULE_PRICE_SOURCES as [PoolRulePriceSource, ...PoolRulePriceSource[]])),
  auth: nullable(z.enum(POOL_RULE_AUTH as [PoolRuleAuth, ...PoolRuleAuth[]])),
  tier: z.string(),
  createdAt: z.number(),
});
const poolDraftNow: z.ZodType<PoolDraftResponse> = z.object({ version: z.number(), draft: poolDraft });
const pool: z.ZodType<PoolResponse> = z.object({ version: z.number(), tiers: z.array(z.string()), entries: z.array(poolEntry),
  groups: poolGroups, levelText: perLevel(z.string()), groupsBy: z.enum(["owner", "hattera"]), accounts: z.array(poolAccount), draft: nullable(poolDraft), keepUpToDate: z.boolean(),
  waiting: z.array(z.object({ key: poolKey, suggestedGroup: nullable(z.enum(LEVELS)), replaces: nullable(poolKey) })),
  levelChanges: z.array(z.object({ id: z.string(), at: z.number(), key: poolKey, from: nullable(z.enum(LEVELS)), to: z.enum(LEVELS), undone: z.boolean() })),

  premiumTargetShare: nullable(z.number()).optional(), leadListCap: z.number().optional(), rules: z.array(poolAdmissionRule).optional(), authAutoCheck: z.boolean().optional() });
const authCheck: z.ZodType<AuthCheckResponse> = z.object({ check: modelAuthCheck, pool });

// ── roles and the lead ──
const leadSelection: z.ZodType<LeadSelection> = z.object({ instanceId: z.string(), model: z.string(), variant: z.string().optional(), effort: z.enum(EFFORT_LEVELS).optional() });
const leadSelectionView: z.ZodType<LeadSelectionView> = z.object({
  instanceId: z.string(),
  model: z.string(),
  variant: z.string().optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  poolStatus: z.enum(["in_pool", "offered", "removed_by_owner", "not_in_pool"]),
  available: z.boolean(),
});
const assuranceStep = z.object({ review: z.enum(ASSURANCE_REVIEWS), rounds: z.number(), diversity: z.enum(ASSURANCE_DIVERSITY) });
const assurancePolicy: z.ZodType<AssurancePolicy> = z.object({ low: assuranceStep, normal: assuranceStep, high: assuranceStep });
const rolePolicy: z.ZodType<RolePolicy> = z.object({
  roleId: z.string(),
  level: nullable(z.enum(LEVELS)).optional(),
  defaultTier: z.string(),
  version: z.number(),
  writerClass: z.enum(WRITER_CLASSES),
  mayDelegate: z.boolean(),
  outputSchema: z.enum(OUTPUT_SCHEMAS),
  assurance: assurancePolicy,
  allowedTiers: z.array(z.string()),
  highRiskTiers: z.array(z.string()),
  diversity: z.array(z.object({ differentFrom: z.string(), level: z.enum(["vendor", "account", "model"]), required: z.boolean() })),
  required: z.object({ images: z.boolean().optional(), minContext: z.number().optional(), toolScope: z.enum(["native-and-mcp", "mcp"]).optional(), oneShot: z.boolean().optional() }),
  bots: z.array(z.string()),
  botsSource: z.enum(["owner", "default", "none"]),
  source: z.enum(["seed", "owner"]),
  updatedAt: z.number(),
});
const roleVersions: z.ZodType<RoleVersionsResponse> = z.object({
  roleId: z.string(),
  versions: z.array(z.object({
    roleId: z.string(),
    version: z.number(),
    writerClass: z.enum(WRITER_CLASSES),
    mayDelegate: z.boolean(),
    outputSchema: z.enum(OUTPUT_SCHEMAS),
    assurance: assurancePolicy,
    createdAt: z.number(),
    createdBy: z.enum(["seed", "owner"]),
  })),
});
const roles: z.ZodType<RolesResponse> = z.object({
  tiers: z.array(z.string()),
  roles: z.array(rolePolicy),
  lead: z.object({ selection: leadSelectionView.nullable(), backups: z.array(leadSelectionView), updatedAt: nullable(z.number()) }),
});

// ── runs ──
const checkedCommands = z.array(z.object({
  kind: z.enum(PROJECT_COMMAND_KINDS),
  command: z.string(),
  outcome: z.enum(["passed", "failed", "could_not_run", "skipped"]),
  evidenceId: z.string().optional(),
  confined: z.literal(true).optional(),
}));
const notCovered = z.object({ count: z.number(), files: z.array(z.object({ path: z.string(), why: z.enum(LEFT_OUT_REASONS) })) });
const ownChecks = z.object({ count: z.number(), files: z.array(z.object({ path: z.string(), why: z.enum(OWN_CHECK_REASONS) })), unread: z.string().optional() });
const startChecks = z.object({ outcome: z.enum(["passed", "failed", "no_verdict"]), base: z.string(), tree: nullable(z.string()), commands: checkedCommands, reason: z.string().optional() });
const checkState: z.ZodType<CheckState> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("passed"), sha: z.string(), commands: checkedCommands, notCovered: notCovered.optional(), coverageUnknown: z.literal(true).optional(), onlyChecks: z.boolean().optional(), ownChecks: ownChecks.optional(), startChecks: startChecks.optional() }),
  z.object({ kind: z.literal("failed"), sha: z.string(), commands: checkedCommands, notCovered: notCovered.optional(), coverageUnknown: z.literal(true).optional(), ownChecks: ownChecks.optional() }),
  z.object({ kind: z.literal("own_checks_changed"), sha: z.string(), commands: checkedCommands, notCovered: notCovered.optional(), coverageUnknown: z.literal(true).optional(), ownChecks, startChecks: startChecks.optional(), reviewed: z.literal(true).optional() }),
  z.object({ kind: z.literal("start_checks_failed"), sha: z.string(), commands: checkedCommands, notCovered: notCovered.optional(), coverageUnknown: z.literal(true).optional(), ownChecks, startChecks, reviewed: z.literal(true).optional() }),
  z.object({ kind: z.literal("nothing_to_test"), sha: z.string(), commands: checkedCommands, ownChecks: ownChecks.optional() }),
  z.object({ kind: z.literal("not_covered"), sha: z.string(), commands: checkedCommands, notCovered, ownChecks: ownChecks.optional() }),
  z.object({ kind: z.literal("could_not_run"), sha: nullable(z.string()), reason: z.string(), commands: checkedCommands, notCovered: notCovered.optional(), coverageUnknown: z.literal(true).optional(), ownChecks: ownChecks.optional() }),
  z.object({ kind: z.literal("unfinished") }),
  z.object({ kind: z.literal("no_result") }),
  z.object({ kind: z.literal("no_test_command"), why: z.enum(NO_GATE_REASONS).optional() }),
  z.object({ kind: z.literal("no_work_copy") }),
  z.object({ kind: z.literal("not_a_project") }),
]);
const runView: z.ZodType<RunView> = z.object({
  id: z.string(),
  rootRunId: z.string(),
  parentRunId: nullable(z.string()),
  previousRunId: nullable(z.string()),
  kind: z.enum(["delegation", "room_turn", "lead_turn", "migration", "onboard", "knowledge", "integration"]),
  botId: nullable(z.string()),
  roleId: nullable(z.string()),
  requested: requestedModel,
  actualModel: nullable(z.string()),
  actualSource: z.enum(["engine_reported", "switch_acknowledged", "unknown"]),
  selectionSource: z.enum(["lead", "router_top", "owner_override", "bot_default", "recovery"]),
  chosenBy: z.enum(["router-top", "lead-override"]).nullable(),
  routeReason: nullable(z.string()),
  status: runStatus,
  waitKind: z.enum(RUN_WAIT_KINDS as [RunWaitKindView, ...RunWaitKindView[]]).nullable(),
  failureClass: nullable(z.string()),
  resultReady: z.boolean(),
  checkState: checkState.optional(),
  delivered: z.boolean(),
  markedWrong: z.object({ reason: z.string(), at: z.number() }).nullable(),
  tokens: z.object({ input: z.number(), output: z.number() }).nullable(),
  work: nullable(z.object({ level: z.enum(LEVELS), said: nullable(z.enum(LEVELS)), reason: nullable(z.string()), why: nullable(z.string()), ownerLevel: nullable(z.enum(LEVELS)), change: nullable(z.enum(["now", "next-time"])) })),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const oneRun = z.object({ run: runView });
const runs: z.ZodType<RunsResponse> = z.object({ runs: z.array(runView) });
const markedWrong = z.object({ runId: z.string(), markedWrong: z.object({ reason: z.string(), at: z.number() }).nullable() });
const reviewSampling: z.ZodType<ReviewSamplingResponse> = z.object({ rate: z.number() });

// ── health ──
const SPINE_OPERATIONS = [
  "session-started", "usage-fields", "owns-thread", "selects-turn", "delegated-run", "run-money", "run-starting",
  "run-tokens", "run-settle", "handoff-ended", "turn-error", "room-plan", "room-run-start",
  "room-run-end", "running-sessions", "room-run-selection", "room-usage-selection", "lead-turn",
  "session-model", "session-models-read", "session-model-set", "session-model-release", "model-change",
  "run-tool-call", "process-register", "process-facts", "process-exit", "reconcile-queued", "cancel-run",
  "cancel-request", "after-wake", "run-lease", "run-handover", "folder-workspace", "chain-step", "knowledge-intake", "workspace-places",
] as const satisfies readonly SpineOperation[];
// Every operation the server can report, or a health answer naming a
// missing one fails to parse in the app.
const everyOperation: [Exclude<SpineOperation, (typeof SPINE_OPERATIONS)[number]>] extends [never] ? true : false = true;
void everyOperation;
const spineOperation: z.ZodType<SpineOperation> = z.enum(SPINE_OPERATIONS);
const spineStart: z.ZodType<SpineStart> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("off") }),
  z.object({ state: z.literal("started"), at: z.number() }),
  z.object({
    state: z.literal("failed"),
    at: z.number(),
    reason: z.string(),
    code: z.enum(["schema_too_new", "checksum_mismatch", "unknown_migration", "migration_failed", "invalid_migrations"]).nullable(),
    file: z.string(),
    backupsDir: z.string(),
    backupFile: nullable(z.string()),
  }),
]);
const health: z.ZodType<SpineHealthResponse> = z.object({
  status: z.enum(["ok", "failing", "recovered", "not_started"]),
  start: spineStart,
  failures: z.number(),
  firstFailureAt: nullable(z.number()),
  lastFailureAt: nullable(z.number()),
  lastOperation: spineOperation.nullable(),
  lastKind: z.enum(["must", "may"]).nullable(),
  lastMessage: nullable(z.string()),
  failingOperations: z.array(spineOperation),
  recoveredAt: nullable(z.number()),
});

// ── report ──
const shareFigures = {
  turns: z.number(), input: z.number(), output: z.number(), cachedInput: z.number(), tokens: z.number(), turnShare: z.number(), tokenShare: z.number(),
} satisfies Record<keyof ShareFigures, z.ZodType>;
const reportSelection: z.ZodType<ReportSelection> = z.object({ instanceId: z.string(), model: z.string(), variant: z.string(), tier: nullable(z.string()) });
const reportOutcomeFields = { status: runStatus, failureClass: nullable(z.string()), resultStatus: nullable(z.string()) };
const reportOutcome: z.ZodType<ReportOutcome> = z.object(reportOutcomeFields);
const successFields = { briefs: z.number(), finished: z.number(), firstTryDone: z.number(), noVerdict: z.number(), rate: nullable(z.number()) } satisfies Record<keyof ReportSuccess, z.ZodType>;
const bytes: z.ZodType<ReportBytes> = z.object({ median: z.number(), p90: z.number() });
const reuse: z.ZodType<ReportPrefixReuse> = z.object({ pairs: z.number(), sameStable: z.number(), share: nullable(z.number()), notMeasured: z.number() });
const promptCounts = { turns: z.number(), measured: z.number(), notMeasured: z.number() };
const durations: z.ZodType<ReportDurations> = z.object({ median: z.number(), p90: z.number(), max: z.number() });
const checkFields = { runs: z.number(), passed: z.number(), noVerdict: z.number(), rate: nullable(z.number()) } satisfies Record<keyof ReportChecks, z.ZodType>;
const durability: z.ZodType<ReportDurability> = z.object({
  missingTables: z.array(z.string()),
  interrupted: z.object({
    runs: z.number(), byReason: z.array(z.object({ reason: z.string(), runs: z.number() })), rerunOnce: z.number(), reportedToLead: z.number(), reportDelivered: z.number(),
  }),
  orphanProcesses: z.object({ reaped: z.number(), gone: z.number() }),
  timers: z.object({
    lateAfterMs: z.number(), fired: z.number(), late: z.number(), lateBy: durations.nullable(),
    byKind: z.array(z.object({ kind: z.string(), fired: z.number(), late: z.number(), maxLateMs: nullable(z.number()) })),
  }),
  outbox: z.object({ rows: z.number(), delivered: z.number(), firstTry: z.number(), retried: z.number(), failedTries: z.number(), undelivered: z.number() }),
  leaseWaits: z.object({ waits: z.number(), granted: z.number(), left: z.number(), waiting: z.number(), waited: durations.nullable() }),
  workspaces: z.object({
    created: z.number(), merged: z.number(), keptDirty: z.number(), keptOther: z.number(), removed: z.number(), failed: z.number(), open: z.number(),
  }),
  checks: z.object({ ...checkFields, byRole: z.array(z.object({ ...checkFields, roleId: nullable(z.string()) })) }),
  cascades: z.object({ stops: z.number(), runsStopped: z.number(), throughParent: z.number() }),
  gaps: z.array(z.enum(REPORT_DURABILITY_GAPS)),
});
const reportRisk = z.enum(["low", "normal", "high"]);
const reportStep = z.enum(["executor", "review", "rework", "lead-asked review"]);
const spendFields = {
  turns: z.number(), input: z.number(), output: z.number(), cachedInput: z.number(), costUsd: z.number(), unpricedTurns: z.number(),
} satisfies Record<keyof ReportSpend, z.ZodType>;
const findingFields = {
  reviews: z.number(), findings: z.number(), blocking: z.number(), minor: z.number(), breaksBrief: z.number(), breaksFixedByAnswer: z.number(),
  fates: z.object({ open: z.number(), fixed: z.number(), disputed: z.number(), acceptedOpen: z.number() }), perReview: nullable(z.number()),
} satisfies Record<keyof ReportFindings, z.ZodType>;
const chainEnds: z.ZodType<ReportChainEnds> = z.object({
  chains: z.number(), pending: z.number(), passed: z.number(), blocked: z.number(), unreviewed: z.number(), acceptedByLead: z.number(), acceptedByOwner: z.number(),
});
const assurance: z.ZodType<ReportAssurance> = z.object({
  spend: z.object({
    byStep: z.array(z.object({ ...spendFields, step: reportStep })),
    byStepAndRisk: z.array(z.object({ ...spendFields, step: reportStep, risk: reportRisk })),
  }),
  reviews: z.array(z.object({ ...findingFields, risk: reportRisk, ends: chainEnds })),
  riskShares: z.array(z.object({
    project: nullable(z.string()),
    runs: z.number(),
    levels: z.array(z.object({
      risk: reportRisk, runs: z.number(), share: nullable(z.number()),
      sources: z.object({ lead: z.number(), area: z.number(), checks: z.number(), owner: z.number(), default: z.number() }), withReason: z.number(), escaped: z.number(),
    })),
    lowReasons: z.object({ shown: z.array(z.object({ runId: z.string(), reason: z.string(), createdAt: z.number() })), more: z.number() }),
  })),
  escapes: z.array(z.object({ risk: reportRisk, delivered: z.number(), escaped: z.number(), byFix: z.number(), byOwner: z.number(), rate: nullable(z.number()) })),
  sampling: z.object({
    rate: z.number(), decided: z.number(), sampled: z.number(),
    byRate: z.array(z.object({ rate: z.number(), decided: z.number(), sampled: z.number() })),
    ends: chainEnds, skipped: z.number(), findings: z.object(findingFields), spend: z.object(spendFields),
  }),
});
const modelRecord: z.ZodType<ReportModelRecord> = z.object({
  rows: z.array(z.object({
    instanceId: z.string(), reportedModel: nullable(z.string()), requestedModel: nullable(z.string()), variant: z.string(), roleId: nullable(z.string()),
    place: z.object({ project: z.string(), component: z.string() }).nullable(),
    passed: z.number(), failed: z.number(), blocked: z.number(), notChecked: z.number(), notCheckedWhy: z.partialRecord(z.enum(NOT_CHECKED_OUTCOMES), z.number()), workerFailed: z.number(), passedByReviewOnly: z.number(),
    firstAt: z.number(), lastAt: z.number(),
  })),
  underReview: z.number(), notCounted: z.number(), testsKeptSince: nullable(z.number()), ownChecksSeenSince: nullable(z.number()),
});
const report: z.ZodType<RoutingReportResponse> = z.object({
  window: z.object({ since: nullable(z.number()), until: z.number(), sinceSource: z.enum(["given", "first_boot", "none"]) }),
  tiers: z.array(z.string()),
  premiumTier: nullable(z.string()),
  leadBots: z.array(z.string()),
  leadPrefix: z.object({ leadTurns: z.number(), turnsWithPromptBytes: z.number(), meanStableBytes: nullable(z.number()), meanStableTokens: nullable(z.number()) }),
  delegations: z.object({ runs: z.number(), briefs: z.number() }),
  limits: z.array(z.object({ week: z.string(), quotaLimitErrors: z.number(), quotaFailedRuns: z.number() })),
  runsByRoleTier: z.array(z.object({
    roleId: nullable(z.string()), tier: nullable(z.string()), runs: z.number(), succeeded: z.number(), noVerdict: z.number(), failed: z.number(), other: z.number(),
  })),
  premiumRuns: z.array(z.object({
    ...reportOutcomeFields,
    runId: z.string(),
    roleId: nullable(z.string()),
    botId: nullable(z.string()),
    selection: reportSelection,
    selectionSource: z.enum(["lead", "router_top", "owner_override", "bot_default", "recovery"]),
    reason: nullable(z.string()),
    createdAt: z.number(),
  })),
  premiumShare: z.object({ target: nullable(z.number()), premiumRuns: z.number(), runs: z.number(), share: nullable(z.number()), recalibration: z.literal("not-built") }),
  overrides: z.object({
    decisions: z.number(),
    overridden: z.array(z.object({
      decisionId: z.string(),
      roleId: z.string(),
      decidedAt: z.number(),
      chosen: reportSelection,
      top: reportSelection.nullable(),
      reason: z.string(),
      runId: nullable(z.string()),
      outcome: reportOutcome.nullable(),
    })),
  }),
  vendorShare: z.array(z.object({
    roleId: nullable(z.string()),
    total: z.object({ turns: z.number(), tokens: z.number() }),
    vendors: z.array(z.object({ ...shareFigures, vendor: nullable(z.string()) })),
  })),
  workerSuccess: z.object({ ...successFields, byRole: z.array(z.object({ ...successFields, roleId: nullable(z.string()) })) }),
  roomTurns: z.object({
    ...promptCounts,
    byKind: z.array(z.object({ ...promptCounts, kind: threadKind, totalBytes: bytes.nullable(), turnBytes: bytes.nullable(), reuse })),
    reuse,
  }),
  durability,
  assurance,
  modelRecord,
});

// ── rooms: per-thread model overrides and task threads ──
const overrides: z.ZodType<RoomOverridesResponse> = z.object({
  threadId: z.string(),
  overrides: z.array(z.object({
    botId: z.string(),
    selection: leadSelection,
    poolStatus: z.enum(["in_pool", "offered", "removed_by_owner", "not_in_pool"]),
    available: z.boolean(),
    setAt: z.number(),
  })),
});
const taskCard: z.ZodType<TaskCard> = z.object({ brief: z.string(), doneCheck: z.string(), openQuestions: z.array(z.string()) });
const roomThread: z.ZodType<RoomThreadView> = z.object({
  threadId: z.string(),
  title: z.string(),
  kind: threadKind,
  status: z.enum(["open", "closed"]),
  card: taskCard.nullable(),
  cardVersion: z.number(),
  sliceId: nullable(z.string()),
  createdBy: nullable(z.string()),
  createdAt: nullable(z.number()),
  closedAt: nullable(z.number()),
  closedBy: nullable(z.string()),
  closeNote: nullable(z.string()),
  recorded: z.boolean(),
});
const roomThreads: z.ZodType<RoomThreadsResponse> = z.object({ groupId: z.string(), threads: z.array(roomThread) });
const oneThread = z.object({ thread: roomThread });
const discussion: z.ZodType<RoomDiscussionState> = z.object({
  discussionId: z.string(), status: z.enum(["open", "waiting_owner"]), roundsUsed: z.number(), budget: z.number(),
});

/** Query of GET /api/routing/runs: filters and a page size (1 to the server's maximum). */
export type RunsQuery = { status?: RunStatusView; bot?: string; role?: string; root?: string; limit?: number };
/** Query of GET /api/routing/report: epoch milliseconds or ISO dates. */
export type ReportQuery = { since?: string; until?: string };
/** Body of POST /api/routing/rooms/:groupId/threads. */
export type CreateRoomThreadRequest = { kind: RoomThreadKind; title: string; card?: TaskCard };

export const routingRoutes = {
  engines: route()("GET", "/api/routing/engines", engines),
  health: route()("GET", "/api/routing/health", health),
  enforcement: route()("GET", "/api/routing/enforcement", enforcement),
  checkEnforcement: route()("POST", "/api/routing/enforcement/:instanceId/check", oneEnforcement),
  setEnforcementOverride: route<EnforcementOverrideRequest>()("PUT", "/api/routing/enforcement/:instanceId/override", oneEnforcement),
  priceList: route()("GET", "/api/routing/price-list", priceList),
  refreshPriceList: route()("POST", "/api/routing/price-list/refresh", priceList),
  quotaPolicy: route()("GET", "/api/routing/quota-policy", quotaPolicy),
  patchQuotaPolicy: route<QuotaPolicyPatch>()("PATCH", "/api/routing/quota-policy", quotaPolicy),
  pool: route()("GET", "/api/routing/pool", pool),
  patchPool: route<PoolPatch>()("PATCH", "/api/routing/pool", pool),
  poolDraft: route()("GET", "/api/routing/pool/draft", poolDraftNow),
  checkPoolAuth: route<AuthCheckRequest>()("POST", "/api/routing/pool/auth-check", authCheck),
  roles: route()("GET", "/api/routing/roles", roles),
  patchRoles: route<RolesPatch>()("PATCH", "/api/routing/roles", roles),
  bindRoleBot: route<{ botId: string }>()("POST", "/api/routing/roles/:roleId/bots", z.object({ roleId: z.string(), botId: z.string(), added: z.boolean() })),
  roleVersions: route()("GET", "/api/routing/roles/:roleId/versions", roleVersions),
  runs: route<undefined, RunsQuery>()("GET", "/api/routing/runs", runs),
  setRunLevel: route<RunLevelRequest>()("POST", "/api/routing/runs/:runId/level", oneRun),
  acceptReview: route<{ reason: string }>()("POST", "/api/routing/runs/:runId/accept-review", z.object({ runId: z.string(), chainId: z.string(), accepted: z.literal(true) })),
  markWrong: route<{ reason: string }>()("POST", "/api/routing/runs/:runId/mark-wrong", markedWrong),
  unmarkWrong: route()("DELETE", "/api/routing/runs/:runId/mark-wrong", markedWrong),
  reviewSampling: route()("GET", "/api/routing/review-sampling", reviewSampling),
  setReviewSampling: route<{ rate: number }>()("PUT", "/api/routing/review-sampling", reviewSampling),
  report: route<undefined, ReportQuery>()("GET", "/api/routing/report", report),
  roomOverrides: route()("GET", "/api/routing/rooms/:threadId/overrides", overrides),
  setRoomOverride: route<{ selection: LeadSelection }>()("PUT", "/api/routing/rooms/:threadId/overrides/:botId", overrides),
  clearRoomOverride: route()("DELETE", "/api/routing/rooms/:threadId/overrides/:botId", overrides),
  roomThreads: route()("GET", "/api/routing/rooms/:groupId/threads", roomThreads),
  createRoomThread: route<CreateRoomThreadRequest>()("POST", "/api/routing/rooms/:groupId/threads", oneThread),
  editRoomThreadCard: route<{ card: TaskCard }>()("PATCH", "/api/routing/rooms/:groupId/threads/:threadId", oneThread),
  closeRoomThread: route<{ note?: string }>()("POST", "/api/routing/rooms/:groupId/threads/:threadId/close", oneThread),
  reopenRoomThread: route()("POST", "/api/routing/rooms/:groupId/threads/:threadId/reopen", oneThread),
  grantDiscussionRounds: route()("POST", "/api/routing/rooms/:groupId/threads/:threadId/discussion/grant", z.object({ discussion: discussion.optional() })),
} as const;
