import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PHONE_READY } from "../../shared/phone-ready";
import { phoneInDevelopment } from "@/lib/phone-pairing";
import { PhoneInDevelopment } from "./PhoneInDevelopment";
import { ServerPairingCard } from "./ServerPairingCard";
import { SidebarPhoneButton } from "./SidebarPhoneButton";

describe("the phone while its app is not there yet", () => {
  it("says so in Settings and offers nothing to press", () => {
    const html = renderToStaticMarkup(createElement(PhoneInDevelopment));
    expect(html).toContain("In development");
    expect(html).not.toMatch(/<button|<a |<input|<svg[^>]*qr/i);
  });

  it("is one menu line that says so, and none where this window may not pair", () => {
    expect(phoneInDevelopment({ target: "server", subtitleKey: "sidebar.menu.connectPhone.server" })).toEqual([
      { id: "here", target: "server", subtitleKey: "sidebar.menu.connectPhone.inDevelopment" },
    ]);
    expect(phoneInDevelopment(null)).toEqual([]);
  });

  it.skipIf(PHONE_READY)("keeps pairing another computer or browser, without naming a phone", () => {
    const html = renderToStaticMarkup(createElement(ServerPairingCard, { initialSession: { kind: "loopback" } as never }));
    expect(html).toContain("Pair another computer or browser");
    expect(html).toContain("data-phone-pairing-action");
    expect(html).not.toMatch(/phone(?!-pairing)|Hattera app/i);
    expect(renderToStaticMarkup(createElement(SidebarPhoneButton, { density: "icons", onOpen: () => {} }))).toContain("In development");
  });
});
