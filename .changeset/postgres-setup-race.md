---
"@usevantage/adapter-postgres": patch
---

Fix a startup race: when several processes set up the same table at once, one could fail with `duplicate key value violates unique constraint` and then reject every write until it was restarted. Setup now takes a Postgres advisory lock.
