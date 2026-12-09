import { Loader2, Maximize2, Monitor, Power } from "lucide-react";
import { setAdvancedMode } from "@/lib/interface-mode";
import { CloudScreenPreview } from "../CloudScreenPreview";
import { t } from "@/lib/i18n";
import { panelErrorText } from "./panel-types";
import type { ComputerPanelModel } from "./model";

export function renderScreenPreview(panel: ComputerPanelModel) {
  const { advanced, autoView, bot, browserEnabled, busyBoat, canManageCloud, canManageVm, cloudBackend, cloudPreviewReady, cloudView, computerStatusCurrent, controlPending, currentTeamComputer, emptyState, frameSrc, isLinux, lastLiveAt, localMisses, openConnectionSettings, openDesktop, openVmSettings, pending, phase, placeActionButton, previewError, previewOpensDesktop, previewRefreshing, previewRetry, replaceVpsComputer, run, runVmAction, selectPanelView, setPolledFrame, setPreviewError, setPreviewRefreshing, setPreviewRetry, updateComputerSelection, vmStatus, vpsStatus } = panel;
  const vmResumable = phase === "vm-unavailable" && vmStatus?.resumable === true;
  return (
    <>
        <div className="mb-1.5 mt-2 flex items-center justify-between text-[13px] text-ink-secondary">
          <span>{t("computer.screenOf", { name: bot.name })}</span>
          {currentTeamComputer && <span className="text-[11px]">{autoView.short}</span>}
          {phase === "local" && <span className="text-[11px]">{t("computer.badge.local")}</span>}
          {phase === "vm" && <span className="text-[11px]">{t("vm.dest.vm")}</span>}
          {(phase === "show-ready-boat" || phase === "show-sleeping-boat" || phase === "show-pending-boat") && (
            <span className="text-[11px]">{t("computer.badge.autoBoat")}</span>
          )}
          {computerStatusCurrent && bot.computer === "cloud" && cloudBackend === "vps" && (phase === "ready" || phase === "starting") && <span className="text-[11px]">{t("computer.badge.vps")}</span>}
      </div>
      <div className="relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-xl bg-card">
        {cloudPreviewReady || (bot.computer === "cloud" && phase === "starting") ? (
          <CloudScreenPreview
            key={`${bot.id}:${bot.threadId}:${bot.computer}:${cloudBackend}`}
            src={frameSrc}
            name={bot.name}
            error={panelErrorText(previewError)}
            refreshing={previewRefreshing}
            retry={previewRetry}
            starting={phase === "starting"}
            opening={pending === "join"}
            disabled={controlPending}
            onOpen={() => void openDesktop()}
            onRetry={(discardFrame) => {
              lastLiveAt.current = 0;
              if (discardFrame) setPolledFrame(null);
              setPreviewError(null);
              setPreviewRefreshing(true);
              setPreviewRetry((n) => n + 1);
            }}
          />
        ) : frameSrc && previewOpensDesktop ? (
          <button
            type="button"
            onClick={() => void openDesktop()}
            disabled={controlPending || pending === "join"}
            className="group relative flex h-full w-full cursor-pointer items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-wait"
            aria-label={t("computer.openLiveDesktopAria", { name: bot.name })}
            title={t("computer.openLiveDesktop")}
          >
            <img
              src={frameSrc}
              alt={t("computer.screenOf", { name: bot.name })}
              className="h-full w-full object-contain transition group-hover:brightness-75 group-focus-visible:brightness-75"
            />
            <span className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-md bg-black/70 px-2 py-1 text-[11px] font-medium text-white opacity-80 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100">
              {pending === "join" ? <Loader2 size={12} className="animate-spin" /> : <Maximize2 size={12} />}
              {t("computer.open")}
            </span>
          </button>
        ) : frameSrc ? (
          <img
            src={frameSrc}
            alt={t("computer.screenOf", { name: bot.name })}
            className="h-full w-full object-contain"
            title={phase === "vm" ? t("computer.watchOnly") : undefined}
          />
        ) : (
          <div className="flex flex-col items-center gap-2 px-6 text-center text-ink-secondary">
            {phase === "checking" || phase === "starting" || (phase === "busy-boat" && busyBoat.spinner) || phase === "vm" || (phase === "local" && !isLinux) ? (
              <Loader2 size={18} className="animate-spin" />
            ) : phase === "off" ? (
              <Power size={22} />
            ) : (
              <Monitor size={22} />
            )}
            <span className="text-[12px]">
              {currentTeamComputer
                ? autoView.line
                : cloudPreviewReady
                ? t("computer.waitingFrame")
                : phase === "ready"
                  ? t("computer.autoChooseCloudOpen")
                : phase === "vm"
                  ? t("computer.capturingVm")
                : phase === "local"
                  ? isLinux
                    ? t("computer.linuxReady")
                    : localMisses >= 3
                    ? t("computer.needsScreenPerm")
                    : t("computer.capturingLocal")
                  : vmResumable
                    ? t(pending === "vm-start" ? "vm.setup.starting" : "computer.phase.vmStopped")
                    : emptyState[phase]}
            </span>
            {currentTeamComputer && placeActionButton(autoView)}
            {bot.computer === "cloud" && (phase === "unconfigured" || phase === "error") && cloudView.action?.id !== "add-boat-key" && placeActionButton(cloudView)}
            {phase === "local" && !isLinux && localMisses >= 3 && (
              <button
                onClick={() => window.ogb?.permOpenSettings?.("screen")}
                className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
              >
                {t("computer.openSettings")}
              </button>
            )}
            {phase === "browser" && browserEnabled && (
              <button
                onClick={() => selectPanelView("browser")}
                className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
              >
                {t("computer.openBrowserTab")}
              </button>
            )}
            {(phase === "show-ready-boat" || phase === "show-sleeping-boat" || phase === "show-pending-boat") && (
              <button
                type="button"
                onClick={() => updateComputerSelection({ computer: "cloud" })}
                className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
              >
                {phase === "show-sleeping-boat"
                  ? t("computer.chooseCloudWake")
                  : phase === "show-ready-boat"
                    ? t("computer.chooseCloudOpen")
                    : t("computer.chooseCloudManage")}
              </button>
            )}
            {pending === null && (phase === "cloud-new" || phase === "cloud-asleep") && placeActionButton(cloudView)}
            {vmResumable && pending !== "vm-start" && (
              <p className="text-[12px]">{t(vmStatus?.stop_reason === "idle" ? "vm.stopped.idle" : "vm.stopped.detail")}</p>
            )}
            {phase === "vm-unavailable" && (
              canManageVm && vmResumable && vmStatus.mode !== "pool" ? (
                <button
                  onClick={() => void runVmAction("vm-start")}
                  disabled={pending !== null}
                  aria-busy={pending === "vm-start"}
                  className="mt-1 flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                >
                  {pending === "vm-start" && <Loader2 size={13} className="animate-spin" />}
                  {t(pending === "vm-start" ? "vm.setup.starting" : "vm.setup.start")}
                </button>
              ) : canManageVm && vmStatus?.mode === "per-bot" && vmStatus.image && vmStatus.create_supported ? (
                <button
                  onClick={() => void runVmAction(vmStatus.container === "missing" ? "vm-create" : "vm-recreate")}
                  disabled={pending !== null}
                  className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                >
                  {(pending === "vm-create" || pending === "vm-recreate") && (
                    <Loader2 size={13} className="mr-1.5 inline animate-spin" />
                  )}
                  {vmStatus.container === "missing"
                    ? t("computer.createVm", { name: bot.name })
                    : t("computer.replaceVm", { name: bot.name })}
                </button>
              ) : (
                <button
                  onClick={openVmSettings}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {t("computer.openVmSetup")}
                </button>
              )
            )}
            {!advanced && computerStatusCurrent && (phase === "vps-unconfigured" || phase === "vps-stopped" || phase === "vps-incompatible") && (
              <>
                <p className="text-[12px]">{t("computer.simple.needsSetup", { name: bot.name })}</p>
                <button
                  type="button"
                  onClick={() => setAdvancedMode(true)}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {t("computer.simple.showAdvanced")}
                </button>
              </>
            )}
            {advanced && computerStatusCurrent && (phase === "vps-unconfigured" || phase === "vps-stopped") && (
              <button
                onClick={openConnectionSettings}
                className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
              >
                {t("computer.openVpsSettings")}
              </button>
            )}
            {advanced && computerStatusCurrent && (phase === "vps-stopped" || (phase === "vps-unconfigured" && vpsStatus?.configured)) &&
              canManageCloud && (
              <button
                onClick={() => run("provision")}
                disabled={pending === "provision"}
                className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                {pending === "provision" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                {phase === "vps-stopped" ? t("computer.startVps") : t("computer.prepareVps")}
              </button>
            )}
            {advanced && computerStatusCurrent && phase === "vps-incompatible" && vpsStatus?.managed &&
              canManageCloud && (
              <button
                onClick={() => void replaceVpsComputer()}
                disabled={pending === "vps-replace"}
                className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
              >
                {pending === "vps-replace" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                {t("computer.replaceVps")}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
