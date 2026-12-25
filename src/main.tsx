import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import {
  newAttemptId, previewBrowserSignIn, readSessionState, reasonWorthShowing, SERVICE_TRUST_REASON, signInWithBrowserGrant,
  takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
} from "./lib/session";
import { bootstrapBrand } from "./lib/brand";
import { applySkinChoice, followSystemScheme, readSkinChoice } from "./lib/skins";
import { applyFont, readFont } from "./lib/fonts";
import { trackKeyboardInset } from "./lib/keyboard-inset";
import { settleAdvancedModeDefault } from "./lib/interface-mode";
import { settleWorkModeDefault } from "./lib/work-mode";
import { BrowserSignInPage } from "./pair/BrowserSignInPage";
import { PairPage } from "./pair/PairPage";
import "./styles.css";

// Before the first paint, not inside a component: stamping the skin during
// render would show one frame of the default palette first. The brand (window
// title, accent) is fetched the same way so a white-labelled deployment never
// flashes the default name; it waits at most a moment and falls back silently.
// Simple vs Advanced is decided first: applySkin below writes omb-skin, which
// would otherwise make every fresh install look like an existing one.
settleAdvancedModeDefault();
settleWorkModeDefault();
if (!window.ogb?.platform) document.documentElement.dataset.browserBrand = "hattera";
applySkinChoice(readSkinChoice());
followSystemScheme();
applyFont(readFont());
// C11: an on-screen keyboard laid over the page (iOS) pads the app shell.
trackKeyboardInset();

// Browsers keep the current document when a new pairing link changes only its
// fragment. Re-enter bootstrap so a fresh link replaces an expired attempt.
// Credentials stay in the fragment until chooseRoot consumes them on reload.
window.addEventListener("hashchange", () => {
  if (location.pathname !== "/pair") return;
  const values = new URLSearchParams(location.hash.slice(1));
  if (values.has("code") || values.has("signin")) location.reload();
});

/** A pairing link lands on /pair. A remote browser without a session lands
 * there too, because every API call would otherwise fail with "pair this
 * device"; on the owner's own machine the server trusts loopback and this
 * check is a single fast request. */
async function chooseRoot(): Promise<React.ReactNode> {
  if (location.pathname === "/pair") {
    // The OMB Cloud page's "Use in your browser": whose Cloud it is, then one Continue.
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      if (!preview) return <PairPage initialCode={null} signInFailed />;
      if (preview.owner !== null) return <BrowserSignInPage credential={signIn} owner={preview.owner} />;
      // This computer's own link, made by the terminal that runs Hattera:
      // there is no one else's account to confirm, so it signs in at once.
      const signedIn = await signInWithBrowserGrant(signIn, newAttemptId());
      if (signedIn.ok) {
        location.replace("/");
        return null;
      }
      return <PairPage initialCode={null} signInFailed />;
    }
    return <PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />;
  }
  const session = await readSessionState();
  if (session.kind === "unauthenticated") return <PairPage initialCode={null} reason={reasonWorthShowing(session)} />;
  // A service-trust server answers this machine's requests without a session
  // but refuses to let it manage anything: sign in first, as a remote browser would.
  if (session.kind === "loopback" && session.trust === "service") return <PairPage initialCode={null} reason={SERVICE_TRUST_REASON} />;
  if (location.pathname === "/desktop-viewer") {
    const { DesktopViewer } = await import("./components/DesktopViewer");
    return <DesktopViewer />;
  }
  return <App />;
}

void Promise.all([bootstrapBrand(), chooseRoot()]).then(([, root]) => {
  createRoot(document.getElementById("root")!).render(<StrictMode>{root}</StrictMode>);
});
