import { resolveLimits, validateEvent, type EventLimits, type VantageEvent } from "./event.js";
import type { QueueAdapter } from "./queue-adapter.js";
import type { SourceId } from "./source.js";

/** UTF-8 byte length without TextEncoder/Buffer, which core's lib config doesn't include. */
function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Core's lib config has no Node types; declare only what the env fallback touches (absent in browsers).
declare const process: { env?: Record<string, string | undefined> } | undefined;

/**
 * Picks the resolver `ingest` uses: `resolveSourceId` (multi-source, key required),
 * else a fixed sourceId from `options.sourceId` or `VANTAGE_SOURCE_ID` (single-source,
 * key ignored). Throws on missing or ambiguous config so a misdeployed collector
 * fails at startup, not with a 401 on every event.
 */
function resolveSourceResolver(options: HandlerOptions): (authKey: string) => SourceId | null | undefined | Promise<SourceId | null | undefined> {
  if (options.resolveSourceId) {
    if (options.sourceId) throw new Error("createHandler: pass either resolveSourceId or sourceId, not both");
    return options.resolveSourceId;
  }
  const fixed = options.sourceId ?? (typeof process !== "undefined" ? process.env?.VANTAGE_SOURCE_ID : undefined);
  if (!fixed) throw new Error("createHandler: set resolveSourceId, sourceId, or the VANTAGE_SOURCE_ID env var");
  return () => fixed;
}

/** Input to {@link createHandler}'s `ingest`, transport-agnostic. */
export interface IngestRequest {
  /** Caller-supplied credential, resolved to a sourceId via `HandlerOptions.resolveSourceId`. Ignored in single-source mode (`HandlerOptions.sourceId`). */
  authKey?: string;
  /** Parsed JSON body: one event, or an array of up to `maxBatchSize` events. Parsing itself is the caller's (transport's) job. */
  body: unknown;
}

/**
 * Outcome of `ingest`: 202 once enqueued, 400 on schema errors, 401 for an
 * unresolvable auth key (never in single-source mode), 500 if the queue adapter rejected the push.
 *
 * For an array body, valid events are enqueued even if others are not: 202 then lists the
 * invalid ones in `rejected`, and 400 means none was valid. 500 means at least one push failed;
 * resend the whole batch, since stores ignore an `event_id` they already have.
 */
export type IngestResult =
  | { status: 202; rejected?: RejectedEvent[] }
  | { status: 400; errors: string[] }
  | { status: 401 }
  | { status: 500; error: string };

/** One invalid event of an array body. */
export interface RejectedEvent {
  /** Position in the submitted array. */
  index: number;
  errors: string[];
}

export interface HandlerOptions {
  /** Where validated, scoped events are enqueued. */
  queueAdapter: QueueAdapter;
  /** Resolves an auth key to a sourceId, or null/undefined if the key is unknown. Runs before anything reaches an adapter — this is the one place tenant scoping happens. Multi-source setups; single-source setups can use `sourceId` instead. */
  resolveSourceId?: (authKey: string) => SourceId | null | undefined | Promise<SourceId | null | undefined>;
  /**
   * Single-source mode: every event is scoped to this sourceId and no auth key is
   * checked. Falls back to the `VANTAGE_SOURCE_ID` env var when omitted. Passing
   * both this and `resolveSourceId` throws; an env-supplied id alongside
   * `resolveSourceId` is ignored.
   */
  sourceId?: SourceId;
  /** Per-handler overrides of {@link EVENT_LIMITS} (which env vars already adjust globally). */
  limits?: Partial<EventLimits>;
}

/**
 * `Handler.ingest` is the sole entry point from transport into core:
 * resolve the auth key to a sourceId, validate the event shape, enqueue
 * it scoped to that source. Stateless — safe to run N-wide behind a load
 * balancer from day one, with no dependency on which QueueAdapter is
 * wired in. An array body is a batch: each event is validated and pushed
 * on its own, so adapters still only ever see single events.
 *
 * @param options - Queue adapter and auth-key resolver to wire up.
 * @returns An object exposing `ingest(request)`.
 */
export function createHandler(options: HandlerOptions): { ingest(request: IngestRequest): Promise<IngestResult> } {
  const limits = resolveLimits(options.limits);
  const resolveSource = resolveSourceResolver(options);

  function check(body: unknown): { ok: true; event: VantageEvent } | { ok: false; errors: string[] } {
    // Measured on the parsed body; a raw-bytes cap before JSON.parse is the transport's job.
    const bodyBytes = utf8ByteLength(JSON.stringify(body) ?? "");
    if (bodyBytes > limits.maxBodyBytes) return { ok: false, errors: [`body exceeds ${limits.maxBodyBytes} bytes`] };
    return validateEvent(body, limits);
  }

  return {
    async ingest(request) {
      const sourceId = await resolveSource(request.authKey ?? "");
      if (!sourceId) return { status: 401 };

      const isBatch = Array.isArray(request.body);
      const bodies: unknown[] = isBatch ? (request.body as unknown[]) : [request.body];
      if (bodies.length === 0) return { status: 400, errors: ["batch must contain at least one event"] };
      if (isBatch && bodies.length > limits.maxBatchSize) {
        return { status: 400, errors: [`batch must have at most ${limits.maxBatchSize} events`] };
      }

      const events: VantageEvent[] = [];
      const rejected: RejectedEvent[] = [];
      bodies.forEach((body, index) => {
        const result = check(body);
        if (result.ok) events.push(result.event);
        else rejected.push({ index, errors: result.errors });
      });
      if (events.length === 0) {
        return { status: 400, errors: rejected.flatMap((r) => (isBatch ? r.errors.map((e) => `[${r.index}] ${e}`) : r.errors)) };
      }

      const receivedAt = Date.now();
      // allSettled, not all: report failure only once every push has finished, so nothing is still in flight.
      const pushes = await Promise.allSettled(events.map(async (event) => options.queueAdapter.push({ ...event, sourceId, receivedAt })));
      const failure = pushes.find((p) => p.status === "rejected");
      if (failure) {
        const err: unknown = failure.reason;
        return { status: 500, error: err instanceof Error ? err.message : String(err) };
      }
      return rejected.length > 0 ? { status: 202, rejected } : { status: 202 };
    },
  };
}
