import { AsyncLocalStorage } from "node:async_hooks";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { Value } from "typebox/value";

/** The bridge's own timing of one response, from its `Server-Timing` header: each named part's duration in ms. */
export type BridgeTiming = Readonly<Record<string, number>>;

/** `GET /frame` and the reads that follow it, as `BridgePort.newestFrame` makes them. `frame` is the `X-Frame-Id`, null when no frame came. */
export type FrameSpan = { span: "frame"; frame: number | null; status: number | null; headers_ms: number | null; body_ms: number | null; bytes: number; age_ms: number | null; bridge: BridgeTiming | null; reads_ms: number };

/** One `POST /input`. `seq` is the mod's number for it, `status` its HTTP status and `received_at_ms` the mod's epoch time of receiving it, each null when no answer gave it. */
export type InputSpan = { span: "input"; kind: string; command: string | null; seq: number | null; status: number | null; received_at_ms: number | null; bridge: BridgeTiming | null };

/**
 * How long the newest input the mod's client tick took (applied, or refused like a stale click) waited for it, from the mod receiving it: its
 * `GET /input` `applied_at_ms` less `received_at_ms`, both on the mod's clock. `at` is the receipt, mapped onto the agent's clock by how long
 * ago the mod says it was. One per newest input a status poll sees taken; older inputs taken before the same poll have none, and they waited
 * longer, so in bursts this is a lower bound.
 */
export type TickSpan = { span: "tick"; seq: number };

/**
 * One HTTP request to a model service. `queue_ms` runs from the moment the caller asked for the call to this request going out, so it holds
 * building the request and any wait before a retry; it is null for a request made outside a call. `headers_ms`, `first_byte_ms` and
 * `first_token_ms` are measured from the request going out; `ms` ends when the body has been read. `first_byte_ms` is the first body chunk:
 * for a streamed (SSE) reply that is the `message_start` event, sent before any token, and `first_token_ms` is the first
 * `content_block_delta`; a reply that is not streamed has no `first_token_ms`. `response_bytes` are the decoded body's. A body that is not a
 * string (none of the services sends one) counts as 0 bytes with no pictures.
 */
export type ModelSpan = {
	span: "model";
	service: string;
	frame: string | null;
	host: string;
	model: string | null;
	attempt: number;
	queue_ms: number | null;
	headers_ms: number | null;
	first_byte_ms: number | null;
	first_token_ms: number | null;
	status: number | null;
	request_bytes: number;
	images: number;
	image_bytes: number;
	response_bytes: number;
	error: string | null;
};

/** A wait before a model request goes out again, after the service refused it with `status` (429 or 529). `retry_after_ms` is the wait the service asked for, null when it named none. */
export type RateLimitSpan = { span: "rate-limit"; service: string; status: number; retry_after_ms: number | null };

/** A timing record: when it started on the agent's clock (the clock of the events' `at`, in ms) and how long it took. */
export type Span = (FrameSpan | InputSpan | TickSpan | ModelSpan | RateLimitSpan) & { at: number; ms: number };

/** Where spans go, and the clock they are measured on. */
export type Trace = { now: () => number; write: (span: Span) => void };

export const noTrace: Trace = { now: () => performance.now(), write: () => undefined };

/** A duration or a time to 0.1 ms. */
export const tenths = (ms: number): number => Math.round(ms * 10) / 10;

/** The parts of a `Server-Timing` header that have a duration, e.g. `encode;dur=8.4, serve;dur=9.0`, or null when there are none. */
export function serverTiming(header: string | null): BridgeTiming | null {
	if (header === null) return null;

	const parts = header.split(",").flatMap((entry) => {
		const [name, ...params] = entry.split(";").map((p) => p.trim());
		const dur = params.find((p) => p.startsWith("dur="));
		const ms = dur === undefined ? Number.NaN : Number(dur.slice(4));

		return name !== undefined && name !== "" && Number.isFinite(ms) ? [[name, ms] as const] : [];
	});

	return parts.length === 0 ? null : Object.fromEntries(parts);
}

/** The model call a request belongs to: the service the run records it under, when the caller asked, and the frame it is about. */
type Call = { service: string; frame: string | null; askedAt: number; attempts: number };

const calls = new AsyncLocalStorage<Call>();

/** Runs one model call, so that every request it makes is traced under `service`, with the time from `askedAt` to each request as its queue time. */
export const inModelCall = <T>(trace: Trace, service: string, frame: string | null, run: () => T): T => calls.run({ service, frame, askedAt: trace.now(), attempts: 0 }, run);

/** The service of the model call this code runs in, or "unknown" outside one. */
export const currentService = (): string => calls.getStore()?.service ?? "unknown";

/** What a request body says about itself: the model asked for, and the pictures it carries as base64 data or data URLs with their decoded size. */
export type RequestFacts = { model: string | null; images: number; image_bytes: number };

const BASE64_IMAGE = /(?:;base64,|"type":"base64","media_type":"image\/[a-z]+","data":")([A-Za-z0-9+/]*)(=*)/gu;

const ModelField = Type.Object({ model: Type.String() });

export function describeRequest(body: string): RequestFacts {
	const pictures = [...body.matchAll(BASE64_IMAGE)].map(([, data = "", padding = ""]) => ((data.length + padding.length) * 3) / 4 - padding.length);
	const parsed = Result.try(() => JSON.parse(body));
	const model = parsed.isOk() && Value.Check(ModelField, parsed.value) ? parsed.value.model : null;

	return { model, images: pictures.length, image_bytes: pictures.reduce((sum, n) => sum + n, 0) };
}

/**
 * `send` with every request traced as a `model` span. The request goes out exactly as given; the response is the same status, headers and
 * bytes, read through a stream that notes the first chunk and the end. A response whose body nobody reads leaves no span.
 */
export function tracedFetch(trace: Trace, send: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
	const traced = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const call = calls.getStore();
		const at = trace.now();
		const body = Value.Check(Type.String(), init?.body) ? init.body : "";
		const url = input instanceof Request ? input.url : String(input);

		const base = {
			span: "model" as const,
			at: tenths(at),
			service: call?.service ?? "unknown",
			frame: call?.frame ?? null,
			host: URL.canParse(url) ? new URL(url).host : "",
			attempt: call === undefined ? 1 : (call.attempts += 1),
			queue_ms: call === undefined ? null : tenths(at - call.askedAt),
			request_bytes: Buffer.byteLength(body),
			...describeRequest(body),
		};

		const finish = (fields: Pick<ModelSpan, "headers_ms" | "first_byte_ms" | "first_token_ms" | "status" | "response_bytes" | "error">) => trace.write({ ...base, ...fields, ms: tenths(trace.now() - at) });

		let response: Response;

		try {
			response = await send(input, init);
		} catch (error) {
			finish({ headers_ms: null, first_byte_ms: null, first_token_ms: null, status: null, response_bytes: 0, error: String(error) });
			throw error;
		}

		const headersMs = tenths(trace.now() - at);

		if (response.body === null) {
			finish({ headers_ms: headersMs, first_byte_ms: null, first_token_ms: null, status: response.status, response_bytes: 0, error: null });

			return response;
		}

		const reader = response.body.getReader();
		let firstByteMs: number | null = null;
		let firstTokenMs: number | null = null;
		let bytes = 0;
		const streamed = response.headers.get("content-type")?.startsWith("text/event-stream") === true;
		const text = new TextDecoder();
		const end = (error: string | null) => finish({ headers_ms: headersMs, first_byte_ms: firstByteMs, first_token_ms: firstTokenMs, status: response.status, response_bytes: bytes, error });

		const timed = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const chunk = await reader.read();

					if (chunk.done) {
						end(null);
						controller.close();

						return;
					}

					firstByteMs ??= tenths(trace.now() - at);

					if (streamed && firstTokenMs === null && text.decode(chunk.value, { stream: true }).includes("content_block_delta")) firstTokenMs = tenths(trace.now() - at);
					bytes += chunk.value.byteLength;
					controller.enqueue(chunk.value);
				} catch (error) {
					end(String(error));
					controller.error(error);
				}
			},
			cancel(reason) {
				end(`cancelled: ${String(reason)}`);

				return reader.cancel(reason);
			},
		});

		return new Response(timed, { status: response.status, statusText: response.statusText, headers: response.headers });
	};

	return Object.assign(traced, { preconnect: send.preconnect });
}
