// Where Apple's tools are, from what the system answers (apple-tools.ts). The
// answers are given here, for installations this machine need not have; that
// a confined command really loads a tool from an unusual one is in
// sandbox.mac.test.ts.
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { applePlaces, askForCommon, askWith, type Ask } from "./apple-tools.ts";

const answers = (active: string | null, clang: string | null = null, sdk: string | null = null): Ask & { asked: string[] } => {
  const asked: string[] = [];
  return Object.assign(async (file: string, args: readonly string[]) => {
    asked.push([file, ...args].join(" "));
    return file.endsWith("xcode-select") ? active : args[0] === "--find" ? clang : sdk;
  }, { asked });
};
const places = applePlaces;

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
    await askForCommon(none);
    expect(none.asked).toEqual(["/usr/bin/xcode-select --print-path", "/usr/bin/xcode-select --print-path"]);
  });

  it("asks one question after the other, since the answers go into one file: first all a compiler run needs, then the common tools", async () => {
    const order: string[] = [];
    let running = 0;
    const ask: Ask = async (file, args) => {
      expect(running++).toBe(0);
      order.push([file, ...args].join(" "));
      await new Promise((done) => setTimeout(done, 1));
      running -= 1;
      return "/nowhere/tools";
    };
    await applePlaces(ask);
    expect(order).toEqual(["/usr/bin/xcode-select --print-path", "/usr/bin/xcrun --show-sdk-path", "/usr/bin/xcrun --find clang"]);
    await askForCommon(ask);
    expect(order).toEqual(expect.arrayContaining(["/usr/bin/git --version", "/usr/bin/make --version", "/usr/bin/c++ --version", "/usr/bin/python3 --version"]));
  });

  it("keeps the answers where it is told, waits for no input, and takes a failure for no answer", async () => {
    const cache = join(temp("omb-apple-ask-"), "kept", "xcrun_db");
    const ask = askWith({ PATH: "/usr/bin:/bin", SAYS: "x" }, temp("omb-apple-home-"), cache);
    expect(await ask("/bin/sh", ["-c", 'cat; echo "$SAYS $xcrun_db"'])).toBe(`x ${cache}`);
    expect(existsSync(dirname(cache))).toBe(true);
    expect(await ask("/bin/sh", ["-c", "echo said; exit 3"])).toBeNull();
    expect(await ask("/nowhere/program", [])).toBeNull();
  });
});
