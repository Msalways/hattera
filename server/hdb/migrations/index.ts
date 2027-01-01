// Every hattera.db migration, in order. Numbers are reserved per slice
// (rnd/phase-1-slices.md section 3), so the list may skip a number another
// branch has not merged yet; never edit one that has shipped.
import type { HdbMigration } from "../migrate.ts";
import { migration0001Meta } from "./0001_meta.ts";
import { migration0002Runs } from "./0002_runs.ts";
import { migration0003Pool } from "./0003_pool.ts";
import { migration0004ModelChanges } from "./0004_model_changes.ts";
import { migration0005Quota } from "./0005_quota.ts";
import { migration0006Roles } from "./0006_roles.ts";
import { migration0007RoomOverrides } from "./0007_room_overrides.ts";
import { migration0008RouteDecisions } from "./0008_route_decisions.ts";
import { migration0009RoomThreads } from "./0009_room_threads.ts";
import { migration0010RoomAsks } from "./0010_room_asks.ts";
import { migration0011RoomDiscussions } from "./0011_room_discussions.ts";
import { migration0012RoomThreadRuns } from "./0012_room_thread_runs.ts";
import { migration0013ThreadSelections } from "./0013_thread_selections.ts";
import { migration0015PoolVendorSource } from "./0015_pool_vendor_source.ts";
import { migration0029RoleWriterClass } from "./0029_role_writer_class.ts";
import { migration0030PoolAdmission } from "./0030_pool_admission.ts";
import { migration0031PremiumTarget } from "./0031_premium_target.ts";
import { migration0032LeadListCap } from "./0032_lead_list_cap.ts";
import { migration0033PoolAdmissionRules } from "./0033_pool_admission_rules.ts";
import { migration0034EngineEnforcement } from "./0034_engine_enforcement.ts";
import { migration0035ModelAuthChecks } from "./0035_model_auth_checks.ts";
import { migration0036PoolPriceChanges } from "./0036_pool_price_changes.ts";
import { migration0037EngineEnforcementHarness } from "./0037_engine_enforcement_harness.ts";
import { migration0040OwnProviders } from "./0040_own_providers.ts";
import { migration0041PoolModelChanges } from "./0041_pool_model_changes.ts";
import { migration0047KnowledgeCore } from "./0047_knowledge_core.ts";
import { migration0048LegacyImport } from "./0048_legacy_import.ts";
import { migration0049KnowledgeJobs } from "./0049_knowledge_jobs.ts";
import { migration0050KnowledgeRole } from "./0050_knowledge_role.ts";
import { migration0051Predicates } from "./0051_predicates.ts";
import { migration0052RetrievalReceipts } from "./0052_retrieval_receipts.ts";
import { migration0053ScopeRecipes } from "./0053_scope_recipes.ts";
import { migration0054SessionServed } from "./0054_session_served.ts";
import { migration0055Embeddings } from "./0055_embeddings.ts";
import { migration0056ComponentDownloads } from "./0056_component_downloads.ts";
import { migration0057PrivacyDelete } from "./0057_privacy_delete.ts";
import { migration0058RunVocabulary } from "./0058_run_vocabulary.ts";
import { migration0059RunSegments } from "./0059_run_segments.ts";
import { migration0060RunProcesses } from "./0060_run_processes.ts";
import { migration0061Timers } from "./0061_timers.ts";
import { migration0062Outbox } from "./0062_outbox.ts";
import { migration0063RunQueue } from "./0063_run_queue.ts";
import { migration0064Restores } from "./0064_restores.ts";
import { migration0066RoleDefinitions } from "./0066_role_definitions.ts";
import { migration0067Projects } from "./0067_projects.ts";
import { migration0068Workspaces } from "./0068_workspaces.ts";
import { migration0069WorkspaceAuthority } from "./0069_workspace_authority.ts";
import { migration0070Evidence } from "./0070_evidence.ts";
import { migration0071QuotaPolicyVersions } from "./0071_quota_policy_versions.ts";
import { migration0072RunProject } from "./0072_run_project.ts";
import { migration0075PredicateVocabularies } from "./0075_predicate_vocabularies.ts";
import { migration0076BotKnowledgeAccess } from "./0076_bot_knowledge_access.ts";
import { migration0077LeastPrivilegeRecipes } from "./0077_least_privilege_recipes.ts";
import { migration0078PeerDefaultsAndWorkPrefs } from "./0078_peer_defaults_and_work_prefs.ts";
import { migration0079MergeLeaseHolder } from "./0079_merge_lease_holder.ts";
import { migration0080CheckProposals } from "./0080_check_proposals.ts";
import { migration0081RunRisk } from "./0081_run_risk.ts";
import { migration0082ReviewChain } from "./0082_review_chain.ts";
import { migration0083ReviewGroups } from "./0083_review_groups.ts";
import { migration0084AssuranceReport } from "./0084_assurance_report.ts";
import { migration0085ReviewWaitingReason } from "./0085_review_waiting_reason.ts";
import { migration0086SampleWaitDeadline } from "./0086_sample_wait_deadline.ts";
import { migration0087EpisodeFlushScope } from "./0087_episode_flush_scope.ts";
import { migration0088FindingBreaks } from "./0088_finding_breaks.ts";
import { migration0089WorkspaceRoot } from "./0089_workspace_root.ts";
import { migration0090ProcessCwd } from "./0090_process_cwd.ts";
import { migration0092StandingRules } from "./0092_standing_rules.ts";
import { migration0093EvidenceRan } from "./0093_evidence_ran.ts";
import { migration0094CheckRounds } from "./0094_check_rounds.ts";
import { migration0095TestStateSince } from "./0095_test_state_since.ts";
import { migration0096CoveredProposals } from "./0096_covered_proposals.ts";
import { migration0097ConfinedRuns } from "./0097_confined_runs.ts";
import { migration0098ChecksFromTheStart } from "./0098_checks_from_the_start.ts";
import { migration0099IndependentReviews } from "./0099_independent_reviews.ts";
import { migration0100ModelIdentity } from "./0100_model_identity.ts";
import { migration0101TurnModelIdentity } from "./0101_turn_model_identity.ts";
import { migration0102MoneyYes } from "./0102_money_yes.ts";
import { migration0103Levels } from "./0103_levels.ts";
import { migration0104LevelUpkeep } from "./0104_level_upkeep.ts";
import { migration0105CommitMakers } from "./0105_commit_makers.ts";
import { migration0106ConnectionCalls } from "./0106_connection_calls.ts";
import { migration0107ProcessTree } from "./0107_process_tree.ts";
import { migration0108RoutineEvents } from "./0108_routine_events.ts";
import { migration0109NoteGiven } from "./0109_note_given.ts";
import { migration0110ReviewedByAnotherBot } from "./0110_reviewed_by_another_bot.ts";
import { migration0111FindingsForLead } from "./0111_findings_for_lead.ts";
import { migration0112Rechecks } from "./0112_rechecks.ts";
import { migration0113LearnedLevels } from "./0113_learned_levels.ts";
import { migration0114HelperBoards } from "./0114_helper_boards.ts";
import { migration0115LeadRead } from "./0115_lead_read.ts";

export const HDB_MIGRATIONS: readonly HdbMigration[] = [
  migration0001Meta,
  migration0002Runs,
  migration0003Pool,
  migration0004ModelChanges,
  migration0005Quota,
  migration0006Roles,
  migration0007RoomOverrides,
  migration0008RouteDecisions,
  migration0009RoomThreads,
  migration0010RoomAsks,
  migration0011RoomDiscussions,
  migration0012RoomThreadRuns,
  migration0013ThreadSelections,
  migration0015PoolVendorSource,
  migration0029RoleWriterClass,
  migration0030PoolAdmission,
  migration0031PremiumTarget,
  migration0032LeadListCap,
  migration0033PoolAdmissionRules,
  migration0034EngineEnforcement,
  migration0035ModelAuthChecks,
  migration0036PoolPriceChanges,
  migration0037EngineEnforcementHarness,
  migration0040OwnProviders,
  migration0041PoolModelChanges,
  migration0047KnowledgeCore,
  migration0048LegacyImport,
  migration0049KnowledgeJobs,
  migration0050KnowledgeRole,
  migration0051Predicates,
  migration0052RetrievalReceipts,
  migration0053ScopeRecipes,
  migration0054SessionServed,
  migration0055Embeddings,
  migration0056ComponentDownloads,
  migration0057PrivacyDelete,
  migration0058RunVocabulary,
  migration0059RunSegments,
  migration0060RunProcesses,
  migration0061Timers,
  migration0062Outbox,
  migration0063RunQueue,
  migration0064Restores,
  migration0066RoleDefinitions,
  migration0067Projects,
  migration0068Workspaces,
  migration0069WorkspaceAuthority,
  migration0070Evidence,
  migration0071QuotaPolicyVersions,
  migration0072RunProject,
  migration0075PredicateVocabularies,
  migration0076BotKnowledgeAccess,
  migration0077LeastPrivilegeRecipes,
  migration0078PeerDefaultsAndWorkPrefs,
  migration0079MergeLeaseHolder,
  migration0080CheckProposals,
  migration0081RunRisk,
  migration0082ReviewChain,
  migration0083ReviewGroups,
  migration0084AssuranceReport,
  migration0085ReviewWaitingReason,
  migration0086SampleWaitDeadline,
  migration0087EpisodeFlushScope,
  migration0088FindingBreaks,
  migration0089WorkspaceRoot,
  migration0090ProcessCwd,
  migration0092StandingRules,
  migration0093EvidenceRan,
  migration0094CheckRounds,
  migration0095TestStateSince,
  migration0096CoveredProposals,
  migration0097ConfinedRuns,
  migration0098ChecksFromTheStart,
  migration0099IndependentReviews,
  migration0100ModelIdentity,
  migration0101TurnModelIdentity,
  migration0102MoneyYes,
  migration0103Levels,
  migration0104LevelUpkeep,
  migration0105CommitMakers,
  migration0106ConnectionCalls,
  migration0107ProcessTree,
  migration0108RoutineEvents,
  migration0109NoteGiven,
  migration0110ReviewedByAnotherBot,
  migration0111FindingsForLead,
  migration0112Rechecks,
  migration0113LearnedLevels,
  migration0114HelperBoards,
  migration0115LeadRead,
];
