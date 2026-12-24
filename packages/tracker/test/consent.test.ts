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

const signals: Array<[string, () => void]> = [
  ["Global Privacy Control", () => vi.stubGlobal("navigator", Object.create(navigator, { globalPrivacyControl: { value: true } }) as Navigator)],
  ["Do Not Track", () => vi.stubGlobal("navigator", Object.create(navigator, { doNotTrack: { value: "1" } }) as Navigator)],
  ["legacy window.doNotTrack", () => vi.stubGlobal("doNotTrack", "yes")],
];

describe.each(signals)("privacy signal: %s", (_name, turnOn) => {
  it("captures nothing, even after enable(), and stores nothing", async () => {
    turnOn();
    const tracker = trackers.create({ persistQueue: true });
    tracker.enable();
    tracker.track("a");
    tracker.identify("user-42");
    tracker.trackPageview();
    await tracker.flush();

    expect(tracker.enabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  });

  it("removes what an earlier visit stored, but not the app's own keys", () => {
    trackers.create().identify("user-42");
    window.localStorage.setItem("app_theme", "dark");
    fetchMock.mockClear();

    turnOn();
    trackers.create();
    expect(Object.keys(window.localStorage)).toEqual(["app_theme"]);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("stops a running tracker, including events already buffered", async () => {
    const tracker = trackers.create({ batchSize: 10 });
    turnOn();
    await tracker.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("tracks when the signals are explicitly off", () => {
  vi.stubGlobal("navigator", Object.create(navigator, { globalPrivacyControl: { value: false }, doNotTrack: { value: "0" } }) as Navigator);
  expect(trackers.create().enabled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

describe("startDisabled", () => {
  it("sends and stores nothing until enable(), then fires the pageview once", () => {
    const tracker = trackers.create({ startDisabled: true });
    tracker.track("ignored");
    tracker.reset();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);

    tracker.enable();
    tracker.enable();
    tracker.track("kept");
    expect(sentEvents(fetchMock).map((e) => e.name ?? e.type)).toEqual(["pageview", "kept"]);
  });

  it("does not fire a pageview on enable() when autoPageview is false", () => {
    trackers.create({ startDisabled: true, autoPageview: false }).enable();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("applies an identify() made before consent once enabled", () => {
    const tracker = trackers.create({ startDisabled: true });
    tracker.identify("user-42");
    tracker.enable();
    expect(sentEvents(fetchMock).map((e) => [e.type, e.user_id])).toEqual([["pageview", "user-42"], ["identify", "user-42"]]);
  });

  it("holds back a persisted queue from an earlier load until enable()", () => {
    const old = { event_id: "x", name: "old" };
    window.localStorage.setItem("vantage_queue", JSON.stringify([old]));
    const tracker = trackers.create({ startDisabled: true, autoPageview: false, persistQueue: true });
    expect(fetchMock).not.toHaveBeenCalled();
    tracker.enable();
    expect(sentEvents(fetchMock)).toEqual([old]);
  });

  it("does not stamp later events with a page view left while disabled", () => {
    const tracker = trackers.create({ autoPageview: false });
    tracker.trackPageview("https://example.test/a");
    tracker.disable();
    tracker.trackPageview("https://example.test/b");
    tracker.enable();
    tracker.track("later");
    expect(sentEvents(fetchMock).at(-1)?.props).toBeUndefined();
  });
});

describe("beforeSend", () => {
  it("can edit or drop events, and runs before anything is stored", () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
    const tracker = trackers.create({
      persistQueue: true,
      autoPageview: false,
      beforeSend: (e) => (e.name === "secret" ? null : { ...e, url: e.url.split("?")[0] ?? e.url }),
    });
    tracker.trackPageview("https://example.test/reset?token=abc");
    tracker.track("secret");
    tracker.track("kept");

    expect(sentEvents(fetchMock).map((e) => [e.name ?? e.type, e.url])).toEqual([
      ["pageview", "https://example.test/reset"],
      ["kept", "https://example.test/reset"],
    ]);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain("abc");
  });

  it("drops the event when the hook throws, without breaking the caller", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tracker = trackers.create({
      beforeSend: () => {
        throw new Error("bug");
      },
    });
    expect(() => tracker.track("a")).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
