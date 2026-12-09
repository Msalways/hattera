import { Columns2, Hand, Loader2, Maximize2, Monitor, Moon, Power } from "lucide-react";
import { ApiKeyRow } from "../ApiKeys";
import { LocalScreenPreview } from "../LocalScreenPreview";
import { LinuxLocalControl } from "../LinuxLocalControl";
import { MacLocalControl } from "../MacLocalControl";
import { t } from "@/lib/i18n";
import type { ComputerPanelModel } from "./model";

export function renderComputerActions(panel: ComputerPanelModel) {
  const { profileBot, advanced, boatState, bot, canManageCloud, canManageVm, cloudBackend, cloudPreviewReady, cloudRefused, cloudView, computerStatusCurrent, control, controlAction, controlPending, currentTeamComputer, errorText, onOpenVmWorkspace, openConnectionSettings, openDesktop, pending, phase, run, runVmAction, setRetry, vmStatus, vmViewerUrl } = panel;

  return (
    <>
      {errorText && !cloudRefused && (
        <div className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {errorText}
        </div>
      )}
      {/* "Needs a Boat key": the key row is the action, right here. */}
      {phase === "unconfigured" && cloudView.action?.id === "add-boat-key" && (
        <div className="mt-3 rounded-xl bg-card p-4">
          <ApiKeyRow
            section="box"
            onSaved={(configured) => configured && setRetry((n) => n + 1)}
          />
        </div>
      )}
      {advanced && phase === "vps-unconfigured" && (
        <div className="mt-3 rounded-xl bg-card p-4">
          <div className="mb-3 text-[13px] text-ink-secondary">
            {t("computer.vpsAliasHint")}
          </div>
          <button
            onClick={openConnectionSettings}
            className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover"
          >
            {t("computer.openVpsSettings")}
          </button>
        </div>
      )}

      {advanced &&
        phase === "vm" &&
        vmStatus?.mode === "per-bot" &&
        window.ogb?.desktopWorkspace &&
        onOpenVmWorkspace && (
          <button
            type="button"
            onClick={() => onOpenVmWorkspace(bot.id)}
            disabled={pending !== null}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-accent/30 bg-accent/10 py-2 text-[13px] font-medium text-ink hover:bg-accent/15 disabled:opacity-50"
            title={t("computer.twoDesktopsTitle")}
          >
            <Columns2 size={14} />
            {t("computer.twoDesktops")}
          </button>
        )}

      {/* Who is driving — take the wheel / hand it back */}
      {(cloudPreviewReady || phase === "vm" || currentTeamComputer) && control.helpReason && !control.held && (
        <div className="mt-3 rounded-xl border border-warning/25 bg-warning/10 p-4">
          <div className="text-[13px] leading-relaxed text-warning">
            <b>{bot.name}</b> {t("computer.askedHands")} {control.helpReason}
          </div>
          <div className="mt-2 flex gap-2">
            <button
              onClick={() =>
                phase === "vm" || cloudPreviewReady ? void openDesktop() : controlAction("take")
              }
              disabled={controlPending || pending === "join"}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
              {t("computer.takeControl")}
            </button>
            <button
              onClick={() => controlAction("dismiss-help")}
              disabled={controlPending}
              className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
            >
              {t("computer.dismiss")}
            </button>
          </div>
        </div>
      )}
      {(cloudPreviewReady || phase === "vm" || currentTeamComputer) && control.held && (
        <div className="mt-3 rounded-xl border border-accent/25 bg-accent/10 p-4">
          <div className="text-[13px] leading-relaxed text-ink">
            {t("computer.youHaveWheel")}
            {/* Simple mode names its own button: Full screen, not Open live desktop. */}
            {cloudPreviewReady && ` ${t(advanced ? "computer.useOpenDesktop" : "computer.simple.useFullScreen")}`}
            {phase === "vm" && ` ${t(advanced ? "computer.useOpenDesktopVm" : "computer.simple.useFullScreenVm")}`}
          </div>
          <button
            onClick={() => {
              controlAction("release");
              void window.ogb?.desktopViewer?.close(bot.id);
            }}
            disabled={controlPending}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
          >
            <Hand size={14} />
            {t("computer.handBack")}
          </button>
        </div>
      )}
      {advanced && phase === "vm" && vmViewerUrl && control.held && (
        <button
          onClick={() => void openDesktop()}
          disabled={pending === "join"}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
          title={t("computer.openVmDesktopTitle")}
        >
          {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Monitor size={14} />}
          {t("computer.openLiveDesktop")}
        </button>
      )}
      {advanced && phase === "vm" && !control.held && !control.helpReason && (
        <button
          onClick={() => void openDesktop()}
          disabled={controlPending || pending === "join" || !vmViewerUrl}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
          title={t("computer.takeControlVmTitle")}
        >
          {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
          {t("computer.takeControl")}
        </button>
      )}
      {advanced && canManageVm && phase === "vm" && vmStatus?.mode === "per-bot" && (
        <button
          onClick={() => void runVmAction("vm-delete")}
          disabled={pending !== null || profileBot.busy}
          className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-danger/30 py-2 text-[13px] text-danger hover:bg-danger/10 disabled:opacity-50"
          title={profileBot.busy ? t("computer.deleteVmBlocked") : t("computer.deleteVmTitle", { name: bot.name })}
        >
          {pending === "vm-delete" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
          {t("computer.deleteVm")}
        </button>
      )}
      {/* Simple mode: one row under the screen — Take control, Full screen, Sleep. */}
      {!advanced && (cloudPreviewReady || phase === "vm") && (
        <div className="mt-3 flex gap-2" data-testid="computer-actions">
          {!control.held && !control.helpReason && (
            <button
              type="button"
              onClick={() => void openDesktop()}
              disabled={controlPending || pending === "join" || (phase === "vm" && !vmViewerUrl)}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50"
              title={phase === "vm" ? t("computer.takeControlVmTitle") : t("computer.takeControlTitle")}
            >
              {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
              {t("computer.takeControl")}
            </button>
          )}
          <button
            type="button"
            onClick={() => void openDesktop()}
            disabled={pending === "join" || (!control.held && controlPending) || (phase === "vm" && !vmViewerUrl)}
            className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
            title={t("computer.openLiveDesktop")}
          >
            <Maximize2 size={14} />
            {t("computer.fullScreen")}
          </button>
          {cloudPreviewReady && canManageCloud && (cloudBackend === "vps" || boatState !== "archived") && (
            <button
              type="button"
              onClick={() => run("sleep")}
              // the server refuses sleep while a turn owns the boat (409)
              disabled={pending === "sleep" || profileBot.busy}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              title={t("computer.sleepTitle")}
            >
              {pending === "sleep" ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
              {t("vm.cloud.sleep")}
            </button>
          )}
        </div>
      )}
      {/* Cloud-only actions */}
      {advanced && cloudPreviewReady && (
        <div className="mt-3 flex gap-2">
          {!control.held && !control.helpReason && (
            <button
              onClick={() =>
                void openDesktop()
              }
              disabled={controlPending || pending === "join"}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              title={t("computer.takeControlTitle")}
            >
              {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
              {t("computer.takeControl")}
            </button>
          )}
          {control.held && (
            <button
              onClick={() => void openDesktop()}
              disabled={pending === "join"}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
            >
              {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Monitor size={14} />}
              {t("computer.openLiveDesktop")}
            </button>
          )}
          {canManageCloud && (cloudBackend === "vps" || boatState !== "archived") && (
            <button
              onClick={() => run("sleep")}
              // the server refuses sleep while a turn owns the boat (409)
              disabled={pending === "sleep" || profileBot.busy}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              title={t("computer.sleepTitle")}
            >
              {pending === "sleep" ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
              {t("vm.cloud.sleep")}
            </button>
          )}
        </div>
      )}

      {phase !== "team-boat" && (bot.computer !== undefined || computerStatusCurrent) && <>
        <LocalScreenPreview />
        <LinuxLocalControl />
        <MacLocalControl />
      </>}
    </>
  );
}
