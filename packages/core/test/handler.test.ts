import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/handler.js";
import type { QueueAdapter } from "../src/queue-adapter.js";
import type { ScopedEvent } from "../src/source.js";

function stubQueue(push: QueueAdapter["push"] = vi.fn().mockResolvedValue(undefined)): QueueAdapter {
  return { push, consume: vi.fn() };
}

const validBody = { v: 2, type: "pageview", event_id: "11111111-1111-4111-8111-111111111111", anon_id: "anon-1", session_id: "sess-1", url: "https://example.com/", timestamp: Date.now() };

describe("createHandler().ingest", () => {
  describe("single-source mode", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("scopes to the sourceId option and ignores the auth key", async () => {
      const push = vi.fn().mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), sourceId: "only" });
      expect((await handler.ingest({ body: validBody })).status).toBe(202);
      expect((await handler.ingest({ authKey: "anything", body: validBody })).status).toBe(202);
      expect((push.mock.calls[0]?.[0] as ScopedEvent).sourceId).toBe("only");
    });

    it("falls back to VANTAGE_SOURCE_ID, and the option beats it", async () => {
      vi.stubEnv("VANTAGE_SOURCE_ID", "from-env");
      const push = vi.fn().mockResolvedValue(undefined);
      await createHandler({ queueAdapter: stubQueue(push) }).ingest({ body: validBody });
      await createHandler({ queueAdapter: stubQueue(push), sourceId: "from-code" }).ingest({ body: validBody });
      expect(push.mock.calls.map((c) => (c[0] as ScopedEvent).sourceId)).toEqual(["from-env", "from-code"]);
    });

    it("keeps resolveSourceId authoritative over the env var", async () => {
      vi.stubEnv("VANTAGE_SOURCE_ID", "from-env");
      const handler = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => null });
      expect(await handler.ingest({ authKey: "k", body: validBody })).toEqual({ status: 401 });
    });

    it("throws at construction on missing or ambiguous config", () => {
      vi.stubEnv("VANTAGE_SOURCE_ID", "");
      expect(() => createHandler({ queueAdapter: stubQueue() })).toThrow(/VANTAGE_SOURCE_ID/);
      expect(() => createHandler({ queueAdapter: stubQueue(), sourceId: "a", resolveSourceId: () => "b" })).toThrow(/not both/);
    });
  });

  it("honours per-handler limits without affecting other handlers", async () => {
    const body = { ...validBody, props: { s: "x".repeat(600) } };
    const loose = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => "s", limits: { maxPropsStringLength: 1000 } });
    const strict = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => "s" });
    expect((await loose.ingest({ authKey: "k", body })).status).toBe(202);
    expect((await strict.ingest({ authKey: "k", body })).status).toBe(400);
    const tiny = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => "s", limits: { maxBodyBytes: 50 } });
    expect((await tiny.ingest({ authKey: "k", body: validBody })).status).toBe(400);
  });

  it("returns 401 for an unresolvable auth key", async () => {
    const handler = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => null });
    const result = await handler.ingest({ authKey: "bad", body: validBody });
    expect(result).toEqual({ status: 401 });
  });

  it("returns 400 for an invalid event body", async () => {
    const handler = createHandler({ queueAdapter: stubQueue(), resolveSourceId: () => "source-1" });
    const result = await handler.ingest({ authKey: "key", body: { v: 2 } });
    expect(result.status).toBe(400);
  });

  it("pushes a scoped event and returns 202 on success", async () => {
    const push = vi.fn().mockResolvedValue(undefined);
    const handler = createHandler({ queueAdapter: stubQueue(push), resolveSourceId: () => "source-1" });
    const result = await handler.ingest({ authKey: "key", body: validBody });
    expect(result).toEqual({ status: 202 });
    const pushed = push.mock.calls[0]?.[0] as ScopedEvent;
    expect(pushed.sourceId).toBe("source-1");
    expect(pushed.url).toBe(validBody.url);
  });

  it("stamps receivedAt with server time, not the client timestamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const push = vi.fn().mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), resolveSourceId: () => "source-1" });
      await handler.ingest({ authKey: "key", body: { ...validBody, timestamp: 42 } });
      const pushed = push.mock.calls[0]?.[0] as ScopedEvent;
      expect(pushed.receivedAt).toBe(1_700_000_000_000);
      expect(pushed.timestamp).toBe(42);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns 400 for a v1 event, an empty identify user_id, and over-limit props", async () => {
    const push = vi.fn().mockResolvedValue(undefined);
    const handler = createHandler({ queueAdapter: stubQueue(push), resolveSourceId: () => "source-1" });
    for (const body of [
      { ...validBody, v: 1 },
      { ...validBody, type: "identify", user_id: "" },
      { ...validBody, props: { s: "x".repeat(513) } },
    ]) {
      expect((await handler.ingest({ authKey: "key", body })).status).toBe(400);
    }
    expect(push).not.toHaveBeenCalled();
  });

  it("returns 400 when the body exceeds the byte limit, even if each prop is within limits", async () => {
    const push = vi.fn().mockResolvedValue(undefined);
    const handler = createHandler({ queueAdapter: stubQueue(push), resolveSourceId: () => "source-1" });
    const props = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, "x".repeat(400)]));
    const result = await handler.ingest({ authKey: "key", body: { ...validBody, props } });
    expect(result.status).toBe(400);
    expect(push).not.toHaveBeenCalled();
  });

  it("returns 500 if the queue adapter rejects", async () => {
    const push = vi.fn().mockRejectedValue(new Error("queue unavailable"));
    const handler = createHandler({ queueAdapter: stubQueue(push), resolveSourceId: () => "source-1" });
    const result = await handler.ingest({ authKey: "key", body: validBody });
    expect(result).toEqual({ status: 500, error: "queue unavailable" });
  });

  describe("array body (batch)", () => {
    const event = (n: number, extra: object = {}): object => ({ ...validBody, event_id: `11111111-1111-4111-8111-11111111111${n}`, ...extra });

    it("pushes every event on its own, scoped and stamped", async () => {
      const push = vi.fn().mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), sourceId: "s" });
      expect(await handler.ingest({ body: [event(1), event(2)] })).toEqual({ status: 202 });
      const pushed = push.mock.calls.map((c) => c[0] as ScopedEvent);
      expect(pushed.map((e) => e.event_id.at(-1))).toEqual(["1", "2"]);
      expect(pushed.every((e) => e.sourceId === "s" && e.receivedAt > 0)).toBe(true);
    });

    it("keeps valid events and reports invalid ones by index", async () => {
      const push = vi.fn().mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), sourceId: "s" });
      const result = await handler.ingest({ body: [event(1), event(2, { v: 1 }), event(3)] });
      expect(result).toMatchObject({ status: 202, rejected: [{ index: 1 }] });
      expect(push).toHaveBeenCalledTimes(2);
    });

    it("returns 400 when empty, over maxBatchSize, or entirely invalid", async () => {
      const push = vi.fn().mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), sourceId: "s", limits: { maxBatchSize: 2 } });
      for (const body of [[], [event(1), event(2), event(3)], [{ v: 2 }]]) {
        expect((await handler.ingest({ body })).status).toBe(400);
      }
      expect(push).not.toHaveBeenCalled();
    });

    it("applies the byte limit per event, not to the whole batch", async () => {
      const handler = createHandler({ queueAdapter: stubQueue(), sourceId: "s", limits: { maxBodyBytes: 400 } });
      expect(await handler.ingest({ body: [event(1), event(2), event(3)] })).toEqual({ status: 202 });
    });

    it("returns 500 if any push fails, after trying them all", async () => {
      const push = vi.fn().mockRejectedValueOnce(new Error("queue unavailable")).mockResolvedValue(undefined);
      const handler = createHandler({ queueAdapter: stubQueue(push), sourceId: "s" });
      expect(await handler.ingest({ body: [event(1), event(2)] })).toEqual({ status: 500, error: "queue unavailable" });
      expect(push).toHaveBeenCalledTimes(2);
    });

    it("resolves the auth key once and rejects the whole batch when it is unknown", async () => {
      const resolveSourceId = vi.fn().mockReturnValue(null);
      const handler = createHandler({ queueAdapter: stubQueue(), resolveSourceId });
      expect(await handler.ingest({ authKey: "bad", body: [event(1), event(2)] })).toEqual({ status: 401 });
      expect(resolveSourceId).toHaveBeenCalledTimes(1);
    });
  });

  it("supports an async resolveSourceId", async () => {
    const handler = createHandler({
      queueAdapter: stubQueue(),
      resolveSourceId: async (authKey) => (authKey === "key" ? "source-1" : null),
    });
    const result = await handler.ingest({ authKey: "key", body: validBody });
    expect(result).toEqual({ status: 202 });
  });
});
