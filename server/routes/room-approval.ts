// PATCH /api/groups/:groupId/approval-mode (SV-08): a room's own permission
// level. Admin scope (the path is not a client route in
// server/request-auth.ts). Full access and Custom never travel here; only the
// desktop's private channel sets them (server/room-approval.ts).
import { checkRoomApprovalChange } from "../room-approval.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord } from "../store.ts";
import type { WireGroup } from "../../shared/wire.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoomApprovalRouteDeps {
  group(groupId: string): GroupRecord | undefined;
  setLevel(groupId: string, mode: GroupRecord["approvalMode"]): GroupRecord | null;
  publicGroup(group: GroupRecord): WireGroup;
  working(group: GroupRecord): boolean;
  memberOnThisComputer(group: GroupRecord): boolean;
  widenRefused(auth: RequestAuth): boolean;
  provesPerson(auth: RequestAuth): boolean;
  /** Who is working, named when a widening is refused. */
  workingBots(group: GroupRecord): string[];
  /** On a Cloud home, the refusal for anyone but its owner; null elsewhere. */
  cloudRefusal(auth: RequestAuth): string | null;
}

const PATH = /^\/api\/groups\/([\w-]+)\/approval-mode$/;

export function createRoomApprovalRoutes(deps: RoomApprovalRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json, readBody, req }) => {
    const m = PATH.exec(path);
    if (!m) return PASS;
    if (method !== "PATCH") return json(res, 405, { error: "method not allowed" });
    const group = deps.group(m[1]);
    if (!group) return json(res, 404, { error: "no such room" });
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
    if (Object.keys(body).some((key) => key !== "mode" && key !== "acknowledgeLocalAuto")) return json(res, 400, { error: "unsupported room permission setting" });
    const cloud = deps.cloudRefusal(auth);
    if (cloud) return json(res, 403, { error: cloud });
    const checked = checkRoomApprovalChange({
      group,
      next: (body as Record<string, unknown>).mode,
      acknowledgeLocalAuto: (body as Record<string, unknown>).acknowledgeLocalAuto,
      working: deps.working(group),
      memberOnThisComputer: deps.memberOnThisComputer(group),
      widenRefused: deps.widenRefused(auth),
      provesPerson: deps.provesPerson(auth),
      workingBots: deps.workingBots(group),
    });
    if (!checked.ok) {
      const { ok: _ok, status, ...refusal } = checked;
      return json(res, status, refusal);
    }
    const updated = checked.mode === (group.approvalMode ?? undefined) ? group : deps.setLevel(group.id, checked.mode);
    if (!updated) return json(res, 404, { error: "no such room" });
    return json(res, 200, { group: deps.publicGroup(updated) });
  };
}
