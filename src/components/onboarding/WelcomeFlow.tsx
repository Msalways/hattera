// The welcome flow (UI-53, artboard approved 2026-12-17): one card, three
// screens (the welcome, the AI providers, the first bot), each with Back,
// progress dots and "Step n of 3", and "Skip setup" in the corner. The
// guided tour is offered at the end, not started (F13). With the tour the
// person meets 6 screens before the first message, without it 3.
//
// No screen change waits on an animation. The old flow swapped beats inside
// a View Transition: the update ran only once the browser had captured the
// old frame, and a click that landed in between hit the old card and was
// lost (the swallowed click from the UI audit). A beat now changes in the
// same event as the click that asked for it; the new beat's content rises
// in with a CSS animation that never blocks input.
//
// Nothing here can brick the app: every beat is skippable, Escape skips the
// whole flow, and completion is written to the workspace config. A failed
// write still dismisses this visit, but may require retrying on the next launch.
//
// A hosted team workspace gets its own short set (a greeting, then the bot):
// its organisation assigns the models, and nothing there is installed on,
// granted to or paired with this computer.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { setEmailGateDone, track } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  beatsFor,
  finishPatch,
  skipPatch,
  nextBeat,
  previousBeat,
  WELCOME_CARD_WIDTH,
  type BeatId,
} from "@/lib/onboarding";
import { api, useStore, type Bot } from "@/state/store";
import { HelloBeat } from "./beats/HelloBeat";
import { MeetYourBotBeat } from "./beats/MeetYourBotBeat";
import { ProvidersBeat } from "./beats/ProvidersBeat";
import { QuietButton } from "./beats/shared";
import { ProgressDots } from "./ProgressDots";
import { useReturnFocusToMessageBox } from "@/lib/message-box-focus";

export function WelcomeFlow({
  bot,
  onDone,
  replay = false,
  initialBeat,
  embedded = false,
  hosted = false,
  onOpenProviders,
  onOpenOrganisation,
}: {
  /** The seeded bot the exit beat names; null when the roster is empty. */
  bot: Bot | null;
  /** How the flow ended: a skip ends every tour; a finish starts the guided
   * tour only when the person asked to be shown around. */
  onDone: (reason: "completed" | "skipped", options?: { tour: boolean }) => void;
  /** Replays skip nothing but are tracked separately. */
  replay?: boolean;
  /** Open on a given beat: the preview, and resuming after the providers
   * beat sent the person to Settings. */
  initialBeat?: BeatId;
  /** Preview only: fill the parent instead of the viewport. */
  embedded?: boolean;
  /** A hosted team workspace: the hosted beat set. */
  hosted?: boolean;
  /** The providers beat's "Add more providers" asks for Settings. */
  onOpenProviders?: () => void;
  /** The organisation row asks for Settings, Organisation. */
  onOpenOrganisation?: () => void;
}) {
  const { state, dispatch } = useStore();
  const beats = beatsFor({ hosted });
  const [beat, setBeat] = useState<BeatId>(() => (initialBeat && beats.includes(initialBeat) ? initialBeat : "hello"));
  const cardRef = useRef<HTMLDivElement>(null);
  const finishing = useRef(false);
  // finishing or skipping the welcome leaves the caret in the message box
  useReturnFocusToMessageBox(!embedded);

  useEffect(() => {
    track("onboarding_step", { step: beat, replay });
  }, [beat, replay]);

  const finish = useCallback(
    async (reason: "completed" | "skipped", tour = false) => {
      if (finishing.current) return;
      finishing.current = true;
      track("onboarding_completed", { reason, at: beat, replay, tour });
      // one release of the old browser-side gate, so a downgrade stays quiet
      setEmailGateDone("submitted");
      // A slow/offline server must not trap the user behind the welcome card.
      onDone(reason, { tour });
      const record = state.config?.onboarding;
      // a skip during a replay keeps the earlier outcome, as it always did
      const patch = reason === "skipped" ? (replay ? finishPatch(record, { replay, tour: false }) : skipPatch(record)) : finishPatch(record, { replay, tour });
      try {
        const config = await api("/api/config", { method: "PUT", body: JSON.stringify(patch), signal: AbortSignal.timeout(10_000) });
        dispatch({ type: "configStatus", config });
      } catch {
        // offline or a paired client without admin scope: the caller still
        // closes the tour; it comes back next launch, which is the honest state
      }
    },
    [beat, dispatch, onDone, replay, state.config?.onboarding],
  );

  const next = nextBeat(beats, beat);
  const previous = previousBeat(beats, beat);
  const advance = useCallback(() => {
    if (next) setBeat(next);
    else void finish("completed");
  }, [next, finish]);

  // Escape skips the flow; Tab stays inside the card.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      void finish("skipped");
      return;
    }
    if (event.key !== "Tab" || !cardRef.current) return;
    const focusable = Array.from(
      cardRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // Keyboard focus lands on the beat's first real control: an autofocused
  // input where there is one, else the primary button. Never the card
  // itself, which would draw the focus ring around the whole dialog, and
  // never "Skip setup", which is first in the DOM but last in intent.
  useEffect(() => {
    const card = cardRef.current;
    if (!card || card.contains(document.activeElement)) return;
    const target =
      card.querySelector<HTMLElement>("[autofocus], input, textarea, select") ??
      card.querySelector<HTMLElement>("[data-primary]:not([disabled])") ??
      card;
    target.focus({ preventScroll: true });
  }, [beat]);

  const beatProps = { onNext: advance, onSkip: advance };
  const current = beats.indexOf(beat) + 1;

  return (
    <div
      className={cn(
        "flex items-center justify-center bg-panel p-3 sm:p-8",
        embedded ? "relative h-full w-full" : "fixed inset-0 z-50",
      )}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("onboarding.dialog")}
        data-welcome-beat={beat}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="relative flex max-h-full w-full flex-col overflow-y-auto rounded-2xl border border-composer-ring bg-app p-5 sm:p-6 shadow-[0_8px_28px_-6px_rgba(0,0,0,0.12)] outline-none"
        style={{ maxWidth: WELCOME_CARD_WIDTH }}
      >
        {/* Above the screen's title row: that rises in an animation and would
            otherwise lie over the button and take the clicks. */}
        <QuietButton onClick={() => void finish("skipped")} className="absolute right-4 top-4 z-10">
          {t("onboarding.skipSetup")}
        </QuietButton>

        {/* keyed so a beat's rise-in plays once per visit, never on re-render */}
        <div key={beat} className="animate-rise flex min-h-0 flex-col">
          {beat === "hello" && <HelloBeat {...beatProps} hosted={hosted} />}
          {beat === "providers" && (
            <ProvidersBeat {...beatProps} hosted={hosted} onOpenProviders={onOpenProviders} onOpenOrganisation={onOpenOrganisation} />
          )}
          {beat === "bot" && <MeetYourBotBeat bot={bot} onFinish={(options) => void finish("completed", options.tour)} />}
        </div>

        <div className="mt-5 flex shrink-0 items-center justify-between">
          {previous ? (
            <QuietButton onClick={() => setBeat(previous)}>{t("onboarding.back")}</QuietButton>
          ) : (
            <span />
          )}
          <ProgressDots items={beats.map((id) => ({ id }))} index={current - 1} />
          <span className="text-[11px] text-ink-secondary" aria-live="polite">
            {t("onboarding.progress", { current, total: beats.length })}
          </span>
        </div>
      </div>
    </div>
  );
}
