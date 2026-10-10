/** The keys of a step line. `liveeval` reads them, and the v0.1 Python loop wrote the same ones. */
export const LOG_KEYS = ["t", "frame_id", "frame_age_ms", "dropped_stale", "timeout", "control", "amount", "reason", "latency_ms", "usage", "error", "frame_bytes"] as const;
/** Keys this harness adds. */
export const EXTRA_LOG_KEYS = ["thinking_tokens", "step", "call", "frame_file", "frame_sha256", "stop_reason", "model_id", "request_id", "parse_error", "thinking_summary", "steer", "phases"] as const;
