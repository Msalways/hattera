// P1-20: role tiers and bot roles, and the lead's constant selection with
// the backup list the owner sets by hand (owner decisions A3/A4). Roles name
// tiers, never a model; the lead's selection and backups come from the pool.
import { useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { LeadSelection, LeadSelectionView, PoolResponse, RolePatch, RolePolicy, RolesPatch, RolesResponse } from "../../shared/routing";
import { errorText, selectionKey, useSelectionLabel } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";
import { useAppSelector, shallowEqual } from "@/state/app-store";

const SELECT = "cursor-pointer rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink disabled:opacity-50";

/** The selection fields only: what the roles API takes. */
function selectionOf(view: LeadSelection): LeadSelection {
  return {
    instanceId: view.instanceId,
    model: view.model,
    ...(view.variant ? { variant: view.variant } : {}),
    ...(view.effort ? { effort: view.effort } : {}),
  };
}

function usePatchRoles(onChange: (next: RolesResponse) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const patch = async (body: RolesPatch) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      onChange(await request(routingRoutes.patchRoles, { body }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, patch };
}

function RoleEditor({ role, tiers, busy, patch }: { role: RolePolicy; tiers: string[]; busy: boolean; patch: (edit: RolePatch) => void }) {
  const state = useAppSelector((store) => ({ bots: store.bots }), shallowEqual);
  const toggle = <T,>(list: readonly T[], item: T) => (list.includes(item) ? list.filter((value) => value !== item) : [...list, item]);
  return (
    <li data-role={role.roleId} className="rounded-lg bg-inset px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-mono text-[13px] text-ink">{role.roleId}</div>
        <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
          {t("settings.routing.roles.defaultTier")}
          <select value={role.defaultTier} disabled={busy} aria-label={t("settings.routing.roles.defaultTier")} className={SELECT}
            onChange={(event) => patch({ roleId: role.roleId, defaultTier: event.target.value })}>
            {tiers.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
          </select>
        </label>
      </div>
      <fieldset className="mt-2">
        <legend className="text-[12px] text-ink-secondary">{t("settings.routing.roles.allowedTiers")}</legend>
        <div className="mt-1 flex flex-wrap gap-3">
          {tiers.map((tier) => (
            <label key={tier} className="flex items-center gap-1.5 text-[12px] text-ink">
              <input type="checkbox" disabled={busy} checked={role.allowedTiers.includes(tier)} aria-label={t("settings.routing.roles.allowedTier", { tier })}
                onChange={() => {
                  const next = toggle(role.allowedTiers, tier);
                  patch({ roleId: role.roleId, allowedTiers: tiers.filter((name) => next.includes(name)) });
                }} />
              {tier}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="mt-2">
        <legend className="text-[12px] text-ink-secondary">{t("settings.routing.roles.bots")}</legend>
        {role.botsSource === "default" && <p className="mt-1 text-[11px] text-ink-secondary">{t("settings.routing.roles.botsDefault")}</p>}
        {state.bots.length === 0
          ? <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.roles.noBotsYet")}</p>
          : (
            <div className="mt-1 flex flex-wrap gap-3">
              {state.bots.map((bot) => (
                <label key={bot.id} className="flex items-center gap-1.5 text-[12px] text-ink">
                  <input type="checkbox" disabled={busy} checked={role.bots.includes(bot.id)} aria-label={t("settings.routing.roles.bot", { name: bot.name })}
                    onChange={() => patch({ roleId: role.roleId, bots: toggle(role.bots, bot.id) })} />
                  {bot.name}
                </label>
              ))}
            </div>
          )}
      </fieldset>
    </li>
  );
}

export function RoutingRolesSettings({ roles, onChange }: { roles: RolesResponse; onChange: (next: RolesResponse) => void }) {
  const { busy, error, patch } = usePatchRoles(onChange);
  return (
    <Card title={t("settings.routing.roles.title")} subtitle={t("settings.routing.roles.subtitle")}>
      {error && <p role="alert" className="mb-3 text-[12px] text-danger">{error}</p>}
      <ul className="space-y-2">
        {roles.roles.map((role) => <RoleEditor key={role.roleId} role={role} tiers={roles.tiers} busy={busy} patch={(edit) => void patch({ roles: [edit] })} />)}
      </ul>
    </Card>
  );
}

function standing(view: LeadSelectionView): string | null {
  if (view.poolStatus === "not_in_pool") return t("settings.routing.lead.notInPool");
  if (view.poolStatus === "removed_by_owner") return t("settings.routing.lead.removedFromPool");
  if (view.poolStatus === "offered") return t("settings.routing.lead.notAdmitted");
  return view.available ? null : t("settings.routing.lead.unavailable");
}

export function LeadSelectionSettings({ roles, pool, onChange }: { roles: RolesResponse; pool: PoolResponse; onChange: (next: RolesResponse) => void }) {
  const label = useSelectionLabel();
  const { busy, error, patch } = usePatchRoles(onChange);
  const { selection, backups } = roles.lead;
  const offered = pool.entries.filter((entry) => entry.status === "in_pool");
  const byKey = new Map(offered.map((entry) => [selectionKey(entry), entry]));
  const save = (next: { selection: LeadSelection | null; backups: LeadSelection[] }) => void patch({
    lead: { selection: next.selection && selectionOf(next.selection), backups: next.backups.map(selectionOf) },
  });
  const current = backups.map(selectionOf);
  const move = (index: number, by: -1 | 1) => {
    const next = [...current];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    save({ selection, backups: next });
  };
  const backupKeys = new Set(backups.map(selectionKey));
  return (
    <Card title={t("settings.routing.lead.title")} subtitle={t("settings.routing.lead.subtitle")}>
      <div data-lead="">
        {error && <p role="alert" className="mb-3 text-[12px] text-danger">{error}</p>}
        <label className="block text-[12px] text-ink-secondary">
          {t("settings.routing.lead.selection")}
          <select value={selection ? selectionKey(selection) : ""} disabled={busy} aria-label={t("settings.routing.lead.selection")}
            className={`${SELECT} mt-1 block w-full`}
            onChange={(event) => {
              const entry = byKey.get(event.target.value);
              save({ selection: entry ? { instanceId: entry.instanceId, model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) } : null, backups: current });
            }}>
            <option value="">{t("settings.routing.lead.none")}</option>
            {selection && !byKey.has(selectionKey(selection)) && <option value={selectionKey(selection)}>{label(selection)} ({standing(selection)})</option>}
            {offered.map((entry) => <option key={selectionKey(entry)} value={selectionKey(entry)}>{label(entry)}</option>)}
          </select>
        </label>
        {selection && standing(selection) && <p className="mt-1 text-[11px] text-warning">{standing(selection)}</p>}
        <div className="mt-4 text-[12px] text-ink-secondary">{t("settings.routing.lead.backups")}</div>
        {backups.length === 0
          ? <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.lead.noBackups")}</p>
          : (
            <ol className="mt-1 space-y-1.5">
              {backups.map((backup, index) => (
                <li key={selectionKey(backup)} data-lead-backup={selectionKey(backup)} className="flex flex-wrap items-center gap-2 rounded-lg bg-inset px-3 py-1.5">
                  <span className="text-[12px] text-ink-secondary">{index + 1}.</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{label(backup)}</span>
                  {standing(backup) && <span className="text-[11px] text-warning">{standing(backup)}</span>}
                  <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || index === 0} onClick={() => move(index, -1)}>{t("settings.routing.lead.moveUp")}</button>
                  <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || index === backups.length - 1} onClick={() => move(index, 1)}>{t("settings.routing.lead.moveDown")}</button>
                  <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy}
                    onClick={() => save({ selection, backups: current.filter((_, at) => at !== index) })}>{t("settings.routing.lead.removeBackup")}</button>
                </li>
              ))}
            </ol>
          )}
        <select value="" disabled={busy} aria-label={t("settings.routing.lead.addBackup")} className={`${SELECT} mt-2`}
          onChange={(event) => {
            const entry = byKey.get(event.target.value);
            if (entry) save({ selection, backups: [...current, { instanceId: entry.instanceId, model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) }] });
          }}>
          <option value="">{t("settings.routing.lead.addBackup")}: {t("settings.routing.lead.chooseModel")}</option>
          {offered.filter((entry) => !backupKeys.has(selectionKey(entry))).map((entry) => (
            <option key={selectionKey(entry)} value={selectionKey(entry)}>{label(entry)}</option>
          ))}
        </select>
      </div>
    </Card>
  );
}
