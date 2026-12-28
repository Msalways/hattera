// What the tools of some known apps can do, read twice from their published
// lists; where the two readers differ the stricter one is kept. Data only: the
// rule is in rights.ts, and what the words mean in shared/app-rights.ts. A tool
// stands under everything it can do. A list holds on the app's own host, and a
// tool that is not on it is unclear until it was read.

import type { AppRight } from "../../shared/app-rights.ts";

export interface ReviewedApp {
  name: string;
  addresses: readonly string[];
  /** The day its list was read. */
  date: string;
  read: readonly string[];
  change: readonly string[];
  send: readonly string[];
  delete: readonly string[];
  /** By tool and operation, where the input names one: what that one can do. An
   * operation that is not here can do all that the tool can. */
  operations?: Readonly<Record<string, Readonly<Record<string, readonly AppRight[]>>>>;
  /** These run whatever they are told, so no answer about them can last. */
  runsAnything: readonly string[];
  /** These only read, by the app's own documents, but through another tool that
   * their input names. That one is judged as well. */
  readsThrough?: readonly string[];
  /** By tool, which field of its input is what. Not filled in, and read by nothing yet. */
  fields?: Readonly<Record<string, { recipient?: string; amount?: string; place?: string }>>;
}

export const REVIEWED_APPS: readonly ReviewedApp[] = [
  {
    name: "GitHub",
    addresses: ["https://api.githubcopilot.com/mcp"],
    date: "2026-12-27",
    read: [
      "actions_get", "actions_list", "custom_properties_read", "get_code_quality_finding", "get_code_scanning_alert", "get_commit",
      "get_copilot_space", "get_dependabot_alert", "get_discussion", "get_discussion_comments", "get_file_blame", "get_file_contents", "get_gist",
      "get_global_security_advisory", "get_job_logs", "get_label", "get_latest_release", "get_me", "get_notification_details", "get_release_by_tag",
      "get_repository_tree", "get_secret_scanning_alert", "get_tag", "get_team_members", "get_teams", "github_support_docs_search", "issue_read",
      "list_branches", "list_code_quality_findings", "list_code_scanning_alerts", "list_commits", "list_copilot_spaces", "list_dependabot_alerts",
      "list_discussion_categories", "list_discussions", "list_gists", "list_global_security_advisories", "list_issue_fields", "list_issue_types",
      "list_issues", "list_label", "list_notifications", "list_org_repository_security_advisories", "list_pull_requests", "list_releases",
      "list_repository_collaborators", "list_repository_security_advisories", "list_secret_scanning_alerts", "list_starred_repositories", "list_tags",
      "projects_get", "projects_list", "pull_request_read", "repository_ruleset_read", "search_code", "search_commits", "search_issues",
      "search_orgs", "search_pull_requests", "search_repositories", "search_users", "ui_get",
    ],
    change: [
      "add_comment_to_pending_review", "assign_copilot_to_issue", "assign_copilot_to_issue_with_intent", "create_branch", "create_gist",
      "create_or_update_file", "create_pull_request", "create_pull_request_with_copilot", "create_repository", "create_repository_ruleset",
      "custom_properties_write", "dismiss_notification", "fork_repository", "issue_write", "manage_notification_subscription",
      "manage_repository_notification_subscription", "mark_all_notifications_read", "push_files", "request_copilot_review", "star_repository",
      "sub_issue_write", "unstar_repository", "update_code_scanning_alert", "update_dependabot_alert", "update_gist", "update_issue_comment",
      "update_issue_status", "update_pull_request", "update_pull_request_branch", "update_secret_scanning_alert",
    ],
    send: [
      "actions_run_trigger", "add_issue_comment", "add_reply_to_pull_request_comment", "assign_copilot_to_issue",
      "assign_copilot_to_issue_with_intent", "create_gist", "create_or_update_file", "create_pull_request_with_copilot", "discussion_comment_write",
      "pull_request_review_write", "push_files", "request_copilot_review", "update_gist", "update_issue_comment",
    ],
    delete: [
      "actions_run_trigger", "delete_file", "delete_repository", "discussion_comment_write", "label_write", "mark_all_notifications_read",
      "merge_pull_request", "projects_write", "pull_request_review_write",
    ],
    operations: {
      label_write: { create: ["change"], update: ["change"], delete: ["delete"] },
      projects_write: { create_project: ["change"], create_iteration_field: ["change"], add_project_item: ["change"], update_project_item: ["change"], delete_project_item: ["delete"] },
      pull_request_review_write: { create: ["send"], submit_pending: ["send"], delete_pending: ["delete"], resolve_thread: ["change"], unresolve_thread: ["change"] },
      discussion_comment_write: { add: ["send"], reply: ["send"], update: ["send"], delete: ["delete"] },
      actions_run_trigger: { run_workflow: ["send"], rerun_workflow_run: ["send"], rerun_failed_jobs: ["send"], delete_workflow_run_logs: ["delete"] },
    },
    runsAnything: [],
  },
  {
    name: "Notion",
    addresses: ["https://mcp.notion.com/mcp"],
    date: "2026-12-27",
    read: [
      "notion-ai-search", "notion-calendar-list-calendar-resources", "notion-calendar-list-calendars", "notion-calendar-list-contacts",
      "notion-calendar-list-coworkers-events", "notion-calendar-list-events", "notion-connector-search", "notion-download-attachment",
      "notion-download-skill", "notion-fetch", "notion-get-async-task", "notion-get-comments", "notion-get-enabled-skills", "notion-get-file-content",
      "notion-get-file-download-urls", "notion-get-groups", "notion-get-self", "notion-get-session-status", "notion-get-suggested-edit",
      "notion-get-teams", "notion-get-tool-access", "notion-get-users", "notion-get-version-changes", "notion-list-page-backlinks",
      "notion-list-pages", "notion-list-session-events", "notion-memory-search", "notion-query-data-sources", "notion-query-meeting-notes",
      "notion-query-sessions", "notion-read-session-event", "notion-search", "notion-search-agents", "notion-search-sessions", "notion-view-version",
      "notion-wait-session",
    ],
    change: [
      "notion-calendar-create-events", "notion-calendar-update-events", "notion-convert-page-to-skill", "notion-convert-to-meetings-database",
      "notion-create-attachment", "notion-create-database", "notion-create-file-upload", "notion-create-folder", "notion-create-meeting-note",
      "notion-create-pages", "notion-create-suggested-edit", "notion-create-view", "notion-duplicate-page",
      "notion-link-meeting-note-to-calendar-event", "notion-move-pages", "notion-restore-pages", "notion-restore-version",
      "notion-send-message-to-session", "notion-set-discussion-resolved", "notion-spawn-session", "notion-stop-session", "notion-update-comment",
      "notion-update-data-source", "notion-update-enabled-skills", "notion-update-page", "notion-update-view", "notion-upload-skill",
    ],
    send: [
      "notion-calendar-cancel-events", "notion-calendar-create-events", "notion-calendar-update-events", "notion-create-comment", "notion-move-pages",
      "notion-send-message-to-session", "notion-set-comment-reaction", "notion-spawn-session", "notion-update-comment",
    ],
    delete: [
      "notion-calendar-cancel-events", "notion-convert-to-meetings-database", "notion-delete-comment", "notion-delete-databases",
      "notion-delete-pages", "notion-resolve-suggested-edit", "notion-set-comment-reaction", "notion-stop-session", "notion-update-data-source",
      "notion-update-folder",
    ],
    runsAnything: [],
  },
  {
    name: "Slack",
    addresses: ["https://mcp.slack.com/mcp"],
    date: "2026-12-27",
    read: [
      "slack_get_reactions", "slack_list_channel_members", "slack_list_pins", "slack_list_todos", "slack_list_user_channels", "slack_read_canvas",
      "slack_read_channel", "slack_read_file", "slack_read_list", "slack_read_thread", "slack_read_user_profile", "slack_search_channels",
      "slack_search_emojis", "slack_search_public", "slack_search_public_and_private", "slack_search_users",
    ],
    change: [
      "slack_add_list_record", "slack_add_reaction", "slack_complete_file_upload", "slack_create_canvas", "slack_create_conversation",
      "slack_create_list", "slack_create_todo", "slack_get_file_upload_url", "slack_pin_message", "slack_unpin_message", "slack_update_canvas",
      "slack_update_list", "slack_update_list_record", "slack_update_todo",
    ],
    send: [
      "slack_add_reaction", "slack_complete_file_upload", "slack_create_conversation", "slack_schedule_message", "slack_send_message",
    ],
    delete: [
      "slack_update_list",
    ],
    runsAnything: [],
  },
  {
    name: "Atlassian",
    addresses: ["https://mcp.atlassian.com/v2/mcp"],
    date: "2026-12-27",
    read: [
      "atlassianUserInfo", "describeJiraAlignItemType", "diffCodeSymbols", "diffConfluenceContentVersions", "discover",
      "downloadConfluenceAttachment", "downloadJiraIssueAttachment", "executeRead", "exportConfluenceContent", "generateFocusAreaStatusUpdateSummary",
      "getAccessibleAtlassianResources", "getArtifact", "getAsk", "getAskConfiguration", "getAssetsObject", "getAssetsObjectSchema",
      "getAssetsObjectType", "getAssetsObjectsById", "getAssetsServiceObjectsById", "getBitbucketRepoBranch", "getBitbucketRepoCommit",
      "getBitbucketRepoCommitReport", "getBitbucketRepoCommitReportAnnotations", "getBitbucketRepoDefaultReviewers", "getBitbucketRepoDeployment",
      "getBitbucketRepoEnvironment", "getBitbucketRepoFileContent", "getBitbucketRepoPipeline", "getBitbucketRepoPipelineStep",
      "getBitbucketRepoPipelineStepLog", "getBitbucketRepoPullRequest", "getBitbucketRepoPullRequestDiff", "getBitbucketRepository",
      "getBitbucketWorkspace", "getCapacityPlanAllocations", "getCodeFile", "getCodeSymbol", "getCollaborators", "getConfluenceApproval",
      "getConfluenceAttachment", "getConfluenceComment", "getConfluenceContent", "getConfluenceContentAnalytics", "getConfluenceContentLabels",
      "getConfluenceContentPermissions", "getConfluenceContentRestrictionState", "getConfluenceContentSuggestions", "getConfluenceContentVersion",
      "getConfluenceMauiApp", "getConfluencePersonalSpace", "getConfluencePublicLinkStatus", "getConfluenceReactions", "getConfluenceSpace",
      "getConfluenceSpaceInstructions", "getConfluenceTask", "getConfluenceTemplate", "getContentFormatGuide", "getFocusArea",
      "getFocusAreaCustomFields", "getFocusAreaStatuses", "getFocusAreaTypes", "getGoal", "getGoalTypes", "getGoalUpdate", "getInsightsResource",
      "getInsightsResourceLineage", "getJiraAlignAcceptanceCriteria", "getJiraAlignBenefitsAndApprovers", "getJiraAlignItem",
      "getJiraAlignTerminology", "getJiraBoardConfig", "getJiraBoardIssueData", "getJiraBoardSprintData", "getJiraCurrentUser",
      "getJiraEntityProperty", "getJiraIssue", "getJiraIssueTypeMetaWithFields", "getJiraProjectVersionRelatedWork", "getJiraProjectVersions",
      "getJiraScreen", "getJiraUser", "getJiraWorkflowEditorLink", "getJiraWorkflows", "getJsmAgentAvailability", "getJsmOpsAlerts",
      "getJsmOpsScheduleInfo", "getJsmOpsTeamInfo", "getJsmRequest", "getJsmRequestActionMetadata", "getJsmRequestCreationOptions",
      "getJsmRequestResolverPlans", "getJsmRequestTypeFields", "getLoomObjectsContent", "getLoomVideoDownloadUrl", "getPeopleInfo", "getProject",
      "getProjectUpdate", "getPullRequests", "getTalentFields", "getTalentGroupMetrics", "getTalentPosition", "getTalentPositionsByEntity",
      "getTalentUser", "getTeam", "getTeamworkGraphContext", "getTeamworkGraphObject", "getWorkActivity", "getWorkPortfolio", "listArtifacts",
      "listAssetsObjectSchemas", "listAssetsObjectTypeAttributes", "listBitbucketRepoCommitPullRequests", "listBitbucketRepoCommitReports",
      "listBitbucketRepoCommits", "listBitbucketRepoDeployments", "listBitbucketRepoEnvironments", "listBitbucketRepoPipelineStepTestCases",
      "listBitbucketRepoPipelineSteps", "listBitbucketRepoPipelines", "listBitbucketRepoPullRequestComments", "listBitbucketRepoPullRequestTasks",
      "listBitbucketRepoPullRequests", "listBitbucketRepositories", "listBitbucketWorkspaceProjects", "listBitbucketWorkspacePullRequests",
      "listBitbucketWorkspaces", "listCodeDirectory", "listConfluenceAttachments", "listConfluenceAvailableContentStatuses", "listConfluenceComments",
      "listConfluenceContent", "listConfluenceContentVersions", "listConfluenceSpaces", "listConfluenceTasks", "listConfluenceTemplates",
      "listJiraAlignItems", "listJiraBoardSprints", "listJiraBoards", "listJiraDashboards", "listJiraFilters", "listJiraIssueAssignableUsers",
      "listJiraIssueChangelogs", "listJiraIssueComments", "listJiraIssueLinkTypes", "listJiraIssueRemoteIssueLinks", "listJiraIssueTransitions",
      "listJiraIssueWorklogs", "listJiraProjectComponents", "listJiraProjectIssueTypesMetadata", "listJiraProjects", "listJiraStatuses",
      "listLoomObjectFolders", "listLoomObjects", "listMyBitbucketPullRequests", "lookupJiraAccountId", "queryAssetsObjectSchemaAttributes",
      "queryAssetsObjectTypes", "queryAssetsObjects", "queryAssetsObjectsUsingAql", "queryAssetsReferenceTypes", "resolveConfluenceContentMacros",
      "scanCodeRepo", "search", "searchAsks", "searchAssetsObjects", "searchCapacityPlanNonProjectWork", "searchCode", "searchConfluence",
      "searchFocusAreas", "searchGoalCustomFieldDefinitions", "searchGoalMetrics", "searchGoals", "searchInsightsResources",
      "searchJiraIssuesUsingJql", "searchJsmRequests", "searchProjectCustomFieldDefinitions", "searchProjects", "searchTalentPositions",
      "searchTalentSkillTaxonomy", "searchTeams",
    ],
    change: [
      "addConfluenceContentPermissions", "addConfluenceContentSuggestions", "addConfluenceReaction", "addConnectionsToGoals",
      "addConnectionsToProjects", "addLabelsToConfluenceContent", "addOrEditJiraIssueWorklog", "addTeamworkGraphContext",
      "approveBitbucketRepoPullRequest", "approveJsmRequestResolverPlans", "archiveConfluenceContent", "completeConfluenceTask",
      "convertConfluenceContentMode", "convertJiraIssueHierarchy", "copyConfluenceContent", "createArtifactThumbnailUpload", "createArtifactsUpload",
      "createAsk", "createBitbucketRepoBranch", "createBitbucketRepoCommit", "createBitbucketRepoPullRequest", "createBitbucketRepoPullRequestTask",
      "createCapacityPlanNonProjectWork", "createConfluenceAttachment", "createConfluenceContent", "createConfluenceInfographicForPage",
      "createConfluenceMauiApp", "createConfluenceSpace", "createFocusArea", "createGoal", "createGoalMetric", "createJiraAlignItem",
      "createJiraBoard", "createJiraIssue", "createJiraIssueLink", "createJiraIssueRemoteIssueLink", "createJiraProject", "createJsmRequest",
      "createLoomObjectFolder", "createLoomObjectUpload", "createProject", "createTalentSkill", "createTeam", "decideJsmRequestApproval",
      "declineBitbucketRepoPullRequest", "disableConfluencePublicLink", "duplicateAsk", "editConfluenceInfographicForPage", "editConfluenceMauiApp",
      "editGoalUpdate", "editJiraEntityProperty", "editJiraIssue", "editProjectUpdate", "executeWrite", "linkToFocusArea", "manageConfluenceApproval",
      "manageFocusComment", "manageFollowers", "manageJiraProjectVersion", "manageJiraProjectVersionRelatedWork", "manageJiraSprint", "manageStarred",
      "moveConfluenceContent", "moveLoomObjectToFolder", "publishArtifact", "publishLoomObject", "queryInsightsSql", "recoverLoomVideo",
      "removeConfluenceReaction", "reopenBitbucketRepoPullRequestComment", "reopenConfluenceTask", "requestChangesOnBitbucketRepoPullRequest",
      "resolveBitbucketRepoPullRequestComment", "restoreConfluenceContentVersion", "runBitbucketRepoPipeline", "setBitbucketRepoPullRequestTaskState",
      "setConfluenceContentRestrictionState", "setConfluenceContentStatus", "setConfluenceSpaceInstructions", "setJsmAgentAvailability",
      "starConfluenceContent", "starConfluenceSpace", "transitionJiraIssue", "transitionJsmRequest", "unarchiveConfluenceContent",
      "unstarConfluenceContent", "unstarConfluenceSpace", "unwatchConfluenceContent", "unwatchConfluenceLabel", "unwatchConfluenceSpace", "updateAsk",
      "updateBitbucketRepoPullRequest", "updateBitbucketRepoPullRequestComment", "updateCapacityPlanAllocation", "updateCapacityPlanNonProjectWork",
      "updateConfluenceComment", "updateConfluenceCommentResolution", "updateConfluenceContent", "updateFocusArea", "updateGoal",
      "updateJiraAlignItem", "updateJiraProject", "updateJiraScreen", "updateJsmOpsAlert", "updateLoomObjectMetadata", "updateLoomObjectVisibility",
      "updateProject", "updateTalentPositionFocusAreaMappings", "updateTalentWorkerSkillMappings", "updateTeam", "uploadAttachmentToJiraIssue",
      "watchConfluenceContent", "watchConfluenceLabel", "watchConfluenceSpace", "watchJiraIssue",
    ],
    send: [
      "addBitbucketRepoPullRequestComment", "addConfluenceContentPermissions", "addConfluenceReaction", "addFocusComment", "addLoomInteraction",
      "addOrEditJiraIssueComment", "approveJsmRequestResolverPlans", "createBitbucketRepoCommit", "createConfluenceComment",
      "createFocusAreaStatusUpdate", "createGoalComment", "createGoalUpdate", "createProjectComment", "createProjectUpdate", "createTeam",
      "editGoalUpdate", "editProjectUpdate", "enableConfluencePublicLink", "executeDestructive", "executeWrite", "manageConfluenceApproval",
      "manageFocusComment", "manageGoalAccess", "manageProjectAccess", "moveConfluenceContent", "moveLoomObjectToFolder", "publishArtifact",
      "publishLoomObject", "queryInsightsSql", "replaceConfluenceContentPermissions", "runBitbucketRepoPipeline",
      "setConfluenceContentRestrictionState", "shareArtifact", "shareLoomObject", "submitMcpFeedback", "transitionJiraIssue", "transitionJsmRequest",
      "updateBitbucketRepoPullRequestComment", "updateConfluenceComment", "updateJiraProject", "updateJsmOpsAlert", "updateLoomObjectVisibility",
      "updateTeam",
    ],
    delete: [
      "decideJsmRequestApproval", "declineBitbucketRepoPullRequest", "deleteJiraComment", "deleteJiraIssue", "deleteJiraIssueAttachment",
      "disableConfluencePublicLink", "editJiraEntityProperty", "executeDestructive", "executeWrite", "manageConfluenceApproval", "manageGoalAccess",
      "manageJiraSprint", "manageProjectAccess", "mergeBitbucketRepoPullRequest", "queryInsightsSql", "removeConfluenceContentPermissions",
      "removeConnectionsFromGoals", "removeConnectionsFromProjects", "replaceConfluenceContentPermissions", "revokeArtifactShare",
      "updateJsmOpsAlert",
    ],
    runsAnything: [
      "executeDestructive", "executeWrite", "queryInsightsSql",
    ],
    readsThrough: ["executeRead"],
  },
  {
    name: "Google Gmail",
    addresses: ["https://gmailmcp.googleapis.com/mcp/v1"],
    date: "2026-12-27",
    read: [
      "get_draft", "get_message", "get_thread", "list_drafts", "list_filters", "list_labels", "search_threads",
    ],
    change: [
      "create_draft", "create_filter", "create_label", "label_message", "label_thread", "mark_message_spam", "mark_thread_spam", "unlabel_message",
      "unlabel_thread", "unmark_message_spam", "unmark_thread_spam", "untrash_message", "untrash_thread", "update_draft", "update_label",
    ],
    send: [
      "create_filter", "forward", "reply", "send_message",
    ],
    delete: [
      "apply_sensitive_message_label", "apply_sensitive_thread_label", "create_filter", "mark_message_spam", "mark_thread_spam", "trash_message",
      "trash_thread", "update_draft", "update_message_labels",
    ],
    runsAnything: [],
  },
  {
    name: "Google Calendar",
    addresses: ["https://calendarmcp.googleapis.com/mcp/v1"],
    date: "2026-12-27",
    read: [
      "get_event", "list_calendars", "list_events", "search_events", "suggest_time",
    ],
    change: [
      "create_event", "update_event",
    ],
    send: [
      "create_event", "delete_event", "respond_to_event", "update_event",
    ],
    delete: [
      "delete_event",
    ],
    runsAnything: [],
  },
  {
    name: "Stripe",
    addresses: ["https://mcp.stripe.com"],
    date: "2026-12-27",
    read: [
      "get_balance_summary", "get_stripe_account_info", "search_stripe_documentation", "stripe_analytics", "stripe_api_details", "stripe_api_read",
      "stripe_api_search", "stripe_directory_search", "stripe_implementation_planner",
    ],
    change: [
      "atlas_company_formation", "convert_currency", "setup_recipient", "transfer_money",
    ],
    send: [
      "atlas_company_formation", "convert_currency", "send_money", "send_stripe_feedback", "setup_recipient", "stripe_api_write", "transfer_money",
    ],
    delete: [
      "convert_currency", "stripe_api_write", "transfer_money",
    ],
    runsAnything: ["stripe_api_write"],
  },
  {
    name: "Sentry",
    addresses: ["https://mcp.sentry.dev/mcp"],
    date: "2026-12-27",
    read: [
      "find_alert_rules", "find_dashboards", "find_dropped_events", "find_dsns", "find_metric_monitors", "find_monitors", "find_organizations",
      "find_project_members", "find_projects", "find_related_issues", "find_releases", "find_teams", "find_uptime_monitors",
      "get_agent_conversation_details", "get_alert_options", "get_alert_rule", "get_dashboard_details", "get_doc", "get_event_attachment",
      "get_event_stacktrace", "get_explore_saved_query", "get_issue_activity", "get_issue_breadcrumbs", "get_issue_details", "get_issue_tag_values",
      "get_issue_user_reports", "get_latest_base_snapshot", "get_metric_monitor_details", "get_monitor_details", "get_profile", "get_profile_details",
      "get_release_details", "get_replay_details", "get_sentry_mcp_info", "get_sentry_resource", "get_snapshot", "get_snapshot_image",
      "get_span_details", "get_trace_details", "get_uptime_monitor_details", "render_issue_chart", "render_sentry_chart",
      "search_agent_conversations", "search_agent_names", "search_attributes", "search_docs", "search_errors", "search_issue_events", "search_issues",
      "search_logs", "search_metrics", "search_profiles", "search_replays", "search_traces", "whoami",
    ],
    change: [
      "add_team_to_project", "analyze_issue_with_seer", "approve_snapshot", "create_alert_rule", "create_dashboard", "create_dsn",
      "create_explore_saved_query", "create_metric_monitor", "create_monitor", "create_project", "create_team", "create_uptime_monitor", "link_issue",
      "onboarding_status_update", "unlink_issue", "update_alert_rule", "update_dsn", "update_explore_saved_query", "update_issue",
      "update_metric_monitor", "update_project", "update_uptime_monitor",
    ],
    send: [
      "add_issue_note", "add_team_to_project", "analyze_issue_with_seer", "approve_snapshot", "create_alert_rule", "create_metric_monitor",
      "create_monitor", "create_uptime_monitor", "link_issue", "submit_feedback_to_sentry_team", "update_alert_rule", "update_metric_monitor",
      "update_uptime_monitor",
    ],
    delete: [
      "delete_alert_rule", "delete_dashboard", "delete_metric_monitor", "delete_monitor_environment", "delete_uptime_monitor",
      "remove_team_from_project", "update_dashboard", "update_dsn",
    ],
    runsAnything: [],
  },
];
