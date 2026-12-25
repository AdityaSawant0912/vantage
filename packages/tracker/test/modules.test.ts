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

import type { Metric } from "web-vitals";
import { validateEvent } from "@usevantage/core";
import { parseUserAgent, trackContext } from "../src/context.js";
import { trackWebVitals } from "../src/vitals.js";

const callbacks = vi.hoisted(() => new Map<string, (m: unknown) => void>());
vi.mock("web-vitals", () =>
  Object.fromEntries(["CLS", "FCP", "INP", "LCP", "TTFB"].map((n) => [`on${n}`, (cb: (m: unknown) => void) => callbacks.set(n, cb)])),
);
const report = (m: Partial<Metric>): void => callbacks.get(m.name as string)?.({ rating: "good", navigationType: "navigate", ...m });

describe("trackWebVitals", () => {
  it("attributes metrics to the initial page view even after a route change", () => {
    const tracker = trackers.create({ autoPageview: false });
    trackWebVitals(tracker);
    tracker.trackPageview("https://example.test/a");
    const first = tracker.pageviewId;
    tracker.trackPageview("https://example.test/b");
    report({ name: "CLS", value: 0.123456 });

    const event = sentEvents(fetchMock).at(-1);
    expect(event).toMatchObject({ name: "web.vital", url: "https://example.test/a" });
    expect(event?.props).toEqual({ pv_id: first, metric: "CLS", value: 0.1235, rating: "good", navigation_type: "navigate" });
    expect(validateEvent(event).ok).toBe(true);
  });

  it("subscribes to all five metrics and sends nothing while disabled", () => {
    trackWebVitals(trackers.create({ startDisabled: true }));
    expect([...callbacks.keys()].sort()).toEqual(["CLS", "FCP", "INP", "LCP", "TTFB"]);
    report({ name: "LCP", value: 1200 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("trackContext", () => {
  const contexts = (): unknown[] => sentEvents(fetchMock).filter((e) => e.name === "session.context").map((e) => e.session_id);

  it("sends one valid event per session, across reloads and tabs", () => {
    vi.useFakeTimers();
    const tracker = trackers.create();
    trackContext(tracker);
    trackContext(trackers.create()); // reload or second tab
    tracker.track("a");
    expect(contexts()).toHaveLength(1);

    vi.advanceTimersByTime(60 * 60 * 1000);
    tracker.track("b");
    expect(new Set(contexts()).size).toBe(2);
    expect(contexts()).toHaveLength(2);

    const event = sentEvents(fetchMock).find((e) => e.name === "session.context");
    expect(validateEvent(event).ok).toBe(true);
    expect(event?.props).toMatchObject({ language: "en-US", device: "desktop", timezone: expect.any(String) });
  });

  it("waits for consent", () => {
    const tracker = trackers.create({ startDisabled: true });
    trackContext(tracker);
    expect(window.localStorage.length).toBe(0);
    tracker.enable();
    expect(contexts()).toHaveLength(1);
  });
});

describe("parseUserAgent", () => {
  const webkit = "AppleWebKit/537.36 (KHTML, like Gecko)";
  it.each([
    ["Chrome", 143, "Windows", "desktop", `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/143.0.0.0 Safari/537.36`],
    ["Edge", 143, "Windows", "desktop", `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`],
    ["Opera", 120, "macOS", "desktop", `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit} Chrome/136.0.0.0 Safari/537.36 OPR/120.0.0.0`],
    ["Firefox", 146, "Linux", "desktop", "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0"],
    ["Safari", 26, "iOS", "mobile", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1"],
    ["Chrome", 143, "iOS", "mobile", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1"],
    ["Samsung Internet", 29, "Android", "mobile", `Mozilla/5.0 (Linux; Android 10; K) ${webkit} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`],
    ["Chrome", 143, "Android", "tablet", `Mozilla/5.0 (Linux; Android 10; K) ${webkit} Chrome/143.0.0.0 Safari/537.36`],
    ["Chrome", 143, "ChromeOS", "desktop", `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${webkit} Chrome/143.0.0.0 Safari/537.36`],
    ["Other", null, "Other", "desktop", "curl/8.0"],
  ])("%s %s on %s (%s)", (browser, browserVersion, os, device, ua) => {
    expect(parseUserAgent(ua)).toEqual({ browser, browserVersion, os, device });
  });

  it("recognises an iPad that claims to be a Mac", () => {
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
    expect(parseUserAgent(ua, 5)).toMatchObject({ os: "iOS", device: "tablet" });
    expect(parseUserAgent(ua, 0)).toMatchObject({ os: "macOS", device: "desktop" });
  });
});
