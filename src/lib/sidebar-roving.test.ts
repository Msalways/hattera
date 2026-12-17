// @vitest-environment happy-dom
// SB3: Up and Down move focus between the sidebar's conversation rows in
// drawn order (bots, rooms, threads), Home and End to the ends; rows in a
// hidden part are skipped; other keys and non-row targets do nothing.
import { describe, expect, it } from "vitest";
import { nextSidebarRow, sidebarRows } from "./sidebar-roving";

function sidebar(): HTMLElement {
  const root = document.createElement("aside");
  root.innerHTML = `
    <div data-sidebar-bot-row="pepper" role="button" tabindex="0">Pepper</div>
    <button data-sidebar-thread-row="t1">Plan the trip</button>
    <div hidden><button data-sidebar-thread-row="t-hidden">Hidden</button></div>
    <button data-sidebar-group-row="room">Room</button>
    <div data-sidebar-bot-row="scout" role="button" tabindex="0">Scout</div>
    <input aria-label="Search">`;
  document.body.append(root);
  return root;
}

describe("sidebar arrow keys", () => {
  it("walks the rows in order, skipping hidden ones, and stops at the ends", () => {
    const root = sidebar();
    const rows = sidebarRows(root);
    expect(rows.map((row) => row.textContent)).toEqual(["Pepper", "Plan the trip", "Room", "Scout"]);
    expect(nextSidebarRow(rows, rows[0]!, "ArrowDown")).toBe(rows[1]);
    expect(nextSidebarRow(rows, rows[1]!, "ArrowDown")).toBe(rows[2]);
    expect(nextSidebarRow(rows, rows[2]!, "ArrowUp")).toBe(rows[1]);
    expect(nextSidebarRow(rows, rows[3]!, "ArrowDown")).toBe(rows[3]);
    expect(nextSidebarRow(rows, rows[0]!, "ArrowUp")).toBe(rows[0]);
    expect(nextSidebarRow(rows, rows[2]!, "Home")).toBe(rows[0]);
    expect(nextSidebarRow(rows, rows[0]!, "End")).toBe(rows[3]);
    root.remove();
  });

  it("does nothing for other keys or from outside a row", () => {
    const root = sidebar();
    const rows = sidebarRows(root);
    expect(nextSidebarRow(rows, rows[0]!, "Enter")).toBeNull();
    expect(nextSidebarRow(rows, root.querySelector("input"), "ArrowDown")).toBeNull();
    expect(nextSidebarRow(rows, null, "ArrowDown")).toBeNull();
    root.remove();
  });
});
