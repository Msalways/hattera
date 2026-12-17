// @vitest-environment happy-dom
// C15: Up arrow in an empty message box edits the last message. The edit box
// scrolls into view when it opens, and Esc, Cancel or Send hand the caret
// back to the message box rather than to the message's Reply button.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_BOX_ATTRIBUTE } from "@/lib/message-box-focus";
import { BubbleEditor } from "./Bubble";

describe("the inline edit box", () => {
  let root: Root;
  let container: HTMLDivElement;
  let box: HTMLTextAreaElement;
  let scrolled: Array<{ element: Element; options: unknown }>;
  beforeEach(() => {
    scrolled = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement, options?: unknown) {
      scrolled.push({ element: this, options });
    });
    box = document.createElement("textarea");
    box.setAttribute(MESSAGE_BOX_ATTRIBUTE, "");
    document.body.append(box);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  function open(props: { onCancel?: () => void; onSubmit?: (text: string) => void } = {}) {
    const onCancel = vi.fn(props.onCancel);
    const onSubmit = vi.fn(props.onSubmit);
    flushSync(() => root.render(createElement(BubbleEditor, { initial: "first try", onCancel, onSubmit })));
    return { onCancel, onSubmit, editor: container.querySelector("textarea")! };
  }
  const key = (target: Element, name: string) =>
    flushSync(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

  it("scrolls the whole box into view and puts the caret at the end", () => {
    const { editor } = open();
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe("first try".length);
    expect(scrolled).toEqual([{ element: editor.parentElement, options: { block: "nearest" } }]);
  });

  it("returns the caret to the message box on Esc", () => {
    const { editor, onCancel } = open();
    key(editor, "Escape");
    expect(onCancel).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(box);
  });

  it("returns the caret to the message box on Cancel and after sending", () => {
    const { onCancel } = open();
    (container.querySelector("button") as HTMLButtonElement).click();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(box);
    box.blur();
    const { editor, onSubmit } = open();
    key(editor, "Enter");
    expect(onSubmit).toHaveBeenCalledWith("first try");
    expect(document.activeElement).toBe(box);
  });

  it("says what Send does: answers again from here, the later replies kept as a version (C16)", () => {
    const { editor } = open();
    const hint = container.querySelector("[data-edit-hint]")!;
    expect(hint.textContent).toBe("Sends again from here. The replies below stay as an earlier version.");
    expect(editor.getAttribute("aria-describedby")).toBe(hint.id);
  });
});
