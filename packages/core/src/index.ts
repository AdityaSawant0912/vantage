export {
  EVENT_LIMITS,
  EVENT_SCHEMA_VERSION,
  validateEvent,
  type EventLimits,
  type EventProps,
  type EventType,
  type EventValidationResult,
  type VantageEvent,
} from "./event.js";
export type { ScopedEvent, SourceId } from "./source.js";
export type { QueueAdapter } from "./queue-adapter.js";
export type { StoreAdapter } from "./store-adapter.js";
export { createHandler, type HandlerOptions, type IngestRequest, type IngestResult, type RejectedEvent } from "./handler.js";
export { processEvent } from "./process-event.js";
export { createRoutingQueueAdapter, type RoutingQueueAdapterOptions } from "./queue-router.js";
