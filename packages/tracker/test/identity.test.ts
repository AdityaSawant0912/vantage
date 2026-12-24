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

const HOUR = 60 * 60 * 1000;

/** Swaps in an empty sessionStorage-backed page view chain, as a separate tab would have. */
function inNewTab<T>(fn: () => T): T {
  const saved = { ...window.sessionStorage } as Record<string, string>;
  window.sessionStorage.clear();
  try {
    return fn();
  } finally {
    window.sessionStorage.clear();
    for (const [k, v] of Object.entries(saved)) window.sessionStorage.setItem(k, v);
  }
}

describe("several tabs", () => {
  it("does not chain a page view to another tab's page", () => {
    const tabA = trackers.create();
    inNewTab(() => trackers.create());
    fetchMock.mockClear();

    trackers.create(); // tab A reloads
    expect(sentEvents(fetchMock)[0]?.props?.prev_pv_id).toBe(tabA.pageviewId);
  });

  it("starts no chain in a new tab", () => {
    trackers.create();
    fetchMock.mockClear();
    inNewTab(() => trackers.create());
    expect(sentEvents(fetchMock)[0]?.props).not.toHaveProperty("prev_pv_id");
  });

  it("follows a logout in another tab, and unlinks the old visitor's page view", () => {
    const tabA = trackers.create();
    const tabB = trackers.create();
    tabA.identify("user-42");
    tabB.track("as-user");
    tabA.reset();
    tabB.track("after-logout");

    const [asUser, after] = sentEvents(fetchMock).filter((e) => e.type === "custom");
    expect(asUser?.user_id).toBe("user-42");
    expect(after).not.toHaveProperty("user_id");
    expect(after?.anon_id).not.toBe(asUser?.anon_id);
    expect(after?.session_id).not.toBe(asUser?.session_id);
    expect(after?.props).toBeUndefined();
  });

  it("shares one session: activity in one tab keeps it alive for an idle one", () => {
    vi.useFakeTimers();
    const tabA = trackers.create();
    const tabB = trackers.create();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(HOUR / 3);
      tabA.track("busy");
    }
    tabB.track("back");
    expect(new Set(sentEvents(fetchMock).map((e) => e.session_id)).size).toBe(1);
  });
});

it("does not chain page views across an expired session", () => {
  vi.useFakeTimers();
  const tracker = trackers.create();
  vi.advanceTimersByTime(HOUR);
  tracker.trackPageview();
  const [first, second] = sentEvents(fetchMock);
  expect(second?.session_id).not.toBe(first?.session_id);
  expect(second?.props).not.toHaveProperty("prev_pv_id");
});

it("keeps one session when storage writes fail but reads still work (quota full)", () => {
  vi.useFakeTimers();
  const tracker = trackers.create();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(HOUR / 3);
    tracker.track("busy");
  }
  expect(new Set(sentEvents(fetchMock).map((e) => e.session_id)).size).toBe(1);
});

it("reports the external referrer once, then the previous page", () => {
  vi.spyOn(document, "referrer", "get").mockReturnValue("https://google.com/");
  const tracker = trackers.create({ autoPageview: false });
  for (const page of ["a", "b", "c"]) tracker.trackPageview(`https://example.test/${page}`);
  expect(sentEvents(fetchMock).map((e) => e.referrer)).toEqual(["https://google.com/", "https://example.test/a", "https://example.test/b"]);
});

it("uses the url of the page view named by an explicit pv_id, and leaves seq to the current one", () => {
  const tracker = trackers.create({ autoPageview: false });
  tracker.trackPageview("https://example.test/a");
  const first = tracker.pageviewId as string;
  tracker.trackPageview("https://example.test/b");
  tracker.track("web.vital", { pv_id: first });
  expect(sentEvents(fetchMock).at(-1)).toMatchObject({ url: "https://example.test/a", props: { pv_id: first } });
  expect(sentEvents(fetchMock).at(-1)?.props).not.toHaveProperty("seq");
});

describe("onSession", () => {
  it("reports the current session at once, then each new one after its first event", () => {
    vi.useFakeTimers();
    const tracker = trackers.create();
    const seen: string[] = [];
    const off = tracker.onSession((id) => seen.push(id));
    tracker.track("same");
    vi.advanceTimersByTime(HOUR);
    tracker.track("next");
    off();
    tracker.reset();
    tracker.track("unseen");

    const ids = sentEvents(fetchMock).map((e) => e.session_id);
    expect(seen).toEqual([ids[0], ids[2]]);
  });
});
