import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accepted, clearStorage, sentEvents, setVisibility, trackerFactory } from "./helpers/setup.js";

const trackers = trackerFactory();
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearStorage();
  setVisibility("visible");
  fetchMock = vi.fn().mockImplementation(() => Promise.resolve(accepted()));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  trackers.disposeAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Each tracker patches window.history, so unpatch between tests.
beforeEach(() => window.history.replaceState({}, "", "/landing"));
afterEach(() => {
  Reflect.deleteProperty(window.history, "pushState");
  Reflect.deleteProperty(window.history, "replaceState");
});

const paths = (): string[] => sentEvents(fetchMock).map((e) => (e.url as string).replace("https://example.test", ""));

/** jsdom traverses history asynchronously, like a browser. */
async function back(): Promise<void> {
  const done = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
  window.history.back();
  await done;
}

describe('autoPageview: "spa"', () => {
  it("records the first page, pushed routes and back navigation", async () => {
    trackers.create({ autoPageview: "spa" });
    window.history.pushState({}, "", "/a");
    window.history.pushState({}, "", "/a?page=2");
    await back();
    expect(paths()).toEqual(["/landing", "/a", "/a?page=2", "/a"]);
  });

  it("ignores same-url writes, in-page anchors and query-only replaceState", () => {
    trackers.create({ autoPageview: "spa" });
    window.history.replaceState({ scroll: 10 }, "");
    window.history.pushState({}, "", "/landing");
    window.history.pushState({}, "", "#section");
    window.history.replaceState({}, "", "/landing?filter=x");
    expect(paths()).toEqual(["/landing"]);

    window.history.replaceState({}, "", "/login");
    expect(paths()).toEqual(["/landing", "/login"]);
  });

  it("treats #/route as a page, for hash routers", () => {
    trackers.create({ autoPageview: "spa" });
    window.history.pushState({}, "", "#/users");
    window.history.pushState({}, "", "#/users/1");
    expect(paths()).toEqual(["/landing", "/landing#/users", "/landing#/users/1"]);
  });

  it("calls the original method with its arguments, and survives a throwing listener", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tracker = trackers.create({ autoPageview: "spa" });
    tracker.onBeforePageview(() => {
      throw new Error("bug");
    });
    expect(() => window.history.pushState({ key: "k1" }, "", "/a")).not.toThrow();
    expect(window.history.state).toEqual({ key: "k1" });
    expect(window.location.pathname).toBe("/a");
  });

  it("while opted out records nothing, then starts at the page where consent was given", () => {
    vi.spyOn(document, "referrer", "get").mockReturnValue("https://google.com/");
    const tracker = trackers.create({ autoPageview: "spa", startDisabled: true });
    window.history.pushState({}, "", "/a");
    tracker.enable();
    window.history.pushState({}, "", "/b");
    expect(paths()).toEqual(["/a", "/b"]);
    expect(sentEvents(fetchMock).map((e) => e.referrer)).toEqual(["https://google.com/", "https://example.test/a"]);
  });
});

it("does not touch the History API by default", () => {
  trackers.create();
  window.history.pushState({}, "", "/a");
  expect(paths()).toEqual(["/landing"]);
});
