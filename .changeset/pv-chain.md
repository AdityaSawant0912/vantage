---
"@usevantage/tracker": minor
---

Page views are now chained and events ordered client-side. Every event inside a page view carries a `seq` prop (0 on the pageview, then 1, 2, … in the order the visitor triggered them), and every pageview carries `prev_pv_id`, the `pv_id` of the previous page view in the same tab and session. The chain is kept in `sessionStorage`, so it survives reloads and full-page navigation; `prev_pv_id` is absent on the first page view of a tab or session and after `reset()`.

Non-pageview events now carry the `url` of their page view instead of `window.location` at call time, so `page.leave` and flushed item impressions no longer report the next page's URL after an SPA route change.
