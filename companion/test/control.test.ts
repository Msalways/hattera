// The control plane's own front door.
//
// This server binds loopback and serves the pairing page, which makes it feel
// unreachable from outside. It is not: a browser on the victim's machine is
// inside that boundary, and any page on the internet can aim a form at it.
// These tests pin the rule that keeps that from mattering.
import { type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createControlServer, hostCandidates, originIsLoopback } from "../src/control.ts";
import { DeviceRegistry } from "../src/devices.ts";
import { DATA_DIR } from "../src/state.ts";
import { callHandler, sendTarget, UNPARSABLE_TARGETS } from "../../server/testing/raw-target.ts";

let control: Server;
let port = 0;
let devices: DeviceRegistry;
let connectedDeviceIds: string[] = [];
let disconnectedDeviceIds: string[] = [];
let revokedDeviceIds: string[] = [];
let tailscaleRefreshes = 0;
let completedTailscaleRefreshes = 0;

const ask = async (
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: any }> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
};

beforeAll(async () => {
  devices = new DeviceRegistry();
  let hostedUrl: string | null = null;
  control = createControlServer({
    devices,
    companionPort: 8810,
    secretPublicKey: () => "BIPBQ12_dWnF1DZLsTZO3Vg0NGjds5-jp9h3jhjr2To7bJelczS0LM82rfXV68PmSJhz2ePosj3fL974XckCpDU",
    hostedUrl: () => hostedUrl,
    setHostedUrl: (next) => {
      hostedUrl = next;
    },
    discovery: () => ({ advertising: false, name: "Test computer" }),
    connectedDeviceIds: () => connectedDeviceIds,
    disconnectDevice: (deviceId) => {
      disconnectedDeviceIds.push(deviceId);
      connectedDeviceIds = connectedDeviceIds.filter((connectedId) => connectedId !== deviceId);
    },
    revoked: (deviceId) => {
      revokedDeviceIds.push(deviceId);
    },
    refreshTailscale: async () => {
      tailscaleRefreshes += 1;
      await Promise.resolve();
      completedTailscaleRefreshes += 1;
    },
  });
  port = await new Promise<number>((resolve) =>
    control.listen(0, "127.0.0.1", () => resolve((control.address() as { port: number }).port)),
  );
});

afterAll(async () => {
  await new Promise<void>((resolve) => control.close(() => resolve()));
});

describe("origins the control server will change state for", () => {
  it("controls cloud desktop access per paired device", async () => {
    const { code } = devices.openPairing();
    const paired = devices.redeem(code, "iPhone");
    if ("error" in paired) throw new Error(paired.error);

    expect(paired.device.cloudDesktopAccess).toBe(false);
    disconnectedDeviceIds = [];
    expect((await ask("POST", `/devices/${paired.device.id}/cloud-desktop`)).status).toBe(200);
    expect(devices.authenticate(paired.token)?.cloudDesktopAccess).toBe(true);
    expect(disconnectedDeviceIds).toEqual([paired.device.id]);
    disconnectedDeviceIds = [];
    expect((await ask("DELETE", `/devices/${paired.device.id}/cloud-desktop`)).status).toBe(200);
    expect(devices.authenticate(paired.token)?.cloudDesktopAccess).toBe(false);
    expect(disconnectedDeviceIds).toEqual([paired.device.id]);
    expect((await ask("POST", "/devices/missing/cloud-desktop")).status).toBe(404);
  });

  it("reports a permission write failure without dropping the control server", async () => {
    const [device] = devices.list();
    const writable = devices as unknown as { persist: () => void };
    const persist = writable.persist;
    writable.persist = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    try {
      const failed = await ask("POST", `/devices/${device.id}/cloud-desktop`);
      expect(failed).toEqual({
        status: 500,
        body: { error: "could not save cloud desktop access" },
      });
      expect(devices.list().find((candidate) => candidate.id === device.id)?.cloudDesktopAccess).toBe(false);
      expect((await ask("GET", "/state")).status).toBe(200);
    } finally {
      writable.persist = persist;
    }
  });

  it("refuses a state change from a foreign page", async () => {
    // The attack this exists for: a form POST needs no preflight, and the
    // Host header on it is the loopback one this server already approves.
    // Same-origin policy hides the reply, so the code is never read — but a
    // pairing window opens on the victim's screen regardless.
    const { status, body } = await ask("POST", "/pairing", { origin: "https://evil.example" });
    expect(status).toBe(403);
    expect(body.error).toContain("cross-origin");
    // and it did not happen anyway
    expect((await ask("GET", "/state")).body.pairing).toBeNull();
  });

  it("refuses an opaque origin", async () => {
    // A sandboxed iframe and a file:// page both send the literal string
    // "null". Treating that as absent would hand the hole straight back.
    expect((await ask("POST", "/pairing", { origin: "null" })).status).toBe(403);
    expect((await ask("DELETE", "/pairing", { origin: "null" })).status).toBe(403);
  });

  it("allows the page it serves, and no other loopback origin", async () => {
    // Exactly this server's origin, not merely a loopback one. The page below
    // is served from here and its writes carry this authority, so nothing is
    // lost by narrowing — while a loopback origin on another port is another
    // program's page, which has no more business opening a pairing window
    // than a page on the internet does.
    const { status } = await ask("POST", "/pairing", { origin: `http://127.0.0.1:${port}` });
    expect(status).toBe(201);
    expect((await ask("GET", "/state")).body.pairing).not.toBeNull();
    await ask("DELETE", "/pairing", { origin: `http://127.0.0.1:${port}` });

    // A different loopback port is a different origin. So is the same port
    // under a name that resolves to the same address: `Host` here is
    // `127.0.0.1:<port>` — what the request was addressed to — and the match
    // is on the string, because the alternative is a resolver in a CSRF check.
    expect((await ask("POST", "/pairing", { origin: `http://127.0.0.1:${port + 1}` })).status).toBe(403);
    expect((await ask("POST", "/pairing", { origin: `http://localhost:${port}` })).status).toBe(403);
    expect((await ask("GET", "/state")).body.pairing).toBeNull();
  });

  it("allows a client that sends no origin at all", async () => {
    // The Electron main process, which is not a browser and is the normal
    // desktop path. A CSRF check aimed at it would break the toggle.
    expect((await ask("POST", "/pairing")).status).toBe(201);
    await ask("DELETE", "/pairing");
  });

  it("refreshes Tailscale before returning state without opening pairing", async () => {
    const before = tailscaleRefreshes;
    const refreshed = await ask("POST", "/tailscale/refresh");

    expect(refreshed.status).toBe(200);
    expect(tailscaleRefreshes).toBe(before + 1);
    expect(completedTailscaleRefreshes).toBe(tailscaleRefreshes);
    expect(refreshed.body.pairing).toBeNull();
  });

  it("refuses a Tailscale refresh from a foreign page", async () => {
    const before = tailscaleRefreshes;
    expect((await ask("POST", "/tailscale/refresh", { origin: "https://evil.example" })).status).toBe(403);
    expect(tailscaleRefreshes).toBe(before);
  });

  it("does not let a stale conditional close cancel a replacement code", async () => {
    const first = await ask("POST", "/pairing");
    const second = await ask("POST", "/pairing");

    await ask("DELETE", `/pairing?expectedToken=${encodeURIComponent(first.body.pairing.token)}`);
    expect((await ask("GET", "/state")).body.pairing.token).toBe(second.body.pairing.token);
    await ask("DELETE", `/pairing?expectedToken=${encodeURIComponent(second.body.pairing.token)}`);
    expect((await ask("GET", "/state")).body.pairing).toBeNull();
  });

  it("refuses a foreign origin on a safe method too", async () => {
    // This line used to expect 200, on the argument that a GET changes
    // nothing and the same-origin policy already hides the reply. The
    // stricter rule won the reconciliation, and it is the right one twice
    // over. Nothing legitimate reads this API cross-origin at all — the only
    // browser client is the page this server serves itself — so allowing it
    // buys nothing. And a check that has to decide which methods are "safe"
    // is a check with a list in it, which is a list that goes stale: the day
    // a read is added that leaks something (a pairing code, an address, the
    // device list) the exemption is already in place and nobody revisits it.
    // So: any cross-origin request, any method, is refused.
    const { status, body } = await ask("GET", "/state", { origin: "https://evil.example" });
    expect(status).toBe(403);
    expect(body.error).toContain("cross-origin");
  });
});

describe("hostCandidates", () => {
  it("orders by reachability: tailnet name, then LAN, then the mDNS name last", () => {
    // 100.121.5.6 is the bare tailnet address: excluded outright, because iOS
    // refuses plain HTTP to 100.64/10 and a candidate that can never succeed
    // only slows the walk down. The synthetic mDNS name is last — it resolves
    // only while the sidecar runs.
    const hosts = hostCandidates(["100.121.5.6", "192.168.1.42", "10.0.0.7"], "macbook.tail1234.ts.net");
    expect(hosts.slice(0, 3)).toEqual(["macbook.tail1234.ts.net", "192.168.1.42", "10.0.0.7"]);
    expect(hosts.at(-1)).toMatch(/^openmausbot-[0-9a-f]{8}\.local$/);
    expect(hosts).not.toContain("100.121.5.6");
  });

  it("skips the tailnet name when Tailscale is not part of the picture", () => {
    // A MagicDNS name left over from a cached read is only dialable while a
    // tailnet address exists; without one it would be a dead first candidate.
    expect(hostCandidates(["192.168.1.42"], "stale.tail1234.ts.net")[0]).toBe("192.168.1.42");
    expect(hostCandidates(["100.121.5.6", "192.168.1.42"], null)[0]).toBe("192.168.1.42");
  });

  it("is what /state hands the pairing panel", async () => {
    const { status, body } = await ask("GET", "/state");
    expect(status).toBe(200);
    expect(Array.isArray(body.hosts)).toBe(true);
    expect(Array.isArray(body.endpoints)).toBe(true);
    expect(body.secretPublicKey).toBe("BIPBQ12_dWnF1DZLsTZO3Vg0NGjds5-jp9h3jhjr2To7bJelczS0LM82rfXV68PmSJhz2ePosj3fL974XckCpDU");
    // Whatever this machine's interfaces are, the mDNS fallback is always
    // present and always last.
    expect(body.hosts.at(-1)).toMatch(/^openmausbot-[0-9a-f]{8}\.local$/);
    expect(body.endpoints.at(-1)).toMatchObject({ kind: "bonjour", priority: 300 });
    expect(body.endpoints.at(-1).url).toMatch(/^http:\/\/openmausbot-[0-9a-f]{8}\.local:8810$/);
  });

  it("reports only the device ids backed by live authenticated streams", async () => {
    connectedDeviceIds = ["phone-live"];
    try {
      expect((await ask("GET", "/state")).body.connectedDeviceIds).toEqual(["phone-live"]);
    } finally {
      connectedDeviceIds = [];
    }
  });

  it("disconnects streams only after a device is successfully revoked", async () => {
    const { code } = devices.openPairing();
    const paired = devices.redeem(code, "Revoked phone");
    if ("error" in paired) throw new Error(paired.error);
    disconnectedDeviceIds = [];
    connectedDeviceIds = [paired.device.id];

    expect((await ask("DELETE", "/devices/missing-device")).status).toBe(404);
    expect(disconnectedDeviceIds).toEqual([]);
    expect(connectedDeviceIds).toEqual([paired.device.id]);

    const revoked = await ask("DELETE", `/devices/${paired.device.id}`);
    expect(revoked.status).toBe(200);
    expect(disconnectedDeviceIds).toEqual([paired.device.id]);
    expect(revoked.body.connectedDeviceIds).toEqual([]);
  });

  // A phone's requests reach the harness as this computer's own, so the
  // harness cannot tell by itself that a phone lost its access. The revoke
  // tells it, so a Live call that phone holds ends too.
  it("tells the harness about a revoked device, and only about a revoke", async () => {
    const { code } = devices.openPairing();
    const paired = devices.redeem(code, "Lost phone");
    if ("error" in paired) throw new Error(paired.error);
    revokedDeviceIds = [];

    expect((await ask("DELETE", "/devices/missing-device")).status).toBe(404);
    expect((await ask("POST", `/devices/${paired.device.id}/cloud-desktop`)).status).toBe(200);
    expect((await ask("DELETE", `/devices/${paired.device.id}/cloud-desktop`)).status).toBe(200);
    expect(revokedDeviceIds).toEqual([]);

    expect((await ask("DELETE", `/devices/${paired.device.id}`)).status).toBe(200);
    expect(revokedDeviceIds).toEqual([paired.device.id]);
  });
});

describe("hosted endpoint advertisement", () => {
  it("publishes and withdraws only a complete HTTPS origin", async () => {
    const headers = { "content-type": "application/json" };
    const published = await ask(
      "PUT",
      "/hosted-endpoint",
      headers,
      JSON.stringify({ url: "https://C-Opaque.Hattera.Test/" }),
    );
    expect(published.status).toBe(200);
    expect(published.body.endpoints[0]).toEqual({
      kind: "hosted",
      priority: 0,
      url: "https://c-opaque.hattera.test",
    });

    expect(
      (await ask("PUT", "/hosted-endpoint", headers, JSON.stringify({ url: "http://unsafe.test" }))).status,
    ).toBe(400);
    expect((await ask("GET", "/state")).body.endpoints[0]).toMatchObject({ kind: "hosted" });

    const withdrawn = await ask(
      "PUT",
      "/hosted-endpoint",
      headers,
      JSON.stringify({ url: null }),
    );
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.endpoints.some((endpoint: { kind: string }) => endpoint.kind === "hosted")).toBe(false);
  });

  it("accepts exactly one string-or-null url field", async () => {
    const headers = { "content-type": "application/json" };
    for (const body of [
      {},
      { url: null, extra: true },
      { url: 42 },
      { url: false },
      [],
      null,
      "https://c-opaque.openmausbot.test",
    ]) {
      const result = await ask("PUT", "/hosted-endpoint", headers, JSON.stringify(body));
      expect(result).toEqual({ status: 400, body: { error: "invalid JSON body" } });
    }

    expect((await ask("PUT", "/hosted-endpoint", headers, JSON.stringify({ url: null }))).status).toBe(200);
  });

  it("refuses a hosted-endpoint body larger than 4096 bytes", async () => {
    const request = ask(
      "PUT",
      "/hosted-endpoint",
      { "content-type": "application/json" },
      JSON.stringify({ url: `https://${"a".repeat(4096)}.example` }),
    );
    // The server deliberately tears down an oversized upload as soon as the
    // byte limit is crossed, so native fetch reports a transport failure
    // rather than waiting for (or parsing) the remainder of the body.
    await expect(request).rejects.toThrow();
    expect((await ask("GET", "/state")).body.endpoints.some(
      (endpoint: { kind: string }) => endpoint.kind === "hosted",
    )).toBe(false);
  });
});

describe("a target that does not parse", () => {
  it("gets one plain 400, and the control server keeps serving", async () => {
    const [handler] = control.listeners("request") as Array<Parameters<typeof callHandler>[0]>;
    for (const target of UNPARSABLE_TARGETS) {
      const refused = { status: 400, body: '{"error":"invalid request URL"}' };
      expect(await callHandler(handler, target), target).toEqual(refused);
      expect(await sendTarget({ host: "127.0.0.1", port }, target), target).toEqual(refused);
    }
    expect((await ask("GET", "/state")).status).toBe(200);
  });
});

describe("a failure inside one request", () => {
  it("answers 500 to a removal that cannot be saved, and leaves the device paired in memory and on disk", async () => {
    const { code } = devices.openPairing();
    const paired = devices.redeem(code, "Lost phone");
    if ("error" in paired) throw new Error(paired.error);
    const { id } = paired.device;
    const saved = () => (JSON.parse(readFileSync(join(DATA_DIR, "devices.json"), "utf8")) as { devices: Array<{ id: string }> }).devices.map((device) => device.id);
    disconnectedDeviceIds = [];
    revokedDeviceIds = [];
    const writable = devices as unknown as { persist: () => void };
    const persist = writable.persist;
    writable.persist = () => { throw new Error("ENOSPC: no space left on device"); };
    try {
      const failed = await ask("DELETE", `/devices/${id}`);
      expect(failed.status).toBe(500);
      expect(failed.body.error).toContain("still paired");
    } finally {
      writable.persist = persist;
    }
    expect(devices.list().map((device) => device.id)).toEqual(saved());
    expect(saved()).toContain(id);
    expect(devices.authenticate(paired.token)?.id).toBe(id);
    expect([disconnectedDeviceIds, revokedDeviceIds]).toEqual([[], []]);

    expect((await ask("DELETE", `/devices/${id}`)).status).toBe(200);
    expect(devices.list().map((device) => device.id)).toEqual(saved());
    expect(saved()).not.toContain(id);
    expect(revokedDeviceIds).toEqual([id]);
  });

  it("is answered 500 without detail and logged, and the control server keeps serving", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = vi.spyOn(devices, "openPairing").mockImplementation(() => { throw new Error("private-detail"); });
    try {
      expect(await ask("POST", "/pairing")).toEqual({ status: 500, body: { error: "internal error" } });
      expect(logged.mock.calls.flat().join()).toContain("private-detail");
    } finally {
      broken.mockRestore();
      logged.mockRestore();
    }
    expect((await ask("GET", "/state")).status).toBe(200);
  });
});

// The page's own script, run against a small document and answers of the
// test's choosing: no browser, and no request leaves the test.
describe("what the page shows when something fails", () => {
  const device = { id: "phone-1", name: "Lost phone", lastSeenAt: 0 };
  const good = { port: 8810, addresses: ["192.168.1.2"], lan: "192.168.1.2", pairing: null, devices: [device], discovery: { advertising: false, name: "x" } };
  type Answer = { status: number; body: unknown } | "down";

  async function openPage(answers: Record<string, Answer>) {
    const html = (await ask("GET", "/")).body as string;
    const window = new Window();
    window.document.write(html.replace(/<script[\s\S]*<\/script>/, ""));
    const script = /<script type="module">([\s\S]*)<\/script>/.exec(html)![1];
    const polls: Array<() => Promise<void>> = [];
    const fetchPage = async (path: string, { method }: { method: string }) => {
      const answer = answers[`${method} ${path}`];
      if (!answer || answer === "down") throw new TypeError("Failed to fetch");
      return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
    };
    const run = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>;
    await new run("document", "fetch", "setTimeout", script)(window.document, fetchPage, (poll: () => Promise<void>) => { polls.push(poll); });
    const failed = window.document.getElementById("failed")!;
    return {
      polls,
      failed: () => (failed.hasAttribute("hidden") ? "" : failed.textContent),
      text: () => window.document.getElementById("devices")!.textContent,
      click: async (selector: string) => {
        (window.document.querySelector(selector) as unknown as { click(): void }).click();
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    };
  }

  it("says a phone that could not be removed is still paired, and keeps saying it while it refreshes", async () => {
    const page = await openPage({ "GET /state": { status: 200, body: good }, "DELETE /devices/phone-1": { status: 500, body: { error: "disk full" } } });
    expect(page.failed()).toBe("");
    await page.click("[data-revoke]");
    expect(page.failed()).toBe("The phone could not be removed. It is still paired.");
    expect(page.text()).toContain("Lost phone");
    await page.polls.at(-1)!();
    expect(page.failed()).toContain("still paired");
  });

  it("does not claim a phone is paired when only the answer was lost, nor when nothing answers", async () => {
    const answers: Record<string, Answer> = { "GET /state": { status: 200, body: good }, "DELETE /devices/phone-1": "down" };
    const page = await openPage(answers);
    answers["GET /state"] = { status: 200, body: { ...good, devices: [] } };
    await page.click("[data-revoke]");
    expect([page.failed(), page.text()]).toEqual(["", expect.stringContaining("No phones are paired yet")]);

    const silent: Record<string, Answer> = { "GET /state": { status: 200, body: good }, "DELETE /devices/phone-1": "down" };
    const last = await openPage(silent);
    silent["GET /state"] = "down";
    await last.click("[data-revoke]");
    expect(last.failed()).toContain("it is not known whether the phone is still paired");
  });

  it("shows the server's words for any other action that fails", async () => {
    const page = await openPage({ "GET /state": { status: 200, body: good }, "POST /devices/phone-1/cloud-desktop": { status: 500, body: { error: "could not save cloud desktop access" } } });
    await page.click("[data-cloud]");
    expect(page.failed()).toBe("could not save cloud desktop access");
  });

  it("goes on refreshing after a failed refresh, the first one included", async () => {
    const answers: Record<string, Answer> = { "GET /state": { status: 500, body: { error: "internal error" } } };
    const page = await openPage(answers);
    expect(page.failed()).toContain("could not be refreshed");
    expect(page.polls).toHaveLength(1);
    answers["GET /state"] = { status: 200, body: good };
    await page.polls[0]();
    expect(page.failed()).toBe("");
    expect(page.text()).toContain("Lost phone");
    expect(page.polls).toHaveLength(2);
  });
});

describe("originIsLoopback", () => {
  it("accepts loopback and absence, and nothing else", () => {
    expect(originIsLoopback(undefined)).toBe(true);
    expect(originIsLoopback("http://127.0.0.1:8811")).toBe(true);
    expect(originIsLoopback("http://localhost:3000")).toBe(true);
    expect(originIsLoopback("http://[::1]:8811")).toBe(true);

    expect(originIsLoopback("null")).toBe(false);
    expect(originIsLoopback("https://evil.example")).toBe(false);
    // the prefix trick: a hostname that merely starts with the loopback one
    expect(originIsLoopback("https://127.0.0.1.evil.example")).toBe(false);
    expect(originIsLoopback("https://localhost.evil.example")).toBe(false);
  });
});
