import type { EventProps, VantageEvent } from "@usevantage/core";

export interface TrackerOptions {
  /** Collector ingest URL, e.g. "https://analytics.example.com/api/event". */
  endpoint: string;
  /** Sent as a URL query param on every request (see below for why). Omit for a single-source collector that ignores it. */
  authKey?: string;
  /** Buffered events before an automatic flush. Default 10. */
  batchSize?: number;
  /** Max time between flushes, ms. Default 5000. */
  flushIntervalMs?: number;
  /**
   * `true` (default): one pageview when the tracker starts. `"spa"`: also one on every client-side
   * route change, by watching the History API, which works with any router that uses it (React
   * Router, Next.js, Angular Router). `false`: none; call `trackPageview` yourself.
   */
  autoPageview?: boolean | "spa";
  /** Inactivity before `session_id` rotates, ms. Default 1800000 (30 min). */
  sessionTimeoutMs?: number;
  /**
   * Keep unsent events in localStorage (newest 200; oldest dropped) so they survive the page and
   * are resent on the next load. An event leaves the queue once the collector gives a final answer
   * (2xx, or a 4xx other than 408/429); network errors, 408, 429 and 5xx keep it. Default false.
   */
  persistQueue?: boolean;
  /**
   * Send buffered events as one JSON array per request instead of one request per event. Needs a
   * collector on a `@usevantage/core` version whose `Handler.ingest` accepts arrays; an older one
   * rejects every batch with 400. Default false.
   */
  batch?: boolean;
  /**
   * Runs once per event, before it is buffered or stored. Return the event (edited or not) to keep
   * it, or null/undefined to drop it. Must be synchronous. If it throws, the event is dropped, so a
   * broken scrubber can't leak what it was meant to remove.
   */
  beforeSend?: (event: VantageEvent) => VantageEvent | null | undefined;
  /**
   * Start opted out: capture nothing and write nothing to storage until {@link Tracker.enable} is
   * called. The tracker doesn't remember consent, so call `enable()` on each page load that has it. Default false.
   */
  startDisabled?: boolean;
}

export interface Tracker {
  /** Records a pageview for `url` (default: current page) and starts a new `pageviewId`. `props` is app-defined, e.g. for queue routing. */
  trackPageview(url?: string, props?: EventProps): void;
  /** Records a custom event with the given name (lowercase dotted segments, e.g. "item.click"). `props` is app-defined, e.g. for queue routing. */
  track(name: string, props?: EventProps): void;
  /** Sends one `identify` event linking this visitor to `userId`, and stamps `user_id` on every later event (persisted in localStorage, so it survives reloads until `reset()`). */
  identify(userId: string): void;
  /** For logout: rotates both `session_id` and `anon_id` and forgets the `user_id`, so the next visitor isn't linked to the previous user. */
  reset(): void;
  /**
   * Registers a listener called just before each `trackPageview` replaces `pageviewId`,
   * so per-page work (e.g. flushing impressions) is still stamped with the old page view id.
   * Returns an unsubscribe function.
   */
  onBeforePageview(listener: () => void): () => void;
  /**
   * Registers a listener called with the session id when this page first uses a session: right away
   * if one is already in use, then whenever it changes. Runs after the event that started the session.
   * Returns an unsubscribe function.
   */
  onSession(listener: (sessionId: string) => void): () => void;
  /** Stops capture and drops events not sent yet (consent hook). */
  disable(): void;
  /**
   * Starts capture after `startDisabled` or {@link Tracker.disable}, firing the automatic pageview if
   * this page hasn't had one. Has no effect while the browser sends a privacy signal; see {@link Tracker.enabled}.
   */
  enable(): void;
  /**
   * Whether events are being captured. Always false while the browser sends Global Privacy Control
   * or Do Not Track: the tracker then captures nothing and removes what it had stored.
   */
  readonly enabled: boolean;
  /** Sends any buffered events immediately, bypassing batchSize/flushIntervalMs; resolves once every request has settled. */
  flush(): Promise<void>;
  /** Id of the current page view (also attached to later events as the `pv_id` prop, with a per-page-view `seq` counter starting at 0 on the pageview; each pageview also carries `prev_pv_id`, the page view before it in the same tab and session); undefined before the first pageview. */
  readonly pageviewId: string | undefined;
}

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const KEY_PREFIX = "vantage_";
const ANON_KEY = "vantage_anon_id";
const USER_KEY = "vantage_user_id";
const SESSION_KEY = "vantage_session";
const PV_KEY = "vantage_pv";
const QUEUE_KEY = "vantage_queue";
const MAX_PERSISTED = 200;
const MAX_WAITING = 200;
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_RETRIES = 8;
// Browsers cap the total of in-flight beacon/keepalive bodies at 64 KiB.
const MAX_REQUEST_BYTES = 60_000;
const MAX_REQUEST_EVENTS = 50;

function uuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Fallback for non-secure contexts (randomUUID is HTTPS-only): RFC 4122 v4 shape from Math.random.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Global Privacy Control, or its predecessor Do Not Track (including the old `window.doNotTrack` and "yes" forms). */
function hasPrivacySignal(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: unknown; doNotTrack?: unknown };
  const dnt = nav.doNotTrack ?? (window as { doNotTrack?: unknown }).doNotTrack;
  return nav.globalPrivacyControl === true || dnt === "1" || dnt === "yes";
}

interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  /** Removes every key this library wrote. */
  purge(): void;
}

/**
 * Web Storage with an in-memory fallback — storage can throw (Safari private mode, blocked
 * cookies, quota). Memory is used only for keys whose write failed, so other tabs' writes
 * and removals are always seen for the rest.
 */
function createStorage(area: () => Storage): KeyValueStore {
  const memory = new Map<string, string>();
  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  return {
    get: (key) => memory.get(key) ?? attempt(() => area().getItem(key)) ?? null,
    set(key, value) {
      try {
        area().setItem(key, value);
        memory.delete(key);
      } catch {
        memory.set(key, value);
      }
    },
    remove(key) {
      memory.delete(key);
      attempt(() => area().removeItem(key));
    },
    purge() {
      memory.clear();
      attempt(() => {
        const storage = area();
        for (const key of Object.keys(storage)) if (key.startsWith(KEY_PREFIX)) storage.removeItem(key);
      });
    },
  };
}

/** Calls `onRoute` after every client-side route change made through the History API. */
function watchRoutes(onRoute: () => void): void {
  // Hash routers keep the route in "#/path"; any other hash is an in-page anchor.
  const hashRoute = (u: URL): string => (/^#!?\//.test(u.hash) ? u.hash : "");
  const full = (u: URL): string => u.pathname + u.search + hashRoute(u);
  // Apps sync filters and scroll state into the query with replaceState, so there only a new path is a new page.
  const pathOnly = (u: URL): string => u.pathname + hashRoute(u).split("?")[0];

  let last = new URL(window.location.href);
  function check(key: (u: URL) => string): void {
    const now = new URL(window.location.href);
    const changed = key(now) !== key(last);
    last = now;
    if (!changed) return;
    try {
      onRoute();
    } catch (err) {
      console.error("vantage: pageview failed", err); // never break the app's navigation
    }
  }

  for (const [method, key] of [["pushState", full], ["replaceState", pathOnly]] as const) {
    const original = window.history[method];
    window.history[method] = function (this: History, ...args: Parameters<History["pushState"]>): void {
      original.apply(this, args);
      check(key);
    };
  }
  window.addEventListener("popstate", () => check(full));
}

/** Events whose last send failed, waiting for their next attempt. */
interface WaitingRequest {
  events: VantageEvent[];
  retries: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Events are buffered and flushed together: one request per event by
 * default, or JSON arrays with `batch`. A request that fails for a
 * temporary reason is retried with backoff while the page is open;
 * stores ignore an `event_id` they already have, so resending is safe.
 * The auth key travels as a URL query param rather than a
 * header because navigator.sendBeacon can't set custom headers, and both
 * transports need to authenticate the same way.
 *
 * Visitor, user and session ids are read from localStorage for every
 * event, so tabs stay in step after a login, a logout or a session
 * rotation in any of them.
 *
 * Captures nothing while the browser sends Global Privacy Control or Do
 * Not Track; there is no option to override that.
 *
 * @param options - Endpoint, auth key, and batching/session config.
 * @returns A {@link Tracker}; it has already fired an initial pageview unless `autoPageview` is false or it starts disabled.
 */
export function createTracker(options: TrackerOptions): Tracker {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
  const ingestUrl = options.authKey === undefined ? options.endpoint : `${options.endpoint}?key=${encodeURIComponent(options.authKey)}`;
  const autoPageview = options.autoPageview ?? true;
  const persist = options.persistQueue ?? false;
  // Identity is shared by all tabs; the page view chain belongs to one tab.
  const shared = createStorage(() => window.localStorage);
  const perTab = createStorage(() => window.sessionStorage);

  let enabled = !options.startDisabled;
  let buffer: VantageEvent[] = [];
  const waiting = new Set<WaitingRequest>();
  let resentPersisted = false;
  /** Set by `identify` while capture is off; applied once it starts. */
  let pendingUserId: string | undefined;

  let pageviewId: string | undefined;
  let pageviewAnonId: string | undefined;
  let seq = 0;
  /** URL of each page view in this page load, so an event always carries the URL its `pv_id` was recorded with. */
  const pageviewUrls = new Map<string, string>();
  let lastPageviewUrl: string | undefined;
  let currentSessionId: string | undefined;
  const beforePageview = new Set<() => void>();
  const sessionListeners = new Set<(sessionId: string) => void>();

  const active = (): boolean => enabled && !hasPrivacySignal();

  function readAnonId(): string {
    let id = shared.get(ANON_KEY);
    if (!id) {
      id = uuid();
      shared.set(ANON_KEY, id);
    }
    return id;
  }

  /** Returns the live session id, rotating it first if no tab was active within the timeout. */
  function touchSession(now: number): string {
    let id: string | undefined;
    try {
      const parsed = JSON.parse(shared.get(SESSION_KEY) ?? "null") as { id?: unknown; lastActivity?: unknown } | null;
      if (parsed && typeof parsed.id === "string" && typeof parsed.lastActivity === "number" && now - parsed.lastActivity <= sessionTimeoutMs) {
        id = parsed.id;
      }
    } catch {
      // corrupt value — start a fresh session
    }
    id ??= uuid();
    shared.set(SESSION_KEY, JSON.stringify({ id, lastActivity: now }));
    return id;
  }

  /** Builds an event and stamps ids. Touches storage, so only call it while `active()`. */
  function base(type: VantageEvent["type"], url: string, props?: EventProps): VantageEvent {
    const now = Date.now();
    const anonId = readAnonId();
    // Another tab logged out: this tab's page view belongs to the previous visitor.
    if (pageviewId && pageviewAnonId !== anonId) pageviewId = undefined;
    const userId = shared.get(USER_KEY) || undefined;
    // `props` may name an earlier page view (e.g. web vitals of the initial load); `seq` only orders the current one.
    const pvId = props?.pv_id ?? pageviewId;
    const merged: EventProps = { ...(pvId ? { pv_id: pvId } : {}), ...(pvId && pvId === pageviewId ? { seq: seq++ } : {}), ...props };
    return {
      v: 2,
      type,
      event_id: uuid(),
      anon_id: anonId,
      session_id: touchSession(now),
      ...(userId ? { user_id: userId } : {}),
      // Events belong to their page view, not to wherever the router has since moved
      // (page.leave and flushed impressions fire after the URL has already changed).
      url: pageviewUrls.get(String(pvId)) ?? url,
      timestamp: now,
      ...(Object.keys(merged).length > 0 ? { props: merged } : {}),
    };
  }

  // ponytail: whole-list read-modify-write on every change (<= 200 small events), and two tabs
  // can race on it. Both are harmless: a lost entry is lost best-effort delivery, and
  // event_id makes any resend a no-op. Add per-event keys if that ever matters.
  function readQueue(): VantageEvent[] {
    try {
      const parsed: unknown = JSON.parse(shared.get(QUEUE_KEY) ?? "[]");
      return Array.isArray(parsed) ? (parsed as VantageEvent[]).filter((e) => typeof e === "object" && e !== null) : [];
    } catch {
      return [];
    }
  }

  function writeQueue(events: VantageEvent[]): void {
    shared.set(QUEUE_KEY, JSON.stringify(events.slice(-MAX_PERSISTED)));
  }

  function forget(events: VantageEvent[]): void {
    if (!persist) return;
    const settled = new Set(events.map((e) => e.event_id));
    writeQueue(readQueue().filter((e) => !settled.has(e.event_id)));
  }

  function applyBeforeSend(event: VantageEvent): VantageEvent | null | undefined {
    if (!options.beforeSend) return event;
    try {
      return options.beforeSend(event);
    } catch (err) {
      console.error("vantage: beforeSend threw, event dropped", err);
      return null;
    }
  }

  function enqueue(built: VantageEvent): void {
    const sessionId = built.session_id;
    const event = applyBeforeSend(built);
    if (event) {
      if (persist) writeQueue([...readQueue(), event]);
      buffer.push(event);
      // A hidden page may be unloaded at any moment, so don't wait for the batch to fill.
      if (document.visibilityState === "hidden") void flush(true);
      else if (buffer.length >= batchSize) void flush(false);
    }
    if (sessionId !== currentSessionId) {
      currentSessionId = sessionId;
      for (const listener of [...sessionListeners]) listener(sessionId);
    }
  }

  /** The tab's previous page view, if it was in this same session; reset() and inactivity end the chain. */
  function previousPageview(sessionId: string): string | undefined {
    try {
      const prev = JSON.parse(perTab.get(PV_KEY) ?? "null") as { id?: unknown; session?: unknown } | null;
      return prev && prev.session === sessionId && typeof prev.id === "string" ? prev.id : undefined;
    } catch {
      return undefined;
    }
  }

  function trackPageview(url: string = window.location.href, props?: EventProps): void {
    for (const listener of [...beforePageview]) listener();
    if (!active()) {
      pageviewId = undefined; // the page being left is over, even though the new one isn't recorded
      return;
    }
    const session = touchSession(Date.now());
    const prev = previousPageview(session);
    // Only the first page view came from document.referrer; it never changes during client-side navigation.
    const referrer = lastPageviewUrl ?? (document.referrer || null);
    pageviewId = uuid();
    pageviewAnonId = readAnonId();
    perTab.set(PV_KEY, JSON.stringify({ id: pageviewId, session }));
    seq = 0;
    pageviewUrls.set(pageviewId, url);
    lastPageviewUrl = url;
    enqueue({ ...base("pageview", url, { ...(prev ? { prev_pv_id: prev } : {}), ...props }), referrer });
  }

  function track(name: string, props?: EventProps): void {
    if (active()) enqueue({ ...base("custom", window.location.href, props), name });
  }

  function identify(id: string): void {
    if (!active()) {
      pendingUserId = id;
      return;
    }
    shared.set(USER_KEY, id);
    enqueue(base("identify", window.location.href));
  }

  /** Splits events into requests: one each, or arrays that fit the beacon/keepalive budget. */
  function toRequests(events: VantageEvent[]): VantageEvent[][] {
    if (!options.batch) return events.map((event) => [event]);
    const requests: VantageEvent[][] = [];
    let bytes = Infinity;
    for (const event of events) {
      const size = new Blob([JSON.stringify(event)]).size + 1;
      const current = requests[requests.length - 1];
      if (!current || current.length >= MAX_REQUEST_EVENTS || bytes + size > MAX_REQUEST_BYTES) {
        requests.push([event]);
        bytes = size;
      } else {
        current.push(event);
        bytes += size;
      }
    }
    return requests;
  }

  function retryLater(events: VantageEvent[], retries: number, retryAfterMs = 0): void {
    // Given up or consent withdrawn. With persistQueue the events are still stored for the next load.
    if (retries >= MAX_RETRIES || !active()) return;
    const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retries);
    // +/-50% jitter so visitors don't all come back at once after an outage.
    const delay = Math.max(retryAfterMs, backoff * (0.5 + Math.random()));
    const entry: WaitingRequest = {
      events,
      retries,
      timer: setTimeout(() => {
        waiting.delete(entry);
        void transmit(events, false, retries + 1);
      }, delay),
    };
    waiting.add(entry);
    let total = 0;
    for (const w of waiting) total += w.events.length;
    for (const oldest of waiting) {
      if (total <= MAX_WAITING) break;
      clearTimeout(oldest.timer);
      waiting.delete(oldest);
      total -= oldest.events.length;
    }
  }

  function retryNow(useBeacon: boolean): void {
    const due = [...waiting];
    waiting.clear();
    for (const { events, retries, timer } of due) {
      clearTimeout(timer);
      void transmit(events, useBeacon, retries + 1);
    }
  }

  function transmit(events: VantageEvent[], useBeacon: boolean, retries = 0): Promise<void> {
    if (!active()) return Promise.resolve();
    const body = JSON.stringify(options.batch ? events : events[0]);
    if (useBeacon && navigator.sendBeacon) {
      // The browser reports only whether it queued the beacon, not whether the
      // collector accepted it; `false` (over the size limit etc.) is a failed send.
      if (navigator.sendBeacon(ingestUrl, body)) forget(events);
      else retryLater(events, retries);
      return Promise.resolve();
    }
    return fetch(ingestUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).then(
      (res) => {
        // Any other 4xx will never succeed on retry (bad key, invalid event).
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          const seconds = Number(res.headers.get("Retry-After"));
          retryLater(events, retries, seconds > 0 ? Math.min(seconds, 3600) * 1000 : 0);
        } else {
          forget(events);
        }
      },
      () => retryLater(events, retries),
    );
  }

  function flush(useBeacon: boolean): Promise<void> {
    const events = buffer;
    buffer = [];
    return Promise.all(toRequests(events).map((request) => transmit(request, useBeacon))).then(() => undefined);
  }

  /** Runs whenever capture turns on: at creation, or on the first `enable()`. */
  function start(): void {
    if (!active()) return;
    // Resend what an earlier page load couldn't deliver; the collector dedupes by event_id.
    if (persist && !resentPersisted) {
      resentPersisted = true;
      for (const request of toRequests(readQueue())) void transmit(request, false);
    }
    const userId = pendingUserId;
    pendingUserId = undefined;
    if (userId !== undefined) shared.set(USER_KEY, userId); // before the pageview, so it carries user_id
    if (autoPageview && !pageviewId) trackPageview();
    if (userId !== undefined) identify(userId);
  }

  if (hasPrivacySignal()) {
    shared.purge();
    perTab.purge();
  }

  setInterval(() => void flush(false), flushIntervalMs);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    retryNow(true); // before flush, so a beacon refused there isn't resent straight away
    void flush(true);
  });
  window.addEventListener("online", () => retryNow(false));
  if (autoPageview === "spa") watchRoutes(() => trackPageview());
  start();

  return {
    trackPageview,
    track,
    identify,
    reset() {
      // Fresh ids are made with the next event, in whichever tab it happens; until then nothing is stored.
      for (const key of [ANON_KEY, USER_KEY, SESSION_KEY]) shared.remove(key);
      perTab.remove(PV_KEY);
      pendingUserId = undefined;
      pageviewId = undefined;
      pageviewUrls.clear();
    },
    onBeforePageview(listener) {
      beforePageview.add(listener);
      return () => void beforePageview.delete(listener);
    },
    onSession(listener) {
      sessionListeners.add(listener);
      if (currentSessionId !== undefined && active()) listener(currentSessionId);
      return () => void sessionListeners.delete(listener);
    },
    disable() {
      enabled = false;
      buffer = [];
      for (const { timer } of waiting) clearTimeout(timer);
      waiting.clear();
      if (persist) shared.remove(QUEUE_KEY); // withdrawn consent: nothing may be sent later
    },
    enable() {
      if (enabled) return;
      enabled = true;
      start();
    },
    get enabled() {
      return active();
    },
    flush: () => flush(false),
    get pageviewId() {
      return pageviewId;
    },
  };
}
