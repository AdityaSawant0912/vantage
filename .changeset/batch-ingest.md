---
"@usevantage/core": minor
---

`Handler.ingest` accepts an array of events as its body, up to `maxBatchSize` (default 100, `VANTAGE_MAX_BATCH_SIZE`). Events are validated and pushed one by one, so queue adapters are unaffected. Valid events are kept even if others are invalid: the `202` result then lists the invalid ones in `rejected`. Single-event bodies behave as before.
