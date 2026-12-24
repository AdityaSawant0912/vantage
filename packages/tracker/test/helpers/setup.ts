import { createTracker, type Tracker, type TrackerOptions } from "../../src/tracker.js";

export type Sent = Record<string, unknown> & { name?: string; props?: Record<string, unknown> };

export const accepted = (): Response => new Response(null, { status: 202 });

export function setVisibility(value: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { value, configurable: true });
}

export function clearStorage(): void {
  window.localStorage.clear();
  window.sessionStorage.clear();
}

/** Every event handed to fetch, with array bodies flattened. */
export function sentEvents(fetchMock: { mock: { calls: unknown[][] } }): Sent[] {
  return fetchMock.mock.calls.flatMap<Sent>((call) => JSON.parse((call[1] as RequestInit).body as string) as Sent | Sent[]);
}

/** Trackers have no destroy(), so tests switch theirs off to keep it out of the next test. */
export function trackerFactory(): { create(options?: Partial<TrackerOptions>): Tracker; disposeAll(): void } {
  const made: Tracker[] = [];
  return {
    create(options) {
      const tracker = createTracker({ endpoint: "https://collector.example/event", batchSize: 1, ...options });
      made.push(tracker);
      return tracker;
    },
    disposeAll: () => made.splice(0).forEach((t) => t.disable()),
  };
}
