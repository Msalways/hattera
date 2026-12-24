// The first line of a fresh thread (SV-07): one quiet line naming the
// conversation it continues, which opens to the summary the bot carried over
// and a link back. Shown like the compaction line, even with tool steps off.
import { ArrowUpLeft, Layers } from "lucide-react";
import { useGetState, useStoreDispatch } from "@/state/app-store";
import { openThread, type Message } from "@/state/store";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { QUIET_LINE } from "../EventLine";

export function CarriedOverLine({ message, botName }: { message: Message; botName: string }) {
  const getState = useGetState();
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const from = message.carriedFrom;
  if (!from) return null;
  return (
    <details className="group/event w-full max-w-[600px] text-[13px]" data-carried-over={from.threadId}>
      <summary className={QUIET_LINE}>
        <Layers size={13} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0">{t("chat.carried.title", { title: from.title, name: botName })}</span>
      </summary>
      <div className="mb-1.5 ms-8 mt-1 flex flex-col gap-2 text-[12px] text-ink-secondary">
        <p>{t("chat.carried.hint", { name: botName })}</p>
        <p className="whitespace-pre-wrap break-words">{message.text}</p>
        <div>
          <button
            type="button"
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-control px-2.5 py-1 text-[12.5px] text-ink hover:bg-raised-hover"
            onClick={() => openThread(dispatch, { botId: from.botId, threadId: from.threadId }, getState(), showThreads)}
          >
            <ArrowUpLeft size={13} aria-hidden="true" />
            {t("chat.carried.open", { title: from.title })}
          </button>
        </div>
      </div>
    </details>
  );
}
