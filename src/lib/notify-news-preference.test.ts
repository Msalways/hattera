// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => localStorage.clear());

describe("the news banner preference (UI-22)", () => {
  it("is off until turned on, and is kept and read back from storage", async () => {
    vi.resetModules();
    const preference = await import("./notify-news-preference");
    expect(preference.notifyNewsEnabled()).toBe(false);
    preference.setNotifyNews(true);
    expect(localStorage.getItem(preference.NOTIFY_NEWS_KEY)).toBe("1");
    expect(preference.notifyNewsEnabled()).toBe(true);
    vi.resetModules();
    const again = await import("./notify-news-preference");
    expect(again.notifyNewsEnabled()).toBe(true);
    localStorage.setItem(again.NOTIFY_NEWS_KEY, "0");
    window.dispatchEvent(new StorageEvent("storage", { key: again.NOTIFY_NEWS_KEY, storageArea: localStorage }));
    expect(again.notifyNewsEnabled()).toBe(false);
  });
});
