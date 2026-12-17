// @vitest-environment happy-dom
// UI-42: file and line references in a reply. Candidates are found in prose
// ("total.ts line 14") and whole code spans (`src/total.ts:14`); only a
// file the chat changed becomes a link, which opens Changes at that line.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { CodeRefContext, findCodeRefs, parseCodeRef, resolveCodeRef, type CodeRefTarget } from "./code-refs";

describe("finding references", () => {
  it("finds a path with an extension, with ':14' or ' line 14'", () => {
    expect(findCodeRefs("The bug is in total.ts line 14, see src/cart/price.ts:7 and README.md.").map(({ path, line }) => ({ path, line })))
      .toEqual([{ path: "total.ts", line: 14 }, { path: "src/cart/price.ts", line: 7 }, { path: "README.md", line: undefined }]);
    expect(findCodeRefs("total.ts, line 3")[0]).toMatchObject({ path: "total.ts", line: 3 });
    expect(findCodeRefs("at src/total.ts:14:5 in a stack line")[0]).toMatchObject({ path: "src/total.ts", line: 14 });
  });

  it("leaves words, versions and addresses glued to other text alone", () => {
    expect(findCodeRefs("no files here, 3.5 percent")).toEqual([]);
    expect(findCodeRefs("https://example.com/total.ts")).toEqual([]);
    expect(findCodeRefs("a folder like lib.d/bar")).toEqual([]);
    expect(findCodeRefs("snake_total.ts_x")).toEqual([]);
  });

  it("a whole code span is one reference, or none", () => {
    expect(parseCodeRef("src/total.ts:14")).toEqual({ path: "src/total.ts", line: 14 });
    expect(parseCodeRef("total.ts")).toEqual({ path: "total.ts" });
    expect(parseCodeRef("const total = 1")).toBeNull();
    expect(parseCodeRef("total.ts and more")).toBeNull();
  });

  it("resolves to a changed file by its path, or a unique one ending with it", () => {
    const changed = ["src/total.ts", "src/cart/price.ts", "a/util.ts", "b/util.ts"];
    expect(resolveCodeRef("src/total.ts", changed)).toBe("src/total.ts");
    expect(resolveCodeRef("./src/total.ts", changed)).toBe("src/total.ts");
    expect(resolveCodeRef("total.ts", changed)).toBe("src/total.ts");
    expect(resolveCodeRef("cart/price.ts", changed)).toBe("src/cart/price.ts");
    expect(resolveCodeRef("util.ts", changed)).toBeNull();
    expect(resolveCodeRef("otal.ts", changed)).toBeNull();
    expect(resolveCodeRef("missing.ts", changed)).toBeNull();
  });
});

describe("references in a reply", () => {
  let root: Root;
  let host: HTMLDivElement;
  const open = vi.fn();
  const target: CodeRefTarget = { resolve: (path) => resolveCodeRef(path, ["src/total.ts"]), open };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    open.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  const render = (text: string, value: CodeRefTarget | null = target) =>
    act(() => root.render(createElement(CodeRefContext.Provider, { value }, createElement(ChatMarkdown, { text }))));

  it("'total.ts line 14' in prose opens Changes at line 14", async () => {
    await render("The fix is in total.ts line 14, nothing else changed.");
    const link = host.querySelector('[data-code-ref-link="src/total.ts"]') as HTMLButtonElement;
    expect(link.textContent).toBe("total.ts line 14");
    expect(link.getAttribute("aria-label")).toBe("Open src/total.ts at line 14 in Changes");
    expect(host.textContent).toBe("The fix is in total.ts line 14, nothing else changed.");
    act(() => link.click());
    expect(open).toHaveBeenCalledWith("src/total.ts", 14);
  });

  it("a code span `src/total.ts:14` is a link too, still drawn as code", async () => {
    await render("See `src/total.ts:14`.");
    const link = host.querySelector('[data-code-ref-link="src/total.ts"]') as HTMLButtonElement;
    expect(link.className).toContain("ui-code-chip");
    act(() => link.click());
    expect(open).toHaveBeenCalledWith("src/total.ts", 14);
  });

  it("a file the chat did not change, or no chat with Changes, stays as written", async () => {
    await render("Look at other.ts line 3 and `other.ts:3`.");
    expect(host.querySelector("[data-code-ref-link]")).toBeNull();
    expect(host.querySelector("code")!.textContent).toBe("other.ts:3");
    expect(host.textContent).toBe("Look at other.ts line 3 and other.ts:3.");
    await render("The fix is in total.ts line 14.", null);
    expect(host.querySelector("[data-code-ref-link]")).toBeNull();
    expect(host.textContent).toBe("The fix is in total.ts line 14.");
  });

  it("a link's own text is left alone", async () => {
    await render("[total.ts line 14](https://example.com/x)");
    expect(host.querySelector("[data-code-ref-link]")).toBeNull();
  });
});
