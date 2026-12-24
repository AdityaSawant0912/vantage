---
"@usevantage/tracker": minor
---

**Changed behavior**

- Nothing is captured or stored while the browser sends Global Privacy Control or Do Not Track. Expect lower counts from those visitors. This can't be turned off; `tracker.enabled` reports it.
- Failed sends (network error, 408, 429, 5xx, refused beacon) are now retried with backoff while the page is open. 408 and 429 no longer discard the event.
- `referrer` on later page views of a single-page app is the previous page's URL, instead of repeating `document.referrer` on every route change.
- Open tabs now share identity live: a login, logout or session rotation in one tab applies to the others' next event.

**New**

- `autoPageview: "spa"` records client-side route changes for any router built on the History API (React Router, Next.js, Angular Router).
- `beforeSend` edits or drops events before they are stored or sent.
- `startDisabled` captures and stores nothing until `enable()`.
- `batch` sends events as one array per request. Update the collector's `@usevantage/core` first.
- `@usevantage/tracker/vitals` reports web vitals; `@usevantage/tracker/context` reports browser, OS and device once per session.
- `tracker.onSession` and `tracker.enabled`.

**Fixed**

- `prev_pv_id` (added in 5.1.0) now links only page views of the same tab and session. It was kept in `localStorage`, so a page could be chained to one open in another tab, or to a visit long past. It now lives in `sessionStorage` and is absent on the first page view of a tab or session.
- `@usevantage/tracker/items` no longer reports elements of the previous page as impressions of the new one when a router unmounts them after changing the URL.
