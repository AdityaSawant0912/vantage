---
"@usevantage/adapter-postgres": minor
---

The table now gets a `(source_id, timestamp)` index for time-range queries. It is also added to existing tables the first time the adapter starts, which blocks writes to the table while it builds; on a large table, create `<table>_time_idx` yourself with `CREATE INDEX CONCURRENTLY` before upgrading.
