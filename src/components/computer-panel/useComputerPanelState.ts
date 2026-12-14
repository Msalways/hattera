import { boatCapableEngine, cloudEngineOf } from "@/lib/remote-desktop";
import { canWorkOnCloud } from "../../../shared/cloud-computer";
import { useEffect, useRef, useState } from "react";
import { useBotCapabilities } from "@/lib/bot-capabilities";
import { api, type Bot } from "@/state/store";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useAndroidUsbDevices } from "../AndroidDevicePanel";
import { readComputerPanelView, writeComputerPanelView, type ComputerPanelView } from "@/lib/computer-panel-view";
import { panelErrorText, type VpsComputerStatus, type LocalVmStatus } from "./panel-types";
import type { ComputerSelection } from "./useComputerSelection";

export function useComputerPanelState(panel: { profileBot: Bot } & ComputerSelection) {
  const { profileBot, bot, computerSelectionPersisted, connectionKey, dispatch, livePlace, setAutoSurface, setPhase, state, threadPath } = panel;
  const [boatState, setBoatState] = useState<string | null>(null);
  const [polledFrame, setPolledFrame] = useState<{ png: string; mime: string } | null>(null);
  const [previewError, setPreviewError] = useState<Error | string | null>(null);
  const [previewRefreshing, setPreviewRefreshing] = useState(false);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [vmFrame, setVmFrame] = useState<string | null>(null);
  // The Local VM's interactive noVNC viewer (passworded, autoconnect). The
  // preview below is a periodic screenshot that swallows clicks — this URL is
  // the only way a person can actually drive the VM.
  const [vmViewerUrl, setVmViewerUrl] = useState<string | null>(null);
  const [vmStatus, setVmStatus] = useState<LocalVmStatus | null>(null);
  const [vpsStatus, setVpsStatus] = useState<VpsComputerStatus | null>(null);
  const [localFrame, setLocalFrame] = useState<string | null>(null);
  const [pending, setPending] = useState<
    "join" | "sleep" | "provision" | "vps-replace" | "vm-start" | "vm-create" | "vm-recreate" | "vm-delete" | null
  >(null);
  const [controlPending, setControlPending] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [error, setError] = useState<Error | string | null>(null);
  const errorText = panelErrorText(error);
  // Simple mode shows Computer | Browser | Data; Advanced adds Routines and
  // Android. A view stored by the other mode reads as the Computer tab
  // instead of an empty pane.
  const advanced = useAdvancedMode();
  const [storedPanelView, setPanelView] = useState<ComputerPanelView>(() => readComputerPanelView(bot.id));
  const requestedDataResult = state.dataResultFocus?.botId === bot.id ? state.dataResultFocus : undefined;
  const [dataRequest, setDataRequest] = useState<{ id: string; requestId: number }>();
  // Files is the right panel's Library tab now (UI-18): a stored Files view
  // reads as the Computer view in both modes.
  const panelView: ComputerPanelView = storedPanelView === "files"
    ? "computer"
    : !advanced && (storedPanelView === "routines" || storedPanelView === "android") ? "computer" : storedPanelView;
  const androidStatus = useAndroidUsbDevices();
  const androidConnected = androidStatus.devices.length > 0;
  // The server decides what this bot's turns get; this panel only shows it.
  const botCaps = useBotCapabilities(profileBot.id, profileBot.threadId,
    [profileBot.browser, profileBot.computer, profileBot.modelSelection.instanceId, state.config?.features?.browser, state.config?.browserEngine?.kind, state.config?.browserEngine?.installing].join("|"));
  const browserSwitchedOn = botCaps?.browser.available === true;
  const browserInstallable = state.config?.browserEngine?.installable === true;
  const browserEnabled = browserSwitchedOn || (botCaps?.browser.availableReason === "not-installed" && browserInstallable);
  // bumped when a Boat API key is saved inline, to re-run the spin-up flow
  const [retry, setRetry] = useState(0);
  // Auto is a server decision (including an existing Local VM). Do not guess
  // host-vs-cloud from desktop capabilities and show a different computer.
  useEffect(() => {
    if (livePlace !== "auto" || !computerSelectionPersisted) return;
    const controller = new AbortController();
    setAutoSurface(null);
    void api(threadPath("computer"), { signal: controller.signal }).then((status) => {
      if (controller.signal.aborted) return;
      const surface = status.surface;
      setAutoSurface({ key: connectionKey, surface:
        surface === "cloud" || surface === "vm" || surface === "local" || surface === "browser" || surface === "off"
          ? surface : undefined });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause : String(cause));
      setPhase("error");
    });
    return () => controller.abort();
  }, [connectionKey, livePlace, computerSelectionPersisted, threadPath, retry]);
  const vmReadinessAttempts = useRef(0);
  const vmActionController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (vmActionController.current?.signal.aborted) {
      vmActionController.current = null;
      setPending(null);
    }
    return () => { vmActionController.current?.abort(); };
  }, [bot.id, bot.threadId, bot.computer, panelView]);
  const selectedInstance = state.instances.find(
    (instance) => instance.instanceId === bot.modelSelection.instanceId,
  );
  const explicitPanelView = useRef(false);
  const selectPanelView = (view: ComputerPanelView) => {
    explicitPanelView.current = true;
    setPanelView(view);
    writeComputerPanelView(bot.id, view);
  };

  const previousPanelTarget = useRef<string | null>(null);
  // What the tab follows: the conversation and the place it works in. Not
  // the model (connectionKey carries it for the viewer's own reconnects; a
  // model change must leave the Data, Files or Routines tab alone) and not
  // Auto resolving its surface, which is why this holds the chosen place.
  const panelTargetKey = `${profileBot.id}:${profileBot.threadId}:${livePlace}:${profileBot.cloudBackend ?? "box"}`;
  useEffect(() => {
    // Restore a manually chosen tab on reopen. After a real thread/place
    // change, follow that target once; busy/tool events never steal the tab.
    const previous = previousPanelTarget.current;
    if (previous === panelTargetKey && (explicitPanelView.current || !(bot.computer === "browser" && browserEnabled))) return;
    if (previous !== panelTargetKey) explicitPanelView.current = false;
    previousPanelTarget.current = panelTargetKey;
    setPanelView(bot.computer === "browser" && browserEnabled ? "browser"
      : previous === null ? readComputerPanelView(bot.id) : "computer");
  }, [panelTargetKey, bot.id, bot.computer, browserEnabled]);

  useEffect(() => {
    if (!requestedDataResult || requestedDataResult.consumed) return;
    explicitPanelView.current = true;
    setDataRequest(requestedDataResult);
    setPanelView("data");
    writeComputerPanelView(bot.id, "data");
    dispatch({ type: "dataResultFocusConsumed", requestId: requestedDataResult.requestId });
  }, [bot.id, dispatch, requestedDataResult]);

  // Pause the screenshot poll while this bot's viewer is open; seed from the
  // live viewer so a remount/switch mid-session doesn't wrongly resume it.
  useEffect(() => {
    let alive = true;
    const dv = window.ogb?.desktopViewer;
    if (dv?.currentState) {
      void dv
        .currentState()
        .then((s) => {
          if (alive) setViewerOpen(s.open && s.contextId === bot.id);
        })
        .catch(() => {});
    }
    const off = dv?.onState((viewer) => {
      if (viewer.contextId === bot.id) setViewerOpen(viewer.open);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [bot.id]);

  useEffect(() => {
    // Simple mode keeps the Browser tab when the browser is off: it explains
    // how to turn it on instead of disappearing.
    if (!androidConnected && panelView === "android") {
      setPanelView("computer");
      writeComputerPanelView(bot.id, "computer");
    }
  }, [androidConnected, bot.id, panelView]);
  useEffect(() => {
    vmReadinessAttempts.current = 0;
  }, [bot.id, bot.computer]);
  const vmSupported = Boolean(
    selectedInstance?.snapshot.state === "available" &&
      selectedInstance.capabilities?.computerMcp,
  );
  // One rule for both cloud backends (shared/cloud-computer.ts).
  const cloudSupported = canWorkOnCloud(cloudEngineOf(selectedInstance));
  const botRoutines = state.routines
    .filter((routine) => routine.botId === bot.id)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
  const cloudRoutineReady = Boolean(
    state.config?.box.configured &&
      boatCapableEngine(state.instances, bot.modelSelection.instanceId)?.snapshot.state === "available",
  );
  const activeRoutineRun = state.routineRuns.find(
    (run) => run.botId === bot.id && ["queued", "running", "waiting"].includes(run.status),
  );
  return { boatState, setBoatState, polledFrame, setPolledFrame, previewError, setPreviewError, previewRefreshing, setPreviewRefreshing, previewRetry, setPreviewRetry, vmFrame, setVmFrame, vmViewerUrl, setVmViewerUrl, vmStatus, setVmStatus, vpsStatus, setVpsStatus, localFrame, setLocalFrame, pending, setPending, controlPending, setControlPending, viewerOpen, error, setError, errorText, advanced, dataRequest, panelView, androidStatus, androidConnected, botCaps, browserSwitchedOn, browserInstallable, browserEnabled, retry, setRetry, vmReadinessAttempts, vmActionController, selectedInstance, selectPanelView, vmSupported, cloudSupported, botRoutines, cloudRoutineReady, activeRoutineRun };
}

export type ComputerPanelState = ReturnType<typeof useComputerPanelState>;
