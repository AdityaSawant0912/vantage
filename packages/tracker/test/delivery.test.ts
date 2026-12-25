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

/** Lets fetch promise chains settle under fake timers. */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
const RETRY_WINDOW = 5000; // longest first delay: 3s + 50%
const ids = (): unknown[] => sentEvents(fetchMock).map((e) => e.event_id);
const respondOnce = (status: number, headers?: Record<string, string>): void =>
  void fetchMock.mockImplementationOnce(() => Promise.resolve(new Response(null, { status, headers })));

describe("in-page retry", () => {
  beforeEach(() => void vi.useFakeTimers());

  it.each([["network error", 0], ["503", 503], ["429", 429], ["408", 408]])("resends the same event after a %s", async (_n, status) => {
    if (status) respondOnce(status);
    else fetchMock.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    trackers.create();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RETRY_WINDOW);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new Set(ids()).size).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a final 4xx", async () => {
    respondOnce(400);
    trackers.create();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("backs off and gives up", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 503 })));
    trackers.create();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(9); // first try + 8 retries
  });

  it("waits at least as long as Retry-After asks", async () => {
    respondOnce(429, { "Retry-After": "120" });
    trackers.create();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries as soon as the browser is back online", async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    trackers.create();
    await settle();
    window.dispatchEvent(new Event("online"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hands waiting events to sendBeacon when the page hides", async () => {
    const beacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "sendBeacon", { value: beacon, configurable: true });
    respondOnce(503);
    trackers.create();
    await settle();
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(beacon).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not resend a refused beacon within the same hide", async () => {
    const beacon = vi.fn().mockReturnValue(false);
    Object.defineProperty(navigator, "sendBeacon", { value: beacon, configurable: true });
    trackers.create({ batchSize: 10 });
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(beacon).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RETRY_WINDOW);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("drops waiting events when disabled, including a request that fails afterwards", async () => {
    respondOnce(503);
    respondOnce(503);
    const tracker = trackers.create();
    await settle();
    tracker.track("in-flight");
    tracker.disable();
    tracker.enable();
    tracker.disable();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("batch", () => {
  const bodies = (): unknown[] => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as unknown);

  it("sends the buffer as one array, also when it holds one event", async () => {
    const tracker = trackers.create({ batch: true, batchSize: 3 });
    tracker.track("a");
    tracker.track("b");
    expect(bodies()).toHaveLength(1);
    expect(sentEvents(fetchMock).map((e) => e.name ?? e.type)).toEqual(["pageview", "a", "b"]);

    tracker.track("c");
    await tracker.flush();
    expect(bodies()[1]).toMatchObject([{ name: "c" }]);
  });

  it("splits by event count and by bytes, losing nothing", async () => {
    const tracker = trackers.create({ batch: true, batchSize: 1000, autoPageview: false });
    for (let i = 0; i < 120; i++) tracker.track(`n${i}`);
    await tracker.flush();
    expect(bodies().map((b) => (b as unknown[]).length)).toEqual([50, 50, 20]);

    fetchMock.mockClear();
    for (let i = 0; i < 40; i++) tracker.track(`n${i}`, Object.fromEntries(Array.from({ length: 6 }, (_, k) => [`k${k}`, "é".repeat(500)])));
    await tracker.flush();
    expect(sentEvents(fetchMock)).toHaveLength(40);
    for (const [, init] of fetchMock.mock.calls) expect(new Blob([(init as RequestInit).body as string]).size).toBeLessThanOrEqual(64 * 1024);
  });

  it("clears a delivered batch from the persisted queue and keeps a failed one", async () => {
    vi.useFakeTimers();
    const tracker = trackers.create({ batch: true, batchSize: 2, autoPageview: false, persistQueue: true });
    tracker.track("a");
    tracker.track("b");
    await settle();
    respondOnce(503);
    tracker.track("c");
    tracker.track("d");
    await settle();
    const stored = JSON.parse(window.localStorage.getItem("vantage_queue") ?? "[]") as Array<{ name: string }>;
    expect(stored.map((e) => e.name)).toEqual(["c", "d"]);
  });
});
