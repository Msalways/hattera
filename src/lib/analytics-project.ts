/** The PostHog project usage events go to, named when the app is built
 * (VITE_POSTHOG_KEY, a write-only public key). Hattera's own builds name none:
 * then nothing is loaded or sent, whatever was chosen in Settings before, and
 * Settings does not show the switch. */
export const analyticsProject = (): string | undefined => import.meta.env.VITE_POSTHOG_KEY || undefined;
