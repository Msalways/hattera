// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_BOX_ATTRIBUTE, returnFocusToMessageBox } from "./message-box-focus";

function frame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
}

describe("returnFocusToMessageBox", () => {
  let box: HTMLTextAreaElement;
  beforeEach(() => {
    box = document.createElement("textarea");
    box.setAttribute(MESSAGE_BOX_ATTRIBUTE, "");
    box.value = "draft";
    document.body.append(box);
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("puts focus that fell to the page in the message box, caret at the end", async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    returnFocusToMessageBox();
    await frame();
    await frame();
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(5);
  });

  it("leaves focus that something else holds", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    returnFocusToMessageBox();
    await frame();
    await frame();
    expect(document.activeElement).toBe(field);
  });

  it("skips a disabled box and touch screens", async () => {
    box.disabled = true;
    returnFocusToMessageBox();
    await frame();
    await frame();
    expect(document.activeElement).not.toBe(box);
    box.disabled = false;
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    returnFocusToMessageBox();
    await frame();
    await frame();
    expect(document.activeElement).not.toBe(box);
  });
});
