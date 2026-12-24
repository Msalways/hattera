// Where Apple's tools are, from what the system answers (apple-tools.ts). The
// answers are given here, for installations this machine need not have; that
// a confined command really loads a tool from an unusual one is in
// sandbox.mac.test.ts.
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { applePlaces, type Ask } from "./apple-tools.ts";
import { appleTools } from "./readable-places.ts";

const answers = (active: string | null, clang: string | null = null, sdk: string | null = null): Ask & { asked: string[] } => {
  const asked: string[] = [];
  return Object.assign(async (file: string, args: readonly string[]) => {
    asked.push([file, ...args].join(" "));
    return file.endsWith("xcode-select") ? active : args[0] === "--find" ? clang : sdk;
  }, { asked });
};
const places = (ask: Ask) => applePlaces({}, "/nowhere/home", ask);

// Apple's tools are on a Mac, and their paths are written as there.
describe.skipIf(process.platform === "win32")("Apple's developer tools", () => {
  it("are the whole app of the Xcode in use, whatever it is called and wherever it is", async () => {
    for (const app of ["/Applications/Xcode_26.6.app", "/nowhere/home/Downloads/Xcode beta 3.app"]) {
      const developer = `${app}/Contents/Developer`;
      expect(await places(answers(developer, `${developer}/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang`, `${developer}/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk`)))
        .toEqual([app, `${developer}/Toolchains/XcodeDefault.xctoolchain`, `${developer}/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk`]);
    }
  });

  it("are the Command Line Tools alone where there is no Xcode, and a toolchain or an SDK chosen from elsewhere", async () => {
    const tools = "/nowhere/CommandLineTools";
    expect(await places(answers(tools, `${tools}/usr/bin/clang`, `${tools}/SDKs/MacOSX.sdk`))).toEqual([tools, `${tools}/SDKs/MacOSX.sdk`]);
    expect(await places(answers(tools, "/nowhere/swift-6.xctoolchain/usr/bin/clang", "/nowhere/sdks/Old.sdk"))).toEqual([tools, "/nowhere/swift-6.xctoolchain", "/nowhere/sdks/Old.sdk"]);
  });

  it("are named both as chosen and as they really are, when that is a link", async () => {
    const base = temp("omb-apple-");
    mkdirSync(join(base, "Xcode_1.app", "Contents", "Developer"), { recursive: true });
    symlinkSync("Xcode_1.app", join(base, "Xcode.app"));
    expect(await places(answers(join(base, "Xcode.app", "Contents", "Developer")))).toEqual([join(base, "Xcode.app"), join(base, "Xcode_1.app")]);
  });

  it("are none where there are none, and then xcrun, which would offer to install them, is not asked", async () => {
    const none = answers(null);
    expect(await places(none)).toEqual([]);
    expect(none.asked).toEqual(["/usr/bin/xcode-select --print-path"]);
    expect(await appleTools({}, "/nowhere/home", "linux")).toEqual([]);
  });
});
