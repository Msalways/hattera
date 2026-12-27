import { describe, expect, it } from "vitest";
import { everyPage, MAX_ENTRIES, type Page } from "./every-page.ts";

interface Entry { id: string; changed?: number }

/** Page 1, 2, 3 ... of a list; `last` is the final one. */
function service(items: (page: number) => Entry[], last = Infinity) {
  let pages = 0;
  const read = async (cursor: string | undefined): Promise<Page<Entry>> => {
    pages += 1;
    const page = Number(cursor ?? "1");
    return { items: items(page), next_cursor: page >= last ? null : String(page + 1) };
  };
  return { read, pages: () => pages };
}
const byId = (entry: Entry) => entry.id;

describe("a list in pages", () => {
  it("is read to its end, however many pages there are", async () => {
    const { read } = service((page) => [{ id: `a${page}` }, { id: `b${page}` }], 300);
    await expect(everyPage(read, byId)).resolves.toHaveLength(600);
  });

  it("may begin with pages that are empty", async () => {
    const { read } = service((page) => (page < 20 ? [] : [{ id: "a" }]), 20);
    await expect(everyPage(read, byId)).resolves.toEqual([{ id: "a" }]);
  });

  it("holds an entry once, as it was sent last", async () => {
    const { read } = service((page) => [{ id: "a", changed: page }], 3);
    await expect(everyPage(read, byId)).resolves.toEqual([{ id: "a", changed: 3 }]);
  });

  it("ends when the service names a page again", async () => {
    let pages = 0;
    const read = async () => { pages += 1; return { items: [{ id: `a${pages}` }], next_cursor: "same" }; };
    await expect(everyPage(read, byId)).resolves.toHaveLength(2);
  });

  it.each([
    ["the same entry, changed each time", (page: number) => [{ id: "a", changed: page }], /same page/, 6],
    ["nothing", () => [], /empty pages/, 100],
    ["new entries for ever", (page: number) => Array.from({ length: 500 }, (_, i) => ({ id: `${page}-${i}` })), /longer list/, MAX_ENTRIES / 500 + 1],
  ] as const)("is given up on when it brings %s", async (_what, items, message, pages) => {
    const endless = service(items as (page: number) => Entry[]);
    await expect(everyPage(endless.read, byId)).rejects.toMatchObject({ message: expect.stringMatching(message), lasting: true });
    expect(endless.pages()).toBe(pages);
  });

  it("is given up on for now when it takes too long", async () => {
    let time = 0;
    const slow = service((page) => [{ id: `a${page}` }]);
    await expect(everyPage((cursor) => { time += 10_000; return slow.read(cursor); }, byId, () => time))
      .rejects.toMatchObject({ message: expect.stringMatching(/in time/), lasting: false });
    expect(slow.pages()).toBe(6);
  });
});
