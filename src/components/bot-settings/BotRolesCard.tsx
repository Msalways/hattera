// UI-51: the roles this bot serves, bound from its own Model page. While
// model routing runs the bot has no model of its own (A6), so this is the
// control the page keeps: which roles' work may come to this bot. The same
// binding is in Settings → Model routing → Roles, one role at a time.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useRoutingRoles } from "@/state/routing-reads";
import { routingRoutes } from "../../../shared/api/routing";
import type { RolePatch, RolePolicy } from "../../../shared/routing";
import { errorText } from "../ModelPoolSettings";

/** The patch that binds (or unbinds) one bot to a role, keeping the others. */
export function rolePatchFor(role: Pick<RolePolicy, "roleId" | "bots">, botId: string, serve: boolean): RolePatch {
  const others = role.bots.filter((id) => id !== botId);
  return { roleId: role.roleId, bots: serve ? [...others, botId] : others };
}

export function BotRolesList({ botId, botName, roles, busy, onToggle }: {
  botId: string;
  botName: string;
  roles: readonly RolePolicy[];
  busy: boolean;
  onToggle: (patch: RolePatch) => void;
}) {
  if (roles.length === 0) return <p className="text-[12px] text-ink-secondary">{t("botSettings.roles.none")}</p>;
  return (
    <ul className="flex flex-col gap-1.5">
      {roles.map((role) => {
        const serves = role.bots.includes(botId);
        return (
          <li key={role.roleId} data-bot-role={role.roleId} className="rounded-lg bg-inset px-3 py-2">
            <label className="flex cursor-pointer items-center gap-2 text-[13px] text-ink">
              <input
                type="checkbox"
                checked={serves}
                disabled={busy}
                aria-label={t("botSettings.roles.serve", { name: botName, role: role.roleId })}
                onChange={() => onToggle(rolePatchFor(role, botId, !serves))}
              />
              <span className="font-mono">{role.roleId}</span>
              <span className="ml-auto text-[11.5px] text-ink-secondary">{role.defaultTier}</span>
            </label>
            {role.botsSource === "default" && <p className="mt-1 text-[11px] text-ink-secondary">{t("botSettings.roles.chiefDefault")}</p>}
          </li>
        );
      })}
    </ul>
  );
}

export function BotRolesCard({ botId, botName }: { botId: string; botName: string }) {
  const read = useRoutingRoles();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toggle = async (patch: RolePatch) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      read.set(await request(routingRoutes.patchRoles, { body: { roles: [patch] } }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-bot-roles className="rounded-xl bg-card p-4">
      <div className="text-[15px] font-medium text-ink">{t("botSettings.roles.title")}</div>
      <p className="mt-0.5 mb-3 text-[13px] text-ink-secondary">{t("botSettings.roles.subtitle")}</p>
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {read.data
        ? <BotRolesList botId={botId} botName={botName} roles={read.data.roles} busy={busy} onToggle={(patch) => void toggle(patch)} />
        : read.status === "error"
          ? <p role="alert" className="text-[12px] text-danger">{t("botSettings.roles.loadError", { error: errorText(read.error) })}</p>
          : <p className="text-[12px] text-ink-secondary">{t("botSettings.roles.loading")}</p>}
    </div>
  );
}
