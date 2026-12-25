// Owner notices about workspaces (P2-21, P2-11). A notice is an outbox row
// of kind `notify_owner`, written in the same transaction as the change it
// tells about (a workspace found missing at boot, the janitor's daily
// count), so the notice exists exactly when the change does and a restart
// neither loses nor repeats it: the row's key is unique.
//
// Delivery is the owner's Needs you list: the runtime's `notify_owner`
// handler marks the workspaces source changed, and that source
// (server/needs-you/workspace-notices.ts) lists the delivered rows read back
// here. Nothing else reads them, but for the notices about a component with
// no check commands (`no_checks`, `checks_proposed`): those only say that
// work ran there, and the owner sees one item per component instead, built
// from what is stored (server/needs-you/check-setup.ts).
import type { DatabaseSync } from "node:sqlite";

import { WORKSPACE_NOTICE_TOPICS, type WorkspaceNoticeTopic } from "../../shared/api/needs-you.ts";
import type { Outbox } from "../routing/outbox.ts";

/** The `source` every workspace notice carries in its payload. */
export const WORKSPACE_NOTICE_SOURCE = "workspaces";
/** The outbox target of an owner notice: the owner, not a bot. */
export const OWNER_TARGET = "owner";

export { WORKSPACE_NOTICE_TOPICS, type WorkspaceNoticeTopic };

export interface WorkspaceNotice {
  source: typeof WORKSPACE_NOTICE_SOURCE;
  topic: WorkspaceNoticeTopic;
  /** One line for the owner. */
  message: string;
  /** The workspace it is about; null for a notice about several, or about
   * a project. */
  workspaceId: string | null;
  /** `checks_proposed`: the proposal. */
  proposalId?: string;
}

/** Topics a component's one setup item stands for: never listed one by one. */
const CHECK_SETUP_TOPICS: readonly WorkspaceNoticeTopic[] = ["no_checks", "checks_proposed"];

/** The outbox key of the notice written under `key`. */
const noticeKey = (key: string) => `workspaces:${key}`;

/** Writes one notice and returns its outbox row's id. Call it inside the
 * transaction of the change it tells about; the same key twice is one
 * notice. */
export type NoticeOwner = (key: string, notice: Omit<WorkspaceNotice, "source">) => string;

export function outboxNotices(outbox: Pick<Outbox, "enqueue">): NoticeOwner {
  return (key, notice) => {
    const payload: WorkspaceNotice = { source: WORKSPACE_NOTICE_SOURCE, ...notice };
    return outbox.enqueue({ key: noticeKey(key), kind: "notify_owner", target: OWNER_TARGET, payload }).id;
  };
}

export interface DeliveredNotice {
  /** The outbox row's id: stable, so the owner's read state sticks. */
  id: string;
  createdAt: number;
  notice: WorkspaceNotice;
  /** Where the owner looks at it; workspace cleanup when missing. */
  link?: string;
}

const isNotice = (value: unknown): value is WorkspaceNotice => {
  const notice = value as Partial<WorkspaceNotice> | null;
  return typeof notice === "object" && notice !== null && notice.source === WORKSPACE_NOTICE_SOURCE &&
    (WORKSPACE_NOTICE_TOPICS as readonly string[]).includes(notice.topic as string) && typeof notice.message === "string";
};

/** When the notice under `key` was written; null when it never was. */
export function noticedAt(db: DatabaseSync, key: string): number | null {
  const row = db.prepare("SELECT created_at FROM outbox WHERE key = ?").get(noticeKey(key)) as { created_at: number } | undefined;
  return row ? Number(row.created_at) : null;
}

/** Workspace notices delivered since `since`, newest first, without those
 * a component's setup item stands for. */
export function deliveredNotices(db: DatabaseSync, since: number): DeliveredNotice[] {
  const rows = db.prepare(`SELECT id, created_at, payload_json FROM outbox WHERE kind = 'notify_owner' AND target = ? AND delivered_at IS NOT NULL
    AND created_at >= ? AND json_extract(payload_json, '$.source') = ?
    AND json_extract(payload_json, '$.topic') NOT IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC, id DESC`).all(OWNER_TARGET, since, WORKSPACE_NOTICE_SOURCE, JSON.stringify(CHECK_SETUP_TOPICS)) as
    { id: string; created_at: number; payload_json: string }[];
  return rows.flatMap((row) => {
    const payload: unknown = JSON.parse(row.payload_json);
    return isNotice(payload) ? [{ id: row.id, createdAt: Number(row.created_at), notice: payload }] : [];
  });
}
