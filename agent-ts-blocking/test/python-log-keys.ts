/** The keys `agent/sonnet.py` writes per step. `agent/live_eval.py` reads them. */
export const LOG_KEYS = ["t", "frame_id", "frame_age_ms", "dropped_stale", "timeout", "control", "amount", "reason", "latency_ms", "usage", "error"] as const;
