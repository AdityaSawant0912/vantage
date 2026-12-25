import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from "web-vitals";
import type { Tracker } from "./tracker.js";

/**
 * Reports Core Web Vitals (LCP, INP, CLS) plus FCP and TTFB as `web.vital`
 * events with props `metric`, `value` (ms; unitless for CLS), `rating`
 * and `navigation_type`. Measurement is Google's `web-vitals` library.
 *
 * The metrics describe the page load, not later client-side routes, so
 * each event carries the `pv_id` and `url` of the first page view. LCP,
 * INP and CLS are final only when the page is hidden, and a browser that
 * doesn't support a metric never reports it. Call once per page load.
 *
 * @param tracker - Tracker the events are sent through.
 */
export function trackWebVitals(tracker: Tracker): void {
  let loadPageview = tracker.pageviewId;
  const off = tracker.onBeforePageview(() => {
    loadPageview ??= tracker.pageviewId;
    if (loadPageview) off();
  });

  const report = (metric: Metric): void => {
    const pvId = loadPageview ?? tracker.pageviewId;
    tracker.track("web.vital", {
      ...(pvId ? { pv_id: pvId } : {}),
      metric: metric.name,
      value: Math.round(metric.value * 10_000) / 10_000,
      rating: metric.rating,
      navigation_type: metric.navigationType,
    });
  };
  for (const observe of [onLCP, onINP, onCLS, onFCP, onTTFB]) observe(report);
}
