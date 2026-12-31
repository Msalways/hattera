// The starts in an app in the When line: which app, what has to happen there,
// its settings, and how often to look where the app does not tell by itself.
import { useRef, useState } from "react";
import { X } from "lucide-react";
import { t } from "@/lib/i18n";
import { startWords } from "@/lib/routine-words";
import { LOOK_MINUTES, type AppStart, type OfferedSetting, type OfferedStart, type StartSetting } from "../../../shared/routine-starts";
import { Field, fieldClass } from "./form-parts";
import { offerOf, type Offers } from "./use-app-starts";

const connectionName = ({ appName, account }: OfferedStart) => account ? `${appName} (${account})` : appName;

/** A list as one line of text. What is typed stays as typed, also between two
 * words, until the list becomes another one. */
function WordsField({ words, label, value, onChange }: { words: string; label: string; value: StartSetting | undefined; onChange: (value: string[] | undefined) => void }) {
  const listOf = (text: string) => text.split(",").map((item) => item.trim()).filter(Boolean);
  const list = Array.isArray(value) ? value : [];
  const [typed, setTyped] = useState(list.join(", "));
  const shown = JSON.stringify(listOf(typed)) === JSON.stringify(list) ? typed : list.join(", ");
  return <Field label={t("routines.start.several", { setting: label })}><input aria-label={words} value={shown} autoComplete="off" onChange={(event) => {
    setTyped(event.target.value);
    const next = listOf(event.target.value);
    onChange(next.length ? next : undefined);
  }} className={fieldClass} /></Field>;
}

export function SettingField({ setting: { words, kind, required, choices }, value, onChange }: { setting: OfferedSetting; value: StartSetting | undefined; onChange: (value: StartSetting | undefined) => void }) {
  const label = required ? words : t("routines.start.optional", { setting: words });
  if (kind === "yes-no") return <Field label={label}><select aria-label={words} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value === "true")} className={fieldClass}>
    <option value="" /><option value="true">{t("routines.if.yes")}</option><option value="false">{t("routines.if.no")}</option>
  </select></Field>;
  if (choices && kind !== "words") return <Field label={label}><select aria-label={words} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : kind === "number" ? Number(event.target.value) : event.target.value)} className={fieldClass}>
    <option value="" />{choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.words}</option>)}
  </select></Field>;
  if (kind === "words") return <WordsField words={words} label={label} value={value} onChange={onChange} />;
  return <Field label={label}><input aria-label={words} type={kind === "number" ? "number" : "text"} value={value === undefined ? "" : String(value)} autoComplete="off" spellCheck={false}
    onChange={(event) => onChange(event.target.value === "" ? undefined : kind === "number" ? Number(event.target.value) : event.target.value)} className={fieldClass} /></Field>;
}

export function AppStartFields({ start, bot, offers: { offers, asked, askAgain }, onChange, onRemove }: { start: AppStart; /** The name of who gets it. */ bot: string | undefined; offers: Offers; onChange: (next: AppStart) => void; onRemove: () => void }) {
  const offer = offerOf(offers, start);
  const connections = offers.filter((one, at) => offers.findIndex(({ connection }) => connection === one.connection) === at);
  const here = offers.filter(({ connection }) => connection === start.connection);
  // What was filled in stays as long as the app is the same: a setting is only
  // left out where there is no such setting, and is there again on the way back.
  const filled = useRef<{ app: string; settings: NonNullable<AppStart["settings"]> }>({ app: start.app, settings: {} });
  const choose = (one: OfferedStart | undefined, what: string) => {
    const app = one?.app ?? "";
    filled.current = { app, settings: { ...(filled.current.app === app ? filled.current.settings : {}), ...(start.app === app ? start.settings : {}) } };
    const asks = offers.find((other) => other.connection === one?.connection && other.start === what)?.settings ?? [];
    const settings = Object.fromEntries(asks.flatMap(({ key }) => Object.hasOwn(filled.current.settings, key) ? [[key, filled.current.settings[key]!] as const] : []));
    onChange({ kind: "app", id: start.id, app, ...(one ? { connection: one.connection } : {}), start: what, ...(Object.keys(settings).length ? { settings } : {}), ...(start.everyMinutes ? { everyMinutes: start.everyMinutes } : {}) });
  };
  const chooseApp = (connection: string) => {
    const its = offers.filter((one) => one.connection === connection);
    const same = its.find((one) => one.app === start.app && one.start === start.start);
    choose(its[0], same ? same.start : its.length === 1 ? its[0]!.start : "");
  };
  const set = (key: string, value: StartSetting | undefined) => {
    const { [key]: _before, ...others } = start.settings ?? {};
    onChange({ ...start, settings: value === undefined ? others : { ...others, [key]: value } });
  };
  // One from before whose app is not here now can be seen, or removed. One
  // that came without its connection, as from a package, only needs that.
  const lost = Boolean(start.app) && !here.length, elsewhere = lost && offers.some(({ app }) => app === start.app);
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
    {offer && bot && <p className="text-[12px] text-ink-secondary">{t("routines.start.whose", { bot, app: connectionName(offer) })}</p>}
    {lost && asked === "asking" && <p className="text-[12px] text-ink-secondary">{t("routines.start.asking")}</p>}
    {lost && asked === "yes" && <p className="text-[12px] text-warning">{t(elsewhere ? "routines.start.connect" : "routines.watch.unavailable", { app: offers.find(({ app }) => app === start.app)?.appName ?? start.app })}</p>}
    {lost && asked === "failed" && <p className="text-[12px] text-warning">{t("routines.start.notAsked")} <button type="button" onClick={askAgain} className="text-accent-text hover:underline">{t("routines.lately.again")}</button></p>}
  </div>;
}
