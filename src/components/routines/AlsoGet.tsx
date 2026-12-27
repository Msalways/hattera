// "Also get" under Do: what Hattera reads from an app before the run, and what
// each read is about. Only what changes nothing in the app is offered.
import { X } from "lucide-react";
import { t } from "@/lib/i18n";
import { readWords } from "@/lib/routine-words";
import { MAX_READS, type ExtraRead, type OfferedRead, type ReadArgument } from "../../../shared/routine-reads";
import type { OfferedSetting, OfferedStart } from "../../../shared/routine-starts";
import { SettingField } from "./AppStartFields";
import { Field, fieldClass } from "./form-parts";
import { fieldsFor } from "./OnlyIfFields";
import type { RoutineDraft } from "./routine-draft";

export const readOfferOf = (offers: readonly OfferedRead[], { app, connection, read }: ExtraRead): OfferedRead | undefined =>
  offers.find((offer) => offer.app === app && offer.connection === connection && offer.read === read);
/** The settings this read still needs. */
export const missingArguments = (offer: OfferedRead, { args }: ExtraRead): OfferedSetting[] =>
  offer.settings.filter(({ key, required }) => { const arg = args?.[key]; return required && (arg === undefined || ("value" in arg && arg.value === "")); });

const nameOf = (offer: OfferedRead) => JSON.stringify([offer.connection, offer.read]);

export function AlsoGet({ draft, offers, starts, onChange }: { draft: RoutineDraft; offers: readonly OfferedRead[]; starts: readonly OfferedStart[]; onChange: (reads: ExtraRead[]) => void }) {
  const { reads } = draft;
  if (!reads.length && (!offers.length || draft.groupId !== null)) return null;
  // Only what names one thing in the app, never what someone could have written.
  const names = draft.starts.length ? fieldsFor(draft, starts, undefined).filter(({ identifier }) => identifier) : [];
  const set = (at: number, next: ExtraRead) => onChange(reads.map((one, place) => place === at ? next : one));
  return <div className="space-y-2">
    {reads.length > 0 && <p className="text-[12px] text-ink-secondary">{t("routines.get.help")}</p>}
    {reads.map((read, at) => {
      const offer = readOfferOf(offers, read);
      const choose = (name: string) => {
        const next = offers.find((one) => nameOf(one) === name);
        if (!next) return;
        // As with a start: what was filled in stays where it still has a place.
        const args = Object.fromEntries(Object.entries(next.app === read.app ? read.args ?? {} : {}).filter(([key]) => next.settings.some((setting) => setting.key === key)));
        set(at, { app: next.app, connection: next.connection, read: next.read, ...(Object.keys(args).length ? { args } : {}) });
      };
      const argue = (key: string, arg: ReadArgument | undefined) => {
        const { [key]: _before, ...others } = read.args ?? {};
        const { args: _args, ...rest } = read, args = arg === undefined ? others : { ...others, [key]: arg };
        set(at, { ...rest, ...(Object.keys(args).length ? { args } : {}) });
      };
      return <div key={at} role="group" aria-label={readWords(read, offers)} className="flex items-start gap-3 rounded-xl bg-inset/60 p-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
          <Field label={t("routines.get.what")}><select aria-label={t("routines.get.what")} value={offer ? nameOf(offer) : ""} onChange={(event) => choose(event.target.value)} className={fieldClass}>
            {!offer && <option value="">{read.app ? readWords(read, offers) : ""}</option>}
            {offers.map((one) => <option key={nameOf(one)} value={nameOf(one)}>{readWords(one, offers)}{one.account ? ` (${one.account})` : ""}</option>)}
          </select></Field>
          {offer?.settings.map((setting) => {
            const arg = read.args?.[setting.key], fits = names.filter(({ kind }) => setting.kind === "text" || (setting.kind === "number" && kind === "number"));
            const from = arg && "field" in arg ? arg.field : "";
            return <div key={`${nameOf(offer)}/${setting.key}`} className="flex flex-wrap items-end gap-2">
              {(fits.length > 0 || from) && <Field label={t("routines.get.from", { setting: setting.words })}><select aria-label={t("routines.get.from", { setting: setting.words })} value={from} onChange={(event) => argue(setting.key, event.target.value ? { field: event.target.value } : undefined)} className={fieldClass}>
                <option value="">{t("routines.get.fixed")}</option>
                {from && !fits.some(({ key }) => key === from) && <option value={from}>{from}</option>}
                {fits.map((field) => <option key={field.key} value={field.key}>{field.words}</option>)}
              </select></Field>}
              {!from && <SettingField setting={setting} value={arg && "value" in arg ? arg.value : undefined} onChange={(value) => argue(setting.key, value === undefined ? undefined : { value })} />}
            </div>;
          })}
        </div>
        <button type="button" onClick={() => onChange(reads.filter((_, place) => place !== at))} aria-label={t("routines.get.remove")} className="shrink-0 rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={14} /></button>
      </div>;
    })}
    {offers.length > 0 && draft.groupId === null && reads.length < MAX_READS && <button type="button" onClick={() => onChange([...reads, { app: "", read: "" }])} className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised">{t("routines.get.add")}</button>}
  </div>;
}
