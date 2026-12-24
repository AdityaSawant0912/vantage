---
title: The Tracker
description: Client-side event capture — options, batching, delivery, custom events.
sidebar:
  order: 2
---

`@usevantage/tracker` is the script you drop into a page to send events to a Vantage collector (see [Getting Started](/guides/getting-started/) for the server side).

## Install

```ts
import { createTracker } from "@usevantage/tracker";

const tracker = createTracker({
  endpoint: "https://analytics.example.com/api/event",
  authKey: "your-auth-key",
});
```

Or drop the IIFE build straight into HTML — no bundler needed. It exposes a `Vantage` global:

```html
<script src="https://unpkg.com/@usevantage/tracker/dist/index.global.js"></script>
<script>
  const tracker = Vantage.createTracker({
    endpoint: "https://analytics.example.com/api/event",
    authKey: "your-auth-key",
  });
</script>
```

## Options

| Option            | Required | Default | Notes                                                                 |
| ------------------ | -------- | ------- | ---------------------------------------------------------------------- |
| `endpoint`         | yes      | —       | Your collector's ingest URL.                                          |
| `authKey`          | no       | —       | Identifies the source. Sent as `?key=` on every request — see below. Omit it for a [single-source collector](/guides/best-practices/#single-source-mode). |
| `batchSize`        | no       | `10`    | Events buffered client-side before an automatic flush.                |
| `flushIntervalMs`  | no       | `5000`  | Max time between flushes, regardless of buffer size.                  |
| `autoPageview`     | no       | `true`  | `true`: one pageview on creation. `"spa"`: also one per client-side route change, see [Single-page apps](#single-page-apps). `false`: none, call `trackPageview()` yourself. |
| `sessionTimeoutMs` | no       | `1800000` | Inactivity before `session_id` rotates. See [Identity & sessions](/guides/identity-and-sessions/). |
| `persistQueue`     | no       | `false` | Keep unsent events in `localStorage` so they survive the page and are resent on the next load. See [Delivery](#how-delivery-actually-works). |
| `batch`            | no       | `false` | Send buffered events as one array per request. Needs a collector that accepts arrays, see [Batching](#batching). |
| `beforeSend`       | no       | —       | Edit or drop each event before it is stored or sent, see [Editing events](#editing-or-dropping-events-with-beforesend). |
| `startDisabled`    | no       | `false` | Capture and store nothing until `enable()`, see [Consent](#consent-and-privacy-signals). |

## Tracking events

```ts
tracker.trackPageview(); // uses window.location.href
tracker.trackPageview("https://example.com/other-page"); // explicit URL

tracker.track("signup_clicked");
tracker.track("checkout_completed");

await tracker.flush(); // force-send whatever's buffered; resolves once the requests settle
```

Custom event names must be lowercase dotted segments (`item.click`, `signup_clicked`), up to 64 characters.

`createTracker` fires a pageview automatically on creation — you don't need to call `trackPageview()` yourself on page load. For client-side routing, see [Single-page apps](#single-page-apps).

Every `trackPageview` starts a new page view id. It is readable as `tracker.pageviewId` and attached to later events as the `pv_id` prop. Every event in a page view also carries `seq`, a counter that starts at 0 on the pageview, so you can order events by what the visitor did rather than by arrival. Each pageview carries `prev_pv_id`, the page view it followed in the same tab and session (kept in `sessionStorage`, so it survives reloads); it is absent on the first page view of a tab or session and after `reset()`. `referrer` is `document.referrer` on the first page view after a page load, and the previous page's URL after that. Non-pageview events (including `page.leave`) carry the `url` of the page view they belong to, not wherever the router has moved by the time they fire.

## Single-page apps

```ts
createTracker({ endpoint, autoPageview: "spa" });
```

This records a pageview on load and on every client-side route change. It watches the browser's History API rather than a specific router, so the same option covers React Router, Next.js and Angular Router.

- A changed path or query counts as a new page for `pushState` and back/forward. For `replaceState` only a changed path does, because apps also use it to sync filters into the query.
- In-page anchors (`#section`) don't count; hash routes (`#/users`) do.
- A redirect done by rendering, such as React Router's `<Navigate replace>`, is two route changes and records two pageviews.

If you need something else, use `autoPageview: false` and call `trackPageview()` from your router. Don't combine that with `"spa"`, or each route is counted twice.

**React:** create the tracker once in its own browser-only module, not inside a component. React's Strict Mode runs effects twice in development, which would create two trackers.

```ts
// tracker.ts, imported from your client entry point
export const tracker = createTracker({ endpoint, autoPageview: "spa" });
```

In Next.js that module must not run on the server. Import it from a client component's effect: `useEffect(() => void import("./tracker"), [])`; a module runs only once, however often it is imported.

**Angular:** create it outside Angular's zone. The tracker's flush timer otherwise triggers change detection and keeps the app from ever becoming stable. (Zoneless apps don't need the wrapper, but it does no harm.)

```ts
export const TRACKER = new InjectionToken<Tracker>("tracker", {
  providedIn: "root",
  factory: () => inject(NgZone).runOutsideAngular(() => createTracker({ endpoint, autoPageview: "spa" })),
});
```

Inject `TRACKER` in the root component so it exists before the first navigation.

## Identity

```ts
tracker.identify("user-42"); // once, at sign-in; later events carry user_id
tracker.reset();             // at logout: new anon_id and session_id, user_id forgotten
```

See [Identity & sessions](/guides/identity-and-sessions/) for how the ids work.

## Consent and privacy signals

The tracker captures nothing while the browser sends **[Global Privacy Control](https://www.w3.org/TR/gpc/)** (`navigator.globalPrivacyControl`) or its older predecessor **Do Not Track** (`navigator.doNotTrack`). It sends no events, stores no ids, and removes any it stored on an earlier visit. There is no option to override this, and `enable()` doesn't either. `tracker.enabled` is `false` in that case, which is the first thing to check if you see no events in your own browser: some privacy-focused browsers and extensions send the signal.

To ask for consent first, start opted out:

```ts
const tracker = createTracker({ endpoint, startDisabled: true });

if (userHasConsented()) tracker.enable(); // on every page load that has consent
onConsentWithdrawn(() => tracker.disable()); // stops capture, drops unsent events
```

- Until `enable()`, nothing is sent or stored.
- `enable()` then fires the automatic pageview for the current page, unless `autoPageview` is `false`. An `identify()` made earlier takes effect at that point.
- The tracker doesn't remember the visitor's choice; your consent tool does.
- `disable()` stops capture but leaves the visitor's ids stored. Call `reset()` as well to remove them.

## Editing or dropping events with `beforeSend`

```ts
createTracker({
  endpoint,
  beforeSend(event) {
    if (event.url.includes("/admin")) return null; // drop
    const strip = (u: string) => u.split("?")[0]!;
    return { ...event, url: strip(event.url), referrer: event.referrer && strip(event.referrer) };
  },
});
```

The tracker sends full URLs, so use this if yours can contain tokens or personal data. Clean `referrer` as well as `url`: in a single-page app it holds the previous page's URL.

It runs once per event, before the event is buffered or written to `persistQueue`, and must be synchronous. If it throws, the event is dropped and the error logged.

## Impressions, visible time and clicks (optional modules)

These two opt-in subpath exports sit beside the core tracker, as do [web vitals and device context](#web-vitals-and-device-context-optional-modules). The drop-in IIFE build includes none of them.

### `@usevantage/tracker/visibility`

A low-level wrapper around `IntersectionObserver` that measures how long each element is visible. It sends no events and doesn't depend on the tracker, so you can use it on its own.

```ts
import { createVisibilityObserver } from "@usevantage/tracker/visibility";

const vis = createVisibilityObserver({
  idleMs: 30000,
  onEnd: (m, reason) => {
    // m: { el, key, firstSeenAt, visibleMs, maxVisiblePct }
    // reason: "stopped" | "hidden" | "manual"
  },
});

const stop = vis.observe(el, { key: "post:665f" });
stop(); // ends this element's measurement
vis.endAll("manual"); // ends every open measurement, e.g. on a page change
```

- One shared `IntersectionObserver` per instance (thresholds `0, 0.25, 0.5, 0.75, 1`).
- Time accrues only while the element intersects **and** the page is visible, the window is focused, and the last input (pointer, key, wheel, touch, scroll) was within `idleMs`. Scroll-backs add up within one measurement.
- A measurement ends on `stop()`, on `endAll()`, or when the page hides. After `endAll("manual")` or a hide/show cycle, an element still on screen starts a fresh measurement.
- An element that was never seen never fires `onEnd`.
- Without `IntersectionObserver`, `isSupported()` is `false`, `observe` returns a no-op `stop`, and `onEnd` never fires.
- `createActivityClock({ idleMs })` exposes the active-time clock on its own; pass one to several observers through `deps.clock` to share it. `deps` also accepts `IntersectionObserver` and `now`, which keeps tests deterministic.

### `@usevantage/tracker/items`

Builds on the visibility module and a tracker to emit three events, with no framework dependency:

```ts
import { createItemTracker } from "@usevantage/tracker/items";

const items = createItemTracker(tracker, { idleMs: 30000 });

const stop = items.observe(el, {
  itemType: "post", itemId: "665f", placement: "feed", feed: "news", position: 7,
});
items.trackClicks(document.body); // delegated: reads data-vantage-type / -id / -action
stop(); // emits this element's impression and flushes
```

| Event | When | Props |
| --- | --- | --- |
| `item.impression` | `stop()`, the page view changes, or the page hides | `item_type`, `item_id`, `placement`, `feed`, `position`, `first_seen_at`, `visible_ms`, `max_visible_pct`, `end_reason` |
| `item.click` | a click inside an element with `data-vantage-type` and `data-vantage-id` | `item_type`, `item_id`, `action` (from `data-vantage-action`) |
| `page.leave` | the page view changes or the page hides (or `items.endPage()`) | `active_ms`, `max_scroll_pct`, `exit_kind` (`navigation`, `hidden` or `manual`) |

Values are raw measurements: whether an impression counts as "viewable" is decided where you read the data, not in the browser. Each event is one flat row, one event per item, so `props` stays within its limits.

The module listens for `tracker.trackPageview()` (through `tracker.onBeforePageview`) so impressions and `page.leave` are stamped with the page view they belong to. Routers usually change the URL before they unmount the old page, so an element from the old page that is stopped within a second of the route change isn't reported again for the new one. If your router changes pages without calling `trackPageview`, call `items.endPage()` yourself. `page.leave` also fires each time the tab is hidden, not only on close, so expect more than one per page view.

#### Recipe: Angular directive

Framework wrappers aren't shipped; this is the whole thing for Angular:

```ts
@Directive({ selector: "[skTrackItem]", standalone: true })
export class TrackItemDirective implements OnInit, OnDestroy {
  @Input({ required: true }) skTrackItem!: ItemMeta;
  private stop?: () => void;

  constructor(private el: ElementRef<HTMLElement>, private items: ItemTracker) {} // provide ItemTracker from createItemTracker(tracker)

  ngOnInit() { this.stop = this.items.observe(this.el.nativeElement, this.skTrackItem); }
  ngOnDestroy() { this.stop?.(); }
}
```

```html
<article [skTrackItem]="{ itemType: 'post', itemId: post.id, feed: 'news', position: i }">…</article>
```

Create the tracker as shown in [Single-page apps](#single-page-apps).

## Web vitals and device context (optional modules)

```ts
import { trackWebVitals } from "@usevantage/tracker/vitals";
import { trackContext } from "@usevantage/tracker/context";

trackWebVitals(tracker);
trackContext(tracker);
```

Call each once, right after creating the tracker.

| Event | When | Props |
| --- | --- | --- |
| `web.vital` | once per metric; LCP, INP and CLS when the page is hidden | `metric` (`LCP`, `INP`, `CLS`, `FCP`, `TTFB`), `value` (ms; unitless for CLS), `rating` (`good`, `needs-improvement`, `poor`), `navigation_type` |
| `session.context` | once per session, shared by all tabs | `browser`, `browser_version`, `os`, `device` (`desktop`, `mobile`, `tablet`), `screen`, `viewport`, `language`, `timezone` |

- Web vitals are measured with Google's [`web-vitals`](https://github.com/GoogleChrome/web-vitals) library. They describe the page load, so in a single-page app they carry the `pv_id` and `url` of the first page view. Browsers that don't support a metric don't report it. A page restored from the back/forward cache can report a metric again.
- Device details are sent once per session instead of on every event. Join them to other events by `session_id`.
- Country needs the visitor's IP address, which the browser doesn't know. [Add it in the collector](/guides/best-practices/#adding-country).

## Custom fields with `props`

Both methods take an optional `props` bag for app-defined fields — `category`, `action`, `label`, `cookies`, or anything else — values must be `string | number | boolean | null`:

```ts
tracker.track("checkout_completed", { category: "checkout", value: 42 });
tracker.trackPageview(undefined, { experiment: "pricing-v2" });
```

`props` is also how you drive per-event queue routing on the collector side — see [`createRoutingQueueAdapter`](/guides/adapters/#routing-events-to-different-queues-by-props).

## How delivery actually works

Events are buffered in memory and flushed together when `batchSize` or `flushIntervalMs` is hit. By default a flush sends one request per event.

### Batching

```ts
createTracker({ endpoint, authKey, batch: true });
```

With `batch`, a flush sends a JSON array instead: up to 50 events or about 60 KB per request, so it fits the browser's limit for requests that outlive the page.

**Update the collector before turning this on.** `Handler.ingest` accepts arrays from the same `@usevantage/core` release that added this option; older versions answer `400`, and the tracker drops what gets a `400`. If your transport caps the raw request size, allow at least 64 KB. See [Handling `IngestResult`](/guides/best-practices/#handling-ingestresult) for how partly invalid batches are reported.

The auth key travels as a URL query param (`?key=...`) rather than a header, because `navigator.sendBeacon` — used for the tab-close flush — can't set custom headers, and both transports need to authenticate the same way. If your collector sits behind something that strips query strings or logs full URLs (careful with the latter — see [Best practices](/guides/best-practices/#dont-log-auth-keys)), account for that.

Two delivery paths:

- **Normal flush** (interval elapsed, or `batchSize` reached, or `flush()` called): `fetch` with `keepalive: true`.
- **Tab hidden** (`visibilitychange` → `hidden`, e.g. closing or backgrounding the tab): `navigator.sendBeacon`, which survives page unload in a way a normal `fetch` might not. Events tracked while the page is already hidden skip the buffer and go out immediately the same way.

### Retries

A send that fails for a temporary reason (network error, `408`, `429`, `5xx`, or a `sendBeacon` the browser refused) is retried while the page is open, up to 8 times over roughly 10 minutes, with growing and randomised delays. It retries at once when the browser comes back online, and hands waiting events to `sendBeacon` when the page is hidden. At most 200 events wait; the oldest are dropped first. Any other `4xx` is final.

A `Retry-After` header in seconds is respected, but for a collector on another origin the browser only shows it if the response also has `Access-Control-Expose-Headers: Retry-After`.

Events still waiting when the page closes are lost unless you turn on `persistQueue`.

### `persistQueue`

```ts
createTracker({ endpoint, authKey, persistQueue: true });
```

Every event is written to `localStorage` (`vantage_queue`) when it is tracked and removed once delivery is settled. On the next page load the tracker resends whatever is still there.

- **Removed:** the collector answered `2xx`, or a final `4xx` (a bad key or invalid event will never succeed, so retrying is pointless), or the browser accepted a `sendBeacon`.
- **Kept:** a network error, `408`, `429` or `5xx`, or a `sendBeacon` the browser refused.
- **Capped at 200 events**; the oldest are dropped first.
- **Resent on the next load**, in addition to the in-page retries above. A visitor who never comes back never delivers.
- **Safe to resend:** every event keeps its `event_id`, and stores are [idempotent by `event_id`](/guides/adapters/#storeadapter), so a resend that did arrive the first time doesn't duplicate. A `sendBeacon` that the browser queued but the network dropped is the one case this can't recover, because the browser doesn't report the outcome.
- **Consent:** `disable()` also clears the persisted queue, so events captured before consent was withdrawn are never sent later.
- Events keep the `timestamp` they were captured with, so late arrivals are still placed at the right time; use `receivedAt` to see when the collector got them.
- If `localStorage` is blocked, the queue falls back to memory and is lost with the page, like everything else the tracker stores.

## Custom events need a name

```ts
tracker.track("signup_clicked"); // fine
tracker.track(""); // rejected by validateEvent — Handler.ingest returns 400
```

`type: "custom"` requires a valid `name` (lowercase dotted segments); `type: "pageview"` doesn't use `name` at all. Both share the same `VantageEvent` shape validated by `@usevantage/core`'s `validateEvent` — see [`api/core/functions/validateEvent`](/api/core/functions/validateEvent/) for the full rule set.

## Schema version

Every event the tracker sends carries `v: 2` (`EVENT_SCHEMA_VERSION`). If you upgrade `@usevantage/tracker` and `@usevantage/core` independently — likely, since the tracker ships to browsers on your own release cadence while the collector deploys separately — a version mismatch fails validation loudly (`400`, "unsupported schema version") instead of silently misparsing. Keep both packages' major versions in step across a schema bump.
