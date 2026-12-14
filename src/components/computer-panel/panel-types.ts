import { z } from "zod";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

/** Keep local failure copy translatable while it remains in panel state. */
export class LocalizedPanelError extends Error {
  constructor(
    readonly key: LocaleKey,
    readonly problem?: string | null,
    readonly fallbackKey?: LocaleKey,
  ) {
    super(key);
  }
}

export function panelErrorText(error: Error | string | null): string | null {
  if (error instanceof LocalizedPanelError) {
    return t(error.key, error.fallbackKey ? { problem: error.problem ?? t(error.fallbackKey) } : undefined);
  }
  return error instanceof Error ? error.message : error;
}

export interface VpsComputerStatus {
  configured: boolean;
  imageMatches: boolean;
  managed: boolean;
  container: "running" | "stopped" | "missing";
  ready: boolean;
  problem: string | null;
}

export type Phase =
  | "checking"
  | "unconfigured"
  | "starting"
  | "busy-boat"
  | "ready"
  | "vm"
  | "vm-unavailable"
  | "vps-unconfigured"
  | "vps-incompatible"
  | "vps-stopped"
  | "local"
  | "local-unavailable"
  | "auto-unavailable"
  | "team-boat"
  | "show-ready-boat"
  | "show-sleeping-boat"
  | "show-pending-boat"
  | "cloud-new"
  | "cloud-asleep"
  | "browser"
  | "off"
  | "error";

export interface LocalVmStatus {
  /** Optional: a hosted server can lag behind this app. */
  resumable?: boolean;
  stop_reason?: "idle" | null;
  mode: "shared" | "per-bot" | "pool";
  max_instances: number;
  image: boolean;
  create_supported: boolean;
  container: "running" | "stopped" | "missing";
  imageMatches: boolean;
  managed: boolean;
  network: "loopback" | "unsafe" | "unknown";
  security: "hardened" | "unsafe" | "unknown";
  persistence: "durable" | "unsafe" | "unknown";
  desktopReady: boolean;
  ready: boolean;
  problem: string | null;
  viewer_url: string;
}

export const computerControlSnapshotSchema = z.object({
  held: z.boolean().optional().default(false),
  helpReason: z.string().nullable().optional().default(null),
}).passthrough();

// The right panel's width (UI-11): 380 to 680, remembered per device. The
// panel used to be the Computer panel alone, up to 960 wide under its own
// key; a width stored there is carried over, clamped, until one is stored here.
export const PANEL_WIDTH_KEY = "omb-right-panel-width";
const LEGACY_PANEL_WIDTH_KEY = "omb-computer-panel-width";
export const PANEL_MIN_WIDTH = 380;
export const PANEL_MAX_WIDTH = 680;
export const PANEL_DEFAULT_WIDTH = 420;
export const PANEL_RESIZE_STEP = 40;

export function clampPanelWidth(width: number): number {
  return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, width));
}

export function readPanelWidth(): number {
  try {
    for (const key of [PANEL_WIDTH_KEY, LEGACY_PANEL_WIDTH_KEY]) {
      const raw = localStorage.getItem(key);
      const stored = Number(raw);
      if (raw !== null && raw !== "" && Number.isFinite(stored) && stored > 0) return clampPanelWidth(stored);
    }
  } catch {
    /* storage blocked — default width */
  }
  return PANEL_DEFAULT_WIDTH;
}
