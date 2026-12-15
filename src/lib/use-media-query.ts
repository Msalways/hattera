import { useSyncExternalStore } from "react";

/** Whether a CSS media query matches, kept live as the window resizes.
 * Server rendering and test environments without `matchMedia` report
 * `fallback`, so layout decisions degrade to the wide layout they name. */
export function useMediaQuery(query: string, fallback = false): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
      if (!media) return () => {};
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback),
    () => fallback,
  );
}

/** Two static side panels (bot settings beside the inspector or computer)
 * plus the sidebar leave no usable chat column on the default 1100px
 * window; from 2xl up they fit beside a readable conversation. */
export const TWO_SIDE_PANELS_FIT = "(min-width: 1536px)";

/** The full sidebar (up to 320px), a readable chat (~400px) and one side
 * panel (420–540px) need about this much; narrower, the sidebar folds to
 * its avatar rail while a panel is open. */
export const SIDEBAR_AND_PANEL_FIT = "(min-width: 1280px)";

/** Tailwind's md: from here the sidebar sits beside the content instead of
 * waiting behind the menu button as a drawer. */
export const SIDEBAR_INLINE = "(min-width: 768px)";

/** Tailwind's lg: from here the right panel is a column beside the chat;
 * narrower, it is a drawer (tablet) or a bottom sheet (phone) over it. */
export const RIGHT_PANEL_INLINE = "(min-width: 1024px)";

/** Below Tailwind's md: a phone-sized screen, where the right panel is a
 * bottom sheet and the Terminal tab says it is desktop-only. */
export const PHONE_SCREEN = "(max-width: 767.98px)";
