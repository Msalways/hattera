import { describe, expect, it } from "vitest";

import { claudeEnvironment } from "./drivers/claude.ts";
import { directLoopback, nodeProxyEnv } from "./proxy-env.ts";

const HERE = "localhost,127.0.0.1,::1,[::1]";

describe("the person's proxy", () => {
  it("is never used for this computer, under either spelling", () => {
    expect(directLoopback({ http_proxy: "http://p:1" })).toEqual({ NO_PROXY: HERE, no_proxy: HERE });
    expect(directLoopback({ HTTPS_PROXY: "http://p:1", NO_PROXY: "corp.internal .example.org", no_proxy: "build.local,localhost" })?.NO_PROXY)
      .toBe("build.local,localhost,corp.internal,.example.org,127.0.0.1,::1,[::1]");
  });

  it("stays switched off by a lone star, and nothing is said without a proxy", () => {
    expect(directLoopback({ ALL_PROXY: "http://p:1", NO_PROXY: "*" })).toEqual({ NO_PROXY: "*", no_proxy: "*" });
    expect(directLoopback({ NO_PROXY: "corp.internal" })).toBeUndefined();
  });

  it("is switched on in Node for an https address only", () => {
    expect(nodeProxyEnv({ HTTP_PROXY: "http://p:1" }, "https://app.test/mcp")).toEqual({ NODE_USE_ENV_PROXY: "1", NO_PROXY: HERE, no_proxy: HERE });
    expect(nodeProxyEnv({ HTTP_PROXY: "http://p:1" }, "http://app.test/mcp")).toEqual({ NODE_USE_ENV_PROXY: "0" });
    expect(nodeProxyEnv({ NODE_USE_ENV_PROXY: "1" }, "http://app.test/mcp")).toEqual({ NODE_USE_ENV_PROXY: "0" });
    expect(nodeProxyEnv({}, "https://app.test/mcp")).toEqual({});
  });

  it("does not stand between an engine that connects by itself and Hattera", () => {
    const env = claudeEnvironment(null, { PATH: "/bin", HTTPS_PROXY: "http://p:1", NO_PROXY: "corp.internal" });
    expect(env).toMatchObject({ HTTPS_PROXY: "http://p:1", NO_PROXY: `corp.internal,${HERE}`, no_proxy: `corp.internal,${HERE}` });
    expect(claudeEnvironment(null, { PATH: "/bin" })).not.toHaveProperty("NO_PROXY");
  });
});
