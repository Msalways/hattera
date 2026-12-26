import { Box, Cloud, Sparkles, Globe, Monitor, Power } from "lucide-react";
import { browserFacts } from "@/lib/bot-capabilities";
import { placeOffered } from "@/lib/place";
import { busyBoatView } from "@/lib/local-computer";
import { approvalModeFor } from "../../../shared/approval-mode";
import { openPlaceAction, placeBlocked, placeFacts, placeHasIssue, placeViewFor, worksOnSimpleLabel } from "@/lib/place-view";
import { cloudRefusal, type PlaceActionId, type PlaceFacts, type PlaceView } from "../../../shared/place-view";
import { t } from "@/lib/i18n";
import { LocalizedPanelError, type Phase } from "./panel-types";
import type { NameSources } from "@/lib/model-name";
import type { ComputerPanelBase } from "./model";

export function computerPlaceOptions(panel: ComputerPanelBase, pool: NameSources["pool"]) {
  const { profileBot, boatState, bot, botCaps, canManageCloud, capabilities, cloudBackend, computerStatusCurrent, currentTeamComputer, dispatch, error, errorText, livePlace, liveTask, localDisabledReason, localSelectable, openVmSettings, phase, placeSeat, setLocalAutoWarningTarget, setRetry, startCloudComputer, state, turnOnBrowser, updateComputerSelection } = panel;
  // The six Works-on places, shared by the Advanced cards and the Simple grid
  // so both run exactly the same availability rules and selection actions.
  const managedPolicy = state.config?.managedPolicy;
  // While a turn holds this conversation's cloud computer: only one that is
  // really starting spins (busyBoatView).
  const busyBoat = busyBoatView(boatState, profileBot.busy === true);
  // The live cloud computer, as this panel last saw it for this conversation
  // (the bot's Works on, or a pin to it). Nothing starts it but the bot's
  // first computer call or the person's own Start it now / Wake it now.
  const cloudComputer: PlaceFacts["computer"] = !computerStatusCurrent || livePlace !== "cloud" || cloudBackend !== "box" ? undefined
    : phase === "starting" ? "starting"
      : phase === "busy-boat" ? (busyBoat.spinner ? "starting" : busyBoat.line === "computer.cloud.asleep" ? "asleep" : "none")
        : phase === "ready" ? "on"
          : boatState === "archived" || boatState === "stopped" ? "asleep" : undefined;
  /** One place's state, line and action (shared/place-view.ts). */
  const viewOf = (place: PlaceFacts["place"], refusal?: PlaceFacts["refusal"]): PlaceView => placeViewFor({
    ...placeFacts({
      bot, place, seat: placeSeat, config: state.config, instances: state.instances, pool,
      // This PC is ready when this app can pick it, or the server says the bot's engine can run commands here or computer control is set up (a shell that ran here used to read "Not ready").
      local: { ready: localSelectable || botCaps?.thisPc.shell.available === true || botCaps?.thisPc.control.ready === true, reason: localDisabledReason ?? t("computer.unavailableLocal") },
      localChecking: botCaps === null && !localSelectable,
      ...browserFacts(botCaps),
      ...(place === "cloud" ? { computer: cloudComputer } : {}),
      ...(place === "auto" && currentTeamComputer ? { teamComputer: currentTeamComputer.name } : {}),
    }),
    ...(refusal ? { refusal } : {}),
  });
  // A start this panel asked for and was refused (a plan limit, say) reads
  // as the same state a failed turn's row does, never the relay's words.
  const cloudRefused = bot.computer === "cloud" && cloudBackend === "box" && phase === "error" && error && !(error instanceof LocalizedPanelError)
    ? cloudRefusal({ message: errorText ?? "", status: Number((error as { status?: unknown }).status ?? 0) || undefined }, state.config?.box?.included === true)
    : undefined;
  const cloudView = viewOf("cloud", cloudRefused);
  const autoView = viewOf("auto");
  const placeOptions = ([
    [null, "vm.dest.auto", "computer.dest.autoDesc", Sparkles],
    ["cloud", "place.cloud", "computer.dest.cloudDesc", Cloud],
    ["vm", "vm.dest.vm", "computer.dest.vmDesc", Box],
    ["local", "vm.dest.local", "computer.dest.localDesc", Monitor],
    ["browser", "vm.dest.browser", "computer.dest.browserDesc", Globe],
    ["off", "vm.dest.off", "computer.dest.offDesc", Power],
  ] as const).filter(([mode]) => mode === null || mode === "off" || placeOffered(mode, state.config)).map(([mode, labelKey, descriptionKey, Icon]) => {
    const selected = mode === null ? !profileBot.computer : profileBot.computer === mode;
    // A place the enrolled organisation disallows is not offered.
    const managedKind = mode === "local" ? "thisComputer" : mode === "vm" ? "localVm" : mode === "cloud" ? (profileBot.cloudBackend === "vps" ? "vps" : "box") : null;
    const managedBy = managedPolicy && managedKind && !managedPolicy.computers[managedKind] ? t("policy.managedBy", { organization: managedPolicy.organizationName }) : undefined;
    // The card, the Simple tile and the chip read the same view: a place no
    // setting here can make work is not offered, and a place with a problem
    // names it in its few words, its line on hover.
    const view = mode === null ? autoView : mode === "cloud" ? cloudView : viewOf(mode);
    const disabled = Boolean(managedBy) || placeBlocked(view);
    const issue = !managedBy && placeHasIssue(view);
    const unavailableTitle = managedBy ?? (issue ? view.line : mode === "browser" ? t("computer.browserOnlyTitle") : undefined);
    return { mode, labelKey, descriptionKey, Icon, simpleLabel: worksOnSimpleLabel(mode ?? undefined, capabilities.host.platform), selected, managedBy, disabled, unavailableTitle, view, issue };
  });
  /** The Works on choice's own line and action, under the cards and the grid. */
  const worksOnView = placeOptions.find(({ selected }) => selected)?.view ?? autoView;
  /** A place's action from inside this panel: what the panel holds itself
   * (start, wake, try again, the browser switch, Local VM setup) runs here;
   * anything else opens where it is changed. */
  const runPlaceAction = (id: PlaceActionId) => {
    if (id === "start" || id === "wake") return startCloudComputer();
    if (id === "try-again") return setRetry((n) => n + 1);
    if (id === "turn-on-browser") return void turnOnBrowser();
    if (id === "open-vm-settings") return openVmSettings();
    openPlaceAction(id, { botId: profileBot.id, threadId: profileBot.threadId }, dispatch);
  };
  /** Whether this panel offers the action: not one it already is (watching,
   * the panel itself), and a start or wake only for this bot's own chosen
   * cloud computer while no turn holds it. */
  const panelOffers = (id: PlaceActionId | undefined): id is PlaceActionId => Boolean(id) && id !== "watch" && id !== "open-computer-panel"
    && ((id !== "start" && id !== "wake") || (canManageCloud && !profileBot.busy));
  const placeActionButton = (view: PlaceView, className = "mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover") =>
    view.action && panelOffers(view.action.id) ? (
      <button type="button" data-testid="place-action" onClick={() => runPlaceAction(view.action!.id)} className={className}>
        {view.action.label}
      </button>
    ) : null;
  const selectPlace = (mode: (typeof placeOptions)[number]["mode"]) => {
    if ((mode === null && profileBot.computer === undefined) || mode === profileBot.computer) return;
    if (mode === "local" && approvalModeFor(profileBot) === "auto") {
      setLocalAutoWarningTarget(bot.id);
    }
    // a browser-only bot must actually have its browser: flip
    // the per-bot switch on with the destination
    else if (mode === "browser") updateComputerSelection({ computer: mode, browser: true });
    else updateComputerSelection({ computer: mode });
  };
  // A pin that keeps this chat away from the grid's choice and will not move
  // with it: a person's, or one older than the server's record of who set
  // it. An auto pin moves with the next Works on change, one that matches
  // Works on changes nothing, and Off wins over any pin.
  const heldPin = liveTask?.surface && !liveTask.surfaceAuto && profileBot.computer !== "off"
    && liveTask.surface !== profileBot.computer ? liveTask.surface : undefined;


  const emptyState = {
    checking: t("computer.phase.checking"),
    starting: cloudBackend === "vps" ? t("computer.phase.starting") : cloudView.line,
    // A turn that has not used its cloud computer yet has not started one
    // (busyBoatView, read into the cloud computer's place view above).
    "busy-boat": cloudView.line,
    unconfigured: cloudView.line,
    "auto-unavailable": autoView.line,
    "team-boat": autoView.line,
    "show-ready-boat": t("computer.phase.showReadyBoat"),
    "show-sleeping-boat": t("computer.phase.showSleepingBoat"),
    "show-pending-boat": t("computer.phase.showPendingBoat"),
    "cloud-new": cloudView.line,
    "cloud-asleep": cloudView.line,
    "vps-unconfigured": t("computer.phase.vpsUnconfigured"),
    "vps-incompatible": t("computer.phase.vpsIncompatible"),
    "vps-stopped": t("computer.phase.vpsStopped"),
    "local-unavailable": localDisabledReason ?? t("computer.phase.localUnavailable"),
    "vm-unavailable": t("computer.phase.vmUnavailable"),
    browser: viewOf("browser").line,
    // Auto that found nothing to use here is not the same as Off: say what
    // Auto is waiting for, beside the Auto card it is selected on (P5).
    off: livePlace === "auto" ? t("computer.phase.autoNoScreen", { name: bot.name }) : viewOf("off").line,
    error: bot.computer === "cloud" && (cloudRefused || placeBlocked(cloudView)) ? cloudView.line : t("computer.phase.error"),
  } satisfies Record<Exclude<Phase, "ready" | "local" | "vm">, string>;
  return { busyBoat, cloudRefused, cloudView, autoView, placeOptions, worksOnView, placeActionButton, selectPlace, heldPin, emptyState };
}

export type PlaceOptions = ReturnType<typeof computerPlaceOptions>;
