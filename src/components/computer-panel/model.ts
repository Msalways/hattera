import type { Bot } from "@/state/store";
import type { useCaptionChrome } from "@/components/DesktopCapabilities";
import type { BrowserSwitch } from "./useBrowserSwitch";
import type { ComputerControls } from "./useComputerControl";
import type { ComputerPanelState } from "./useComputerPanelState";
import type { ComputerSelection } from "./useComputerSelection";
import type { ScreenPreview } from "./useScreenPreview";
import type { PlaceOptions } from "./place-options";

/** Everything the panel's hooks hold, read by the place options. */
export type ComputerPanelBase = {
  profileBot: Bot;
  onOpenVmWorkspace?: (botId: string) => void;
} & Pick<ReturnType<typeof useCaptionChrome>, "padClass" | "dragProps"> & ComputerSelection & ComputerPanelState & ScreenPreview & ComputerControls & BrowserSwitch;

/** What the panel's render pieces read: the hooks' values and the place options. */
export type ComputerPanelModel = ComputerPanelBase & PlaceOptions;
