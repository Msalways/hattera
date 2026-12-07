import { t } from "@/lib/i18n";

/** The choose-a-model state (modelChoiceNeeded in shared/wire.ts): the bot
 * was made while several engines could run and nothing chose one, so its
 * turns are refused until the owner picks. Shown above the composer, with
 * the one action that ends it. */
export function ModelChoiceNotice({ botName, onChoose }: { botName: string; onChoose: () => void }) {
  return (
    <div className="w-full px-5" data-model-choice-needed>
      <div role="status" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline/60 bg-raised px-3 py-2 text-[13px] text-ink-secondary">
        <p className="min-w-0 flex-1 break-words">{t("chat.modelChoice.needed", { name: botName })}</p>
        <button type="button" onClick={onChoose} className="shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white">
          {t("chat.modelChoice.choose")}
        </button>
      </div>
    </div>
  );
}
