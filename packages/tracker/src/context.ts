import type { Tracker } from "./tracker.js";

/** What a user agent string says about the visitor's browser. */
export interface UserAgentInfo {
  browser: string;
  /** Major version, or null if unknown. */
  browserVersion: number | null;
  os: string;
  device: "desktop" | "mobile" | "tablet";
}

const SENT_KEY = "vantage_context_session";

// Order matters: most browsers also claim to be Chrome and Safari.
const BROWSERS: Array<[name: string, pattern: RegExp]> = [
  ["Edge", /Edg(?:e|A|iOS)?\/(\d+)/],
  ["Opera", /(?:OPR|OPiOS|OPT)\/(\d+)/],
  ["Samsung Internet", /SamsungBrowser\/(\d+)/],
  ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/],
  ["Chrome", /(?:Chrome|CriOS)\/(\d+)/],
  ["Safari", /Version\/(\d+).*Safari\//],
];
const SYSTEMS: Array<[name: string, pattern: RegExp]> = [
  ["iOS", /iPhone|iPad|iPod/],
  ["Android", /Android/],
  ["Windows", /Windows/],
  ["ChromeOS", /CrOS/],
  ["macOS", /Macintosh/],
  ["Linux", /Linux/],
];

/**
 * Reads browser, OS and device type from a user agent string. Covers the
 * common browsers; anything else is "Other". No DOM access.
 *
 * @param ua - User agent string.
 * @param maxTouchPoints - `navigator.maxTouchPoints`; tells an iPad from the Mac it claims to be.
 */
export function parseUserAgent(ua: string, maxTouchPoints = 0): UserAgentInfo {
  const [browser, pattern] = BROWSERS.find(([, re]) => re.test(ua)) ?? ["Other", undefined];
  const version = pattern?.exec(ua)?.[1];
  const disguisedIpad = /Macintosh/.test(ua) && maxTouchPoints > 1;
  const os = disguisedIpad ? "iOS" : (SYSTEMS.find(([, re]) => re.test(ua))?.[0] ?? "Other");
  const tablet = disguisedIpad || /iPad/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua));
  return {
    browser,
    browserVersion: version ? Number(version) : null,
    os,
    device: tablet ? "tablet" : /Mobi/.test(ua) ? "mobile" : "desktop",
  };
}

/**
 * Sends one `session.context` event per session with props `browser`,
 * `browser_version`, `os`, `device`, `screen`, `viewport`, `language` and
 * `timezone`. Join it to other events by `session_id`.
 *
 * Country isn't included: the browser doesn't know it. The collector can
 * add it to this event from the request's IP address.
 *
 * @param tracker - Tracker the event is sent through.
 * @returns A function that stops sending it for later sessions.
 */
export function trackContext(tracker: Tracker): () => void {
  return tracker.onSession((sessionId) => {
    // Shared by all tabs, and survives reloads within the session.
    try {
      if (window.localStorage.getItem(SENT_KEY) === sessionId) return;
      window.localStorage.setItem(SENT_KEY, sessionId);
    } catch {
      // Storage blocked: the session id doesn't outlive the page either, so one per page is right.
    }
    const { browser, browserVersion, os, device } = parseUserAgent(navigator.userAgent, navigator.maxTouchPoints);
    tracker.track("session.context", {
      browser,
      browser_version: browserVersion,
      os,
      device,
      screen: `${window.screen.width}x${window.screen.height}`,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    });
  });
}
