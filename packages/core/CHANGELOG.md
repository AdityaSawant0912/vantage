# @usevantage/core

## 2.4.0

### Minor Changes

- bd64b9c: `Handler.ingest` accepts an array of events as its body, up to `maxBatchSize` (default 100, `VANTAGE_MAX_BATCH_SIZE`). Events are validated and pushed one by one, so queue adapters are unaffected. Valid events are kept even if others are invalid: the `202` result then lists the invalid ones in `rejected`. Single-event bodies behave as before.

## 2.3.0

### Minor Changes

- 5ba365e: Single-source setups no longer need an auth key. `createHandler({ sourceId })` (or the `VANTAGE_SOURCE_ID` env var) scopes every event to one source and ignores the key; `resolveSourceId` stays the multi-source path, and `createHandler` now throws at startup if neither is configured or both options are passed. `IngestRequest.authKey` and the tracker's `authKey` option are now optional (the tracker omits `?key=` when unset).

## 2.2.0

### Minor Changes

- 0aef1a8: `user_id` is now optional on every event type (validated when present; still required on `identify`). After `tracker.identify(userId)` the tracker persists the id and stamps it on all later events until `tracker.reset()`. The schema version is unchanged.

## 2.1.0

### Minor Changes

- 8ee6b7f: `EVENT_LIMITS` can now be overridden via `VANTAGE_MAX_*` env vars (e.g. `VANTAGE_MAX_PROPS_STRING_LENGTH`, `VANTAGE_MAX_BODY_BYTES`), read once at import. Defaults unchanged. `createHandler({ limits })` and `validateEvent(event, limits)` override them per handler; new `EventLimits` type.

## 2.0.0

### Major Changes

- 48401cf: Event schema v2 (clean break; v1 events now fail validation with `unsupported schema version`).

  - core: `event_id`, `anon_id`, `session_id` required; new `identify` event type with `user_id`; custom `name` must be lowercase dotted segments; props limits and an 8 KB body limit (`EVENT_LIMITS`); `Handler.ingest` stamps `receivedAt` on `ScopedEvent`; `StoreAdapter.write` is now documented as idempotent by `event_id`.
  - tracker: generates the ids, adds `identify`, `reset`, `enable`/`disable`, `pageviewId`, `autoPageview` and `sessionTimeoutMs` options; `flush()` returns a promise; events tracked while the page is hidden flush immediately via `sendBeacon`.
  - adapter-memory / adapter-postgres: dedupe by `(sourceId, event_id)`; Postgres stores the new columns. Existing tables must be dropped and recreated.
  - adapter-redis: no behavior change; major bump keeps it in step with core.

## 1.0.0

### Major Changes

- First 1.0.0 release: Phases 0–6 of `PLAN.md` (scaffolding, contracts, in-memory end-to-end, tracker, real adapters) are complete and tested, so this is the intentional line where the API is considered stable rather than an incidental version bump.

  Add an open `props` bag to `VantageEvent` (`EventProps`) for app-defined custom fields — category, action, label, cookies, or anything else — validated generically rather than as named schema fields.

  Add `createRoutingQueueAdapter` to `@usevantage/core`: a `QueueAdapter` that fans out to other `QueueAdapter`s by a user-supplied `resolve(event)` function, e.g. routing events to different queues by `props.category`. `Handler` is unchanged — it's just another `QueueAdapter`.

  `@usevantage/tracker`'s `track()` and `trackPageview()` gain an optional `props` parameter. `@usevantage/adapter-postgres` persists `props` via a new `props JSONB` column (existing tables need a manual `ALTER TABLE ... ADD COLUMN props JSONB`).

### Patch Changes

- Fill in missing TSDoc across all packages' public interfaces, classes, and methods, and register `@usevantage/adapter-memory` in the generated API reference — it was previously missing a `tsconfig.docs.json` and an entry in the docs site's `apiPackages` list, so its API page never generated. No runtime behavior changes.
