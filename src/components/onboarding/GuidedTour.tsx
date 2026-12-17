// Runs the guided tour on the live interface (UI-53): one coach mark at a
// time, pointing at a real control, with Next and Skip tour on every step
// and Start chatting on the last. Clicking the pointed-at control counts as
// Next too; the click still reaches the control (the tour listens, it never
// stops the event). Every advance is written to the server's hint list
// first, so a reload lands on the same step.
import { useCallback, useEffect, useRef, useState } from "react";
import { currentStep, lastStep, stepNumber, TOUR_STEPS, withTourFinished, type TourStep } from "@/lib/guided-tour";
import { t } from "@/lib/i18n";
import type { MausState } from "@/lib/mascot";
import { hintSeenPatch, personWaiting, skipPatch } from "@/lib/onboarding";
import { sendKeyLabel, useSendKey } from "@/lib/send-key";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";
import { Spotlight } from "./Spotlight";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";

const STEP: Record<TourStep["id"], { copy: LocaleKey; mascot: MausState }> = {
  "tour.composer": { copy: "onboarding.tour.messageBox", mascot: "happy" },
  "tour.model": { copy: "onboarding.tour.chips", mascot: "curious" },
  "tour.done": { copy: "onboarding.tour.sidebar", mascot: "celebrate" },
};

function anchorOnScreen(anchor: string): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${anchor}"]`)).some((el) => el.getClientRects().length > 0);
}

export function GuidedTour() {
  const state = useAppSelector((store) => ({ bots: store.bots, config: store.config, groups: store.groups, selectedId: store.selectedId, tourOpen: store.tourOpen, welcomeOpen: store.welcomeOpen }), shallowEqual);
  const { dispatch } = useStoreActions();
  const record = state.config?.onboarding;
  const step = currentStep(record);
  const saving = useRef(false);
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const latestRecord = useRef(record);
  latestRecord.current = record;
  const closed = useRef(false);
  const [dismissed, setDismissed] = useState(false);
  const [failed, setFailed] = useState(false);
  const sendKey = useSendKey();
  // the step whose control is not on screen (a folded sidebar): its card
  // sits in the middle instead, so the tour never waits on a hidden target
  const [centered, setCentered] = useState<string | null>(null);

  useEffect(() => {
    if (!state.tourOpen) return;
    closed.current = false;
    setDismissed(false);
    setFailed(false);
  }, [state.tourOpen]);

  const save = useCallback(
    (finish: boolean, id?: TourStep["id"], skip = false) => {
      // A skip must follow an in-flight Next, not disappear behind its guard.
      const operation = pending.current.then(async () => {
        const patch = skip
          ? skipPatch(latestRecord.current)
          : finish
          ? { onboarding: { hintsSeen: withTourFinished(latestRecord.current) } }
          : id ? hintSeenPatch(latestRecord.current, id) : null;
        if (!patch) return;
        const config = await api("/api/config", { method: "PUT", body: JSON.stringify(patch), signal: AbortSignal.timeout(10_000) });
        latestRecord.current = config.onboarding;
        dispatch({ type: "configStatus", config });
      });
      pending.current = operation.catch(() => {});
      return operation;
    },
    [dispatch],
  );

  const advance = useCallback(() => {
    if (!step || saving.current || closed.current) return;
    saving.current = true;
    setFailed(false);
    void save(false, step.id).catch(() => setFailed(true)).finally(() => { saving.current = false; });
  }, [step, save]);

  const close = useCallback((skipped: boolean) => {
    if (closed.current) return;
    closed.current = true;
    setDismissed(true);
    void save(true, undefined, skipped).catch(() => {});
    dispatch({ type: "toggleTour", open: false });
  }, [save, dispatch]);
  // Start chatting ends this tour only; Skip ends every tour, as in the welcome flow.
  const finish = useCallback(() => close(false), [close]);
  const skip = useCallback(() => close(true), [close]);

  // A tip never sits over an approval or question waiting for the person:
  // it would cover the command. The tour holds its place and returns after.
  // The active conversation may be a room, whose cards live on the group.
  const conversation = state.groups?.find((g) => g.id === state.selectedId) ?? state.bots.find((b) => b.id === state.selectedId);
  const waiting = personWaiting(conversation?.messages);
  const active = !dismissed && Boolean(record?.completedAt) && !state.welcomeOpen && step !== null && !waiting;

  useEffect(() => {
    if (!active || !step) return;
    const timer = setTimeout(() => {
      if (!anchorOnScreen(step.anchor)) setCentered(step.id);
    }, 400);
    return () => clearTimeout(timer);
  }, [active, step]);

  // clicking the pointed-at control is as good as Next; the last step ends
  // only by its own button, so a click in the sidebar never closes the tour
  useEffect(() => {
    if (!active || !step || lastStep(step)) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(`[data-tour="${step.anchor}"]`)) advance();
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [active, step, advance]);

  if (!active || !step) return null;
  if (window.ogb?.remoteClient?.active === true) return null;

  const { current, total } = stepNumber(step);
  // the copy names the bot being talked to, as the artboard does
  const botName = (state.bots.find((b) => b.id === state.selectedId) ?? state.bots.find((b) => !b.hidden))?.name ?? "";
  const closing = lastStep(step);
  return (
    <Spotlight
      anchor={centered === step.id ? null : step.anchor}
      placement={step.placement}
      mascot={STEP[step.id].mascot}
      progress={t("onboarding.tour.position", { current, total })}
      primary={{ label: closing ? t("onboarding.tour.startChatting") : t("onboarding.tour.next"), onClick: closing ? finish : advance }}
      secondary={{ label: t("onboarding.tour.skip"), onClick: skip }}
      onDone={finish}
    >
      {t(STEP[step.id].copy, { name: botName, key: sendKeyLabel(sendKey) })}
      {failed && <p role="alert" className="mt-2 text-danger">{t("onboarding.tour.error")}</p>}
    </Spotlight>
  );
}

export { TOUR_STEPS };
