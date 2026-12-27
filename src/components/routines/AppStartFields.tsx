// The starts in an app in the When line: which app, what has to happen there,
// its settings, and how often to look where the app does not tell by itself.
import { X } from "lucide-react";
import { t } from "@/lib/i18n";
import { startWords } from "@/lib/routine-words";
import { LOOK_MINUTES, type AppStart, type OfferedSetting, type OfferedStart, type StartSetting } from "../../../shared/routine-starts";
import { Field, fieldClass } from "./form-parts";
import { offerOf } from "./use-app-starts";

const connectionName = ({ appName, account }: OfferedStart) => account ? `${appName} (${account})` : appName;

function SettingField({ setting: { key, words, kind, required, choices }, value, onChange }: { setting: OfferedSetting; value: StartSetting | undefined; onChange: (value: StartSetting | undefined) => void }) {
  const label = required ? words : t("routines.start.optional", { setting: words });
  if (kind === "yes-no") return <Field label={label}><select aria-label={words} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value === "true")} className={fieldClass}>
    <option value="" /><option value="true">{t("routines.if.yes")}</option><option value="false">{t("routines.if.no")}</option>
  </select></Field>;
  if (choices && kind !== "words") return <Field label={label}><select aria-label={words} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : kind === "number" ? Number(event.target.value) : event.target.value)} className={fieldClass}>
    <option value="" />{choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.words}</option>)}
  </select></Field>;
  // What is typed stays as typed, also between two words of a list.
  if (kind === "words") return <Field label={t("routines.start.several", { setting: label })}><input key={key} aria-label={words} defaultValue={Array.isArray(value) ? value.join(", ") : ""} autoComplete="off" onChange={(event) => {
    const list = event.target.value.split(",").map((item) => item.trim()).filter(Boolean);
    onChange(list.length ? list : undefined);
  }} className={fieldClass} /></Field>;
  return <Field label={label}><input aria-label={words} type={kind === "number" ? "number" : "text"} value={value === undefined ? "" : String(value)} autoComplete="off" spellCheck={false}
    onChange={(event) => onChange(event.target.value === "" ? undefined : kind === "number" ? Number(event.target.value) : event.target.value)} className={fieldClass} /></Field>;
}

export function AppStartFields({ start, offers, onChange, onRemove }: { start: AppStart; offers: readonly OfferedStart[]; onChange: (next: AppStart) => void; onRemove: () => void }) {
  const offer = offerOf(offers, start);
  const connections = offers.filter((one, at) => offers.findIndex(({ connection }) => connection === one.connection) === at);
  const here = offers.filter(({ connection }) => connection === start.connection);
  // Another app or another thing that happens has settings of its own.
  const choose = (one: OfferedStart | undefined, what: string) => onChange({ kind: "app", id: start.id, app: one?.app ?? "", ...(one ? { connection: one.connection } : {}), start: what, ...(start.everyMinutes ? { everyMinutes: start.everyMinutes } : {}) });
  const chooseApp = (connection: string) => {
    const its = offers.filter((one) => one.connection === connection);
    choose(its[0], its.length === 1 ? its[0]!.start : "");
  };
  const set = (key: string, value: StartSetting | undefined) => {
    const { [key]: _before, ...others } = start.settings ?? {};
    onChange({ ...start, settings: value === undefined ? others : { ...others, [key]: value } });
  };
  // One from before whose app cannot be reached now can be seen, or removed.
  const lost = Boolean(start.app) && !here.length;
  return <div role="group" aria-label={startWords(start, offers)} className="space-y-3 rounded-xl bg-inset/60 p-3">
    <div className="flex items-start gap-3">
      <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
        <Field label={t("routines.start.app")}><select aria-label={t("routines.start.app")} value={start.connection ?? ""} onChange={(event) => chooseApp(event.target.value)} className={fieldClass}>
          {!start.connection && <option value="">{lost ? start.app : ""}</option>}
          {lost && start.connection && <option value={start.connection}>{start.app}</option>}
          {connections.map((one) => <option key={one.connection} value={one.connection}>{connectionName(one)}</option>)}
        </select></Field>
        {start.app && <Field label={t("routines.start.what")}><select aria-label={t("routines.start.what")} value={start.start} onChange={(event) => choose(here[0], event.target.value)} disabled={lost} className={fieldClass}>
          {!offer && <option value={start.start}>{start.start}</option>}
          {here.map((one) => <option key={one.start} value={one.start}>{one.words}</option>)}
        </select></Field>}
      </div>
      <button type="button" onClick={onRemove} aria-label={t("routines.start.remove")} className="shrink-0 rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={14} /></button>
    </div>
    {offer && (offer.settings.length > 0 || offer.looks) && <div className="flex flex-wrap items-end gap-3">
      {offer.settings.map((setting) => <SettingField key={`${offer.connection}/${offer.start}/${setting.key}`} setting={setting} value={start.settings?.[setting.key]} onChange={(value) => set(setting.key, value)} />)}
      {offer.looks && <Field label={t("routines.start.every")}><input type="number" min={LOOK_MINUTES.min} max={LOOK_MINUTES.max} step={1} value={start.everyMinutes ?? LOOK_MINUTES.usual} onChange={(event) => onChange({ ...start, everyMinutes: Number(event.target.value) })} className={`${fieldClass} w-28 tabular-nums`} /></Field>}
    </div>}
    {lost && <p className="text-[12px] text-warning">{t("routines.watch.unavailable", { app: start.app })}</p>}
  </div>;
}
