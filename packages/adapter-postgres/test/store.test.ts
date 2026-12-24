import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { runStoreAdapterContractTests } from "../../core/test/contracts/store-adapter.contract.js";
import { PostgresStoreAdapter } from "../src/store.js";

const connection = process.env.VANTAGE_TEST_POSTGRES_URL ?? "postgres://vantage:vantage@127.0.0.1:5432/vantage";

// Real Postgres persists across test runs, unlike adapter-memory's
// in-process state — each adapter gets its own table so tests never see
// each other's leftover rows. Requires `docker compose up -d postgres`.
runStoreAdapterContractTests(
  () => new PostgresStoreAdapter({ connection, table: `vantage_test_${randomUUID().replace(/-/g, "_")}` }),
  { readEventsForSource: (adapter, sourceId) => adapter.getEvents(sourceId) },
);

it("indexes (source_id, timestamp), also on a table created before the index existed", async () => {
  const table = `vantage_test_${randomUUID().replace(/-/g, "_")}`;
  const pool = new Pool({ connectionString: connection });
  const indexes = async (): Promise<string[]> =>
    (await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE tablename = $1", [table])).rows.map((r) => r.indexdef);
  try {
    const first = new PostgresStoreAdapter({ connection, table });
    await first.getEvents("s");
    await first.close();
    await pool.query(`DROP INDEX ${table}_time_idx`);
    expect((await indexes()).some((d) => d.includes("(source_id, \"timestamp\")"))).toBe(false);

    const upgraded = new PostgresStoreAdapter({ connection, table });
    await upgraded.getEvents("s");
    await upgraded.close();
    expect((await indexes()).some((d) => d.includes("(source_id, \"timestamp\")"))).toBe(true);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.end();
  }
});
