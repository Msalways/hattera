// The lists Hattera looks into for what is new, as data: which tool gives the
// list, how it is asked, and where in an item its name and its time stand.
// Everything else (what is read, how far back, what counts as new) is the same
// for every app (read.ts), so a row holds no code. Each was written from the
// app's own published code and is held against its answers when a routine is
// turned on (source.ts).
import type { EventFieldKind } from "../../../shared/routine-conditions.ts";
import type { OfferedSetting } from "../../../shared/routine-starts.ts";

/** Where something stands in an item: a name in each step. */
export type Path = readonly string[];

export interface ListRow {
  /** The app, by its own host. */
  host: string;
  app: string;
  appName: string;
  start: string;
  /** What happens, without its subject: "a pull request is opened". */
  words: string;
  settings: readonly OfferedSetting[];
  tool: string;
  /** What is always asked the same way. */
  fixed: Readonly<Record<string, unknown>>;
  /** `range`: the tool takes a time from and a time to, and gives the newest
   * first. `newest`: it only gives the newest first. `whole`: it gives all there
   * is, in any order. */
  kind: "range" | "newest" | "whole";
  /** The names of the two times, for a `range`. */
  from?: string;
  to?: string;
  /** A page after the first: by its number, or by what the answer named. */
  next: { page: string } | { cursor: string; named: Path };
  /** How many items a page has, as `fixed` asks for it. */
  size: number;
  /** Where the items stand in the answer; [] when it is the list itself. */
  items: Path;
  /** What names an item for good. */
  name: readonly Path[];
  time: Path;
  /** Only items where this stands count. When an item comes to say it later, it
   * counts then: `time` has to move with that. */
  only?: { at: Path; is: string | number | boolean };
  /** The list is in the order of change, so an old item can come up again. All
   * of them are read when the routine is turned on, and count as seen. */
  allAtFirst?: true;
  /** What the connected account did itself starts nothing: who did it, and the
   * tool that says who the account is. */
  own?: { by: Path; tool: string; me: Path };
  /** The service gives nothing that is older. */
  reachDays?: number;
  fields: readonly { key: string; words: string; kind: EventFieldKind; at: Path; identifier?: true }[];
}

const GITHUB = {
  host: "api.githubcopilot.com", app: "github", appName: "GitHub",
  settings: [{ key: "owner", words: "Owner of the repository", kind: "text", required: true }, { key: "repo", words: "Repository", kind: "text", required: true }],
  tool: "list_pull_requests", kind: "newest", next: { page: "page" }, size: 100, items: [],
  own: { by: ["user", "login"], tool: "get_me", me: ["login"] },
  fields: [
    { key: "number", words: "Number", kind: "number", at: ["number"], identifier: true }, { key: "title", words: "Title", kind: "text", at: ["title"] },
    { key: "text", words: "Description", kind: "text", at: ["body"] }, { key: "by", words: "Opened by", kind: "people", at: ["user", "login"] },
    { key: "draft", words: "Draft", kind: "yes-no", at: ["draft"] }, { key: "labels", words: "Labels", kind: "words", at: ["labels"] },
    { key: "into", words: "Into branch", kind: "text", at: ["base", "ref"] }, { key: "link", words: "Link", kind: "text", at: ["html_url"] },
  ],
} satisfies Partial<ListRow>;

/** Nothing here is `own`: on a list of one's own everything is, and the numbers
 * for an hour and a day hold back a routine that starts itself. */
const TODOIST = {
  host: "ai.todoist.net", app: "todoist", appName: "Todoist", settings: [],
  tool: "find-activity", kind: "range", from: "dateFrom", to: "dateTo", next: { cursor: "cursor", named: ["nextCursor"] }, size: 100, items: ["events"],
  name: [["id"]], time: ["eventDate"], reachDays: 7,
} satisfies Partial<ListRow>;
/** `task`: where the task's own id stands. Of a comment, `objectId` is the comment. */
const activity = (task: Path): ListRow["fields"] => [
  { key: "text", words: "Text", kind: "text", at: ["extraData", "content"] }, { key: "task", words: "Task", kind: "text", at: task, identifier: true },
  { key: "project", words: "Project", kind: "text", at: ["parentProjectId"], identifier: true }, { key: "by", words: "Done by", kind: "text", at: ["initiatorId"], identifier: true },
];

export const LIST_ROWS: readonly ListRow[] = [
  { ...GITHUB, start: "pull-request-opened", words: "a pull request is opened", fixed: { state: "all", sort: "created", direction: "desc", perPage: 100 }, name: [["number"]], time: ["created_at"] },
  {
    ...GITHUB, start: "pull-request-ready", words: "a pull request is ready for review", fixed: { state: "open", sort: "updated", direction: "desc", perPage: 100 }, name: [["number"]], time: ["updated_at"],
    only: { at: ["draft"], is: false }, allAtFirst: true,
  },
  { ...TODOIST, start: "task-added", words: "a task is added", fixed: { objectType: "task", eventType: "added", limit: 100 }, fields: activity(["objectId"]) },
  { ...TODOIST, start: "task-completed", words: "a task is completed", fixed: { objectType: "task", eventType: "completed", limit: 100 }, fields: activity(["objectId"]) },
  { ...TODOIST, start: "task-commented", words: "a comment is added to a task", fixed: { objectType: "comment", eventType: "added", limit: 100 }, fields: activity(["parentItemId"]) },
];
