// "Shows in" on a bot's or room's menu (SV-10, UI-21): which side of the
// Personal / Code switch lists it. Three choices, the current one marked.
// Saved on the server (admin only), so the phone and other windows agree;
// the answer's bot or room frame updates this window.
import { Check } from "lucide-react";
import type { Dispatch } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { Action } from "@/state/store";
import { botRoutes } from "../../../shared/api/bots";
import { roomRoutes } from "../../../shared/api/rooms";
import { showsInOf, type ShowsIn } from "../../../shared/shows-in";

const CHOICES: ReadonlyArray<{ value: ShowsIn; label: "showsIn.both" | "showsIn.personal" | "showsIn.code" }> = [
  { value: "both", label: "showsIn.both" },
  { value: "personal", label: "showsIn.personal" },
  { value: "code", label: "showsIn.code" },
];

/** Save the tag and fold the server's answer in. */
export async function saveShowsIn(target: { kind: "bot" | "room"; id: string }, value: ShowsIn, dispatch: Dispatch<Action>): Promise<void> {
  try {
    if (target.kind === "bot") {
      const { bot } = await request(botRoutes.patch, { params: { botId: target.id }, body: { showsIn: value } });
      dispatch({ type: "botPatched", bot });
    } else {
      const { group } = await request(roomRoutes.patchGroup, { params: { groupId: target.id }, body: { showsIn: value } });
      dispatch({ type: "groupPatched", group });
    }
  } catch (cause) {
    dispatch({ type: "error", message: t("showsIn.saveError", { error: cause instanceof Error ? cause.message : String(cause) }) });
  }
}

export function ShowsInMenuItems({ target, current, dispatch, onDone }: {
  target: { kind: "bot" | "room"; id: string };
  current: { showsIn?: unknown };
  dispatch: Dispatch<Action>;
  onDone: () => void;
}) {
  const tag = showsInOf(current);
  return (
    <div role="group" aria-label={t("showsIn.title")} data-shows-in-menu={tag}>
      <div className="px-3.5 pb-0.5 pt-1 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">{t("showsIn.title")}</div>
      {CHOICES.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          role="menuitemradio"
          aria-checked={tag === value}
          data-shows-in={value}
          onClick={() => {
            onDone();
            if (tag !== value) void saveShowsIn(target, value, dispatch);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {tag === value && <Check size={15} className="text-accent-text" aria-hidden="true" />}
          </span>
          {t(label)}
        </button>
      ))}
    </div>
  );
}
