---
title: Best Practices
description: Auth keys, error handling, scaling past one process, and testing custom adapters.
sidebar:
  order: 4
---

## Resolving auth keys → `sourceId`

`resolveSourceId` is the one place tenant scoping happens (see [Adapters & the interface contract](/guides/adapters/#sourceid-scoping--where-tenant-isolation-actually-lives)). A few things follow from that:

- **Don't trust the client-supplied key as the `sourceId` directly.** Look it up. A static `Map` is fine for one site; a database lookup is fine for many. Either way, an unrecognized key must resolve to `null`/`undefined` so `Handler.ingest` returns `401` — don't fall back to a default source.
- **`resolveSourceId` can be async.** Use it for a real database lookup without wrapping `createHandler` in extra plumbing.
- **Rotate keys by changing what `resolveSourceId` accepts**, not by changing the tracker's validation. Key rotation is a collector-side concern; the schema doesn't know about auth at all.

### Single-source mode {#single-source-mode}

With one site there is nothing to route, so the key is redundant. Skip `resolveSourceId` and pin the source instead:

```ts
createHandler({ queueAdapter, sourceId: "my-site" }); // or set VANTAGE_SOURCE_ID
```

Every event is scoped to that `sourceId` and `authKey` is ignored (omit `authKey` from `createTracker` too). The code option beats `VANTAGE_SOURCE_ID`; `createHandler` throws at startup if neither nor `resolveSourceId` is set, or if you pass both `sourceId` and `resolveSourceId`.

Don't replace the key with one the client generates. A client-made key is unauthenticated: an attacker mints a fresh one per request, so dropping "forged" keys blocks nothing while honest clients pay. The `?key=` value is public anyway (it's in your page source). Defend a public endpoint at the transport instead: an `Origin` allowlist, rate limits per IP and per `anon_id`, and a raw body cap before `JSON.parse`.

### Don't log auth keys {#dont-log-auth-keys}

The tracker sends the auth key as a URL query param (`?key=...`), not a header — see [why in the tracker guide](/guides/tracker/#how-delivery-actually-works). If your collector or any reverse proxy in front of it logs full request URLs, that leaks keys into logs. Strip or redact the `key` param before logging, or log method + path only.

## Handling `IngestResult`

`Handler.ingest` returns one of four shapes — don't just check `status === 202` and ignore the rest:

```ts
type IngestResult =
  | { status: 202; rejected?: { index: number; errors: string[] }[] }
  | { status: 400; errors: string[] }
  | { status: 401 }
  | { status: 500; error: string };
```

- **`400`** — the event failed `validateEvent`. `errors` is a list of every rule that failed, not just the first — useful to surface directly during tracker development, but don't leak them to arbitrary internet traffic in production if you're worried about probing.
- **Array bodies** — each event is validated on its own. Valid events are queued even if others aren't; a `202` then lists the invalid ones in `rejected`, so log that. `400` means none was valid, the array was empty, or it had more than `maxBatchSize` events.
- **`401`** — `resolveSourceId` returned nothing. Don't retry client-side; it means the key is wrong or revoked.
- **`500`** — `queueAdapter.push()` rejected. This is the fixed cross-adapter failure mode (see [push() delivery semantics](/guides/adapters/#queueadapter)) — treat it as "the event did not make it onto the queue," full stop, regardless of which adapter is wired in. For an array body it means at least one event didn't; resend the whole array, since stores ignore an `event_id` they already have.

## Adding country {#adding-country}

The [context module](/guides/tracker/#web-vitals-and-device-context-optional-modules) sends one `session.context` event per session with browser, OS and device. Country has to come from the request, so add it in your transport before calling `ingest`. That way the lookup runs once per session, and neither `core` nor the store ever sees the IP address:

```ts
function addCountry(body: unknown, country: string | null): unknown {
  if (Array.isArray(body)) return body.map((event) => addCountry(event, country));
  const event = body as { name?: unknown; props?: object } | null;
  if (event?.name !== "session.context") return body;
  return { ...event, props: { ...event.props, country } }; // overwrites anything the client claimed
}

// Many hosts and CDNs set a header, e.g. "cf-ipcountry" (Cloudflare) or "x-vercel-ip-country" (Vercel).
// Otherwise look the IP address up in a GeoIP database.
const country = req.headers.get("x-vercel-ip-country");
await handler.ingest({ authKey, body: addCountry(body, country) });
```

Only trust such a header if your own proxy or host sets it; a client can send any header to a server it reaches directly.

## Identify once, keep personal data out of `props`

Call `tracker.identify(userId)` once when a visitor signs in (not on every page) — the tracker stamps `user_id` on every later event, so repeating it just adds rows. Prefer an opaque id over an email or name, since `user_id` is persisted on every event; use a natural key such as an email only if a downstream consumer must match on it. The same goes for `props`: it is persisted as-is by every store and can be routed on, so don't put personal data in it. Call `tracker.reset()` on logout. See [Identity & sessions](/guides/identity-and-sessions/).

## Scaling past one process

The architecture is built so this is a config change, not a rewrite:

| Scale | Ingest process | Worker process | Adapters |
| --- | --- | --- | --- |
| Single site | One process does both | Same process, same event loop | `adapter-memory` |
| Load-balanced collector | N stateless HTTP processes calling `handler.ingest` | Separate process(es) running `queueAdapter.consume(...)` | `adapter-redis` + `adapter-postgres` |

`Handler.ingest` is stateless specifically so the ingest side can run N-wide behind a load balancer from day one — nothing about it assumes it's the same process that drains the queue. When you outgrow `adapter-memory`, swap in `RedisQueueAdapter`/`PostgresStoreAdapter` and split ingest from consume into separate deployables; `Handler` and `processEvent` don't change. (The deployed collector + dashboard topology itself is a separate project — see the note in [`PLAN.md`](https://github.com/AdityaSawant0912/vantage/blob/main/PLAN.md) if you're building that out.)

## Testing a custom adapter

If you write your own `QueueAdapter`/`StoreAdapter`, run it against `packages/core/test/contracts/` before trusting it in production — this is the suite every shipped adapter (memory, Redis, Postgres) already passes unchanged, including cross-tenant isolation. A hand-rolled adapter that skips this is the most likely place for a subtle tenant-isolation bug to hide, since nothing else in `core` re-checks scoping downstream.

## Keep the event schema as the single contract

`VantageEvent` and `EVENT_SCHEMA_VERSION` are shared, unmodified, between the tracker and `Handler.ingest`'s validation. If you're sending events from something other than `@usevantage/tracker` — a server-to-server integration, a different client SDK — validate against the same shape rather than hand-rolling a payload that happens to work today. A schema drift between sender and collector fails as a `400`, but only if the sender is honest about `v`; don't skip setting it.

## Don't reach for infra you don't need yet

`adapter-memory` is a complete, correct `QueueAdapter`/`StoreAdapter` pair — not a stub. If you're running one site, it's the right default, not a placeholder to graduate out of on day one. Reach for `adapter-redis`/`adapter-postgres` when you actually have a reason (multi-process scaling, durability across restarts), not preemptively.
