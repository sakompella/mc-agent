import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	err,
	ExecutionError,
	FileError,
	type ExecutionEnv,
	type FileInfo,
	type Result,
	type BinaryReader,
	type DirReader,
	type TextLineReader,
	type FileWatcher,
	type WatchChange,
	type ShellExecOptions,
	type ShellExecResult,
	type FileErrorCode,
	type ExecutionErrorCode,
} from "@earendil-works/pi-durable/env";
import { Readable, Writable } from "node:stream";
import { launch, type SandboxSpec, type Container } from "./launcher.ts";
import { readReplies, send, type Reply, type WireValue, validResult, Change, ENV_STDERR_BYTES, ENV_STARTUP_MS, ENV_ABORT_MS, ENV_WRITE_CHUNK_BYTES } from "./env-protocol.ts";

import { Value } from "typebox/value";

export class ContainerExecutionEnv implements ExecutionEnv {
	readonly id = `container:${crypto.randomUUID()}`;
	cwd = "/work";
	private sequence = 0;
	private readonly pending = new Map<
		number,
		{
			resolve: (value: WireValue) => void;
			output?: ShellExecOptions["onOutput"];
			context: Context;
			method: string;
		}
	>();
	private readonly watchers = new Map<number, (change: WatchChange) => void>();
	private readonly input: Writable;
	private stopped = false;
	/** Whether the environment has ended: its container failed or was cleaned up. */
	get closed(): boolean {
		return this.stopped;
	}
	private constructor(private readonly container: Container<"pipe">) {
		this.input = new Writable({
			write: (chunk: Buffer, _encoding, callback) => {
				container.proc.stdin?.write(chunk);
				void Promise.resolve(container.proc.stdin?.flush()).then(
					() => callback(),
					(error: Error) => callback(error),
				);
			},
		});
		this.input.on("error", (error: Error) => this.fail(error.message));
		void this.readStderr().catch((error: Error) => this.fail(error.message));
		void readReplies(Readable.fromWeb(container.proc.stdout), (reply) => this.receive(reply)).catch((error: Error) => this.fail(String(error)));
	}
	static async start(spec: Omit<SandboxSpec, "command" | "interactive" | "parent">): Promise<ContainerExecutionEnv> {
		const container = (
			await launch(
				{
					...spec,
					parent: null,
					interactive: true,
					command: ["/bin/lamo-process-guardian", "--init", "bun", "/opt/lamo/env-server.js"],
				},
				"pipe",
			)
		).unwrap();

		const env = new ContainerExecutionEnv(container);
		const timer = setTimeout(() => env.fail("Environment startup timed out"), ENV_STARTUP_MS);
		const ready = await env.absolutePath(".", BACKGROUND_CONTEXT);
		clearTimeout(timer);

		if (!ready.ok) {
			await env.cleanup(BACKGROUND_CONTEXT);
			throw ready.error;
		}

		return env;
	}
	private async readStderr(): Promise<void> {
		let tail = Buffer.alloc(0);

		for await (const chunk of Readable.fromWeb(this.container.proc.stderr)) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			tail = Buffer.concat([tail, bytes.subarray(-ENV_STDERR_BYTES)]).subarray(-ENV_STDERR_BYTES);
		}

		const infrastructure = await this.container.infrastructure;
		this.fail(`Environment container ended: ${infrastructure ? JSON.stringify(infrastructure) : tail.toString("utf8")}`);
	}
	private failure(method: string, message: string, code: FileErrorCode & ExecutionErrorCode = "unknown"): WireValue {
		return method === "close" ? undefined : method === "exec" ? err<never, ExecutionError>(new ExecutionError(code, message)) : err<never, FileError>(new FileError(code, message));
	}
	private fail(message: string): void {
		if (this.stopped) return;
		this.stopped = true;

		for (const call of this.pending.values()) call.resolve(this.failure(call.method, message));
		this.pending.clear();
		this.watchers.clear();
		void this.container.kill().catch(() => undefined);
	}

	private receive(reply: Reply): void {
		if (reply.kind === "change") {
			if (!Value.Check(Change, reply.value) || ("error" in reply.value && !(reply.value.error instanceof FileError))) {
				this.fail("Invalid environment watch change");

				return;
			}

			// SAFETY: Change was checked above, including its error instance.
			this.watchers.get(reply.id)?.(reply.value as WatchChange);

			return;
		}

		const call = this.pending.get(reply.id);

		if (call === undefined) return;

		if (reply.kind === "output") {
			if (call.method !== "exec") {
				this.fail("Unexpected environment output");

				return;
			}

			try {
				call.output?.(reply.text, call.context, { stream: reply.stream });
			} catch {
				send(this.input, { kind: "cancel", id: reply.id });
				call.resolve(err<never, ExecutionError>(new ExecutionError("callback_error", "Output callback failed")));
				this.pending.delete(reply.id);
			}

			return;
		}

		// SAFETY: validResult checks this method's complete result contract before dispatch.
		const value = reply.value as WireValue;

		if (!validResult(call.method, value)) {
			this.fail("Invalid environment result");

			return;
		}

		this.pending.delete(reply.id);
		call.resolve(value);
	}
	private async call<T>(method: string, args: unknown[], context: Context, target = 0, output?: ShellExecOptions["onOutput"], change?: (change: WatchChange) => void): Promise<T> {
		if (this.stopped) {
			// SAFETY: failure builds the upstream method-specific error result.
			return this.failure(method, "Environment container is closed") as T;
		}

		const id = ++this.sequence;

		if (change !== undefined) this.watchers.set(id, change);
		let abortTimer: ReturnType<typeof setTimeout> | undefined;

		const abort = () => {
			try {
				send(this.input, { kind: "cancel", id });
			} catch {
				this.fail("Cannot cancel environment call");
			}

			abortTimer ??= setTimeout(() => {
				const call = this.pending.get(id);
				call?.resolve(this.failure(method, "Environment cancellation timed out", "aborted"));
				this.pending.delete(id);
				this.fail("Environment did not acknowledge cancellation");
			}, ENV_ABORT_MS);
		};

		const result = new Promise<WireValue>((resolve) => {
			this.pending.set(id, { resolve, output, context, method });

			try {
				send(this.input, {
					kind: "call",
					id,
					target,
					method,
					args,
					cwd: this.cwd,
					aborted: context.abortSignal?.aborted ?? false,
				});
			} catch (error) {
				this.pending.delete(id);
				resolve(this.failure(method, String(error)));
			}

			context.abortSignal?.addEventListener("abort", abort, { once: true });

			if (context.abortSignal?.aborted) abort();
		});

		try {
			// SAFETY: receive validates the method-specific result; fail constructs typed errors.
			return (await result) as T;
		} finally {
			context.abortSignal?.removeEventListener("abort", abort);
			clearTimeout(abortTimer);
		}
	}
	async cleanup(_context: Context): Promise<void> {
		await this.container.kill();
		await this.container.proc.exited;
		await this.container.infrastructure;
		this.input.destroy();
		this.fail("Environment container is closed");
	}
	async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
		const { onOutput, ...remote } = options ?? {};

		const result = await this.call<Result<ShellExecResult, ExecutionError>>("exec", [command, remote], context, 0, onOutput);
		const infrastructure = await this.container.checkLimits?.();

		if (infrastructure?.kind === "ResourceLimit") {
			this.fail(`ResourceLimit: ${infrastructure.resource}`);

			return err(new ExecutionError("unknown", `ResourceLimit: ${infrastructure.resource}`));
		}

		return result;
	}
	absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.call("absolutePath", [path], context);
	}
	joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
		return this.call("joinPath", [parts], context);
	}
	readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.call("readTextFile", [path], context);
	}
	readTextLines(
		path: string,
		options:
			| {
					maxLines?: number;
			  }
			| undefined,
		context: Context,
	): Promise<Result<string[], FileError>> {
		return this.call("readTextLines", [path, options], context);
	}
	readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		return this.call("readBinaryFile", [path], context);
	}
	async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.writeChunks("writeFile", path, content, context);
	}
	async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.writeChunks("appendFile", path, content, context);
	}
	private async writeChunks(method: "writeFile" | "appendFile", path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		const bytes = new TextEncoder();
		const data = content instanceof Uint8Array ? content : bytes.encode(content);
		let result: Result<void, FileError> = { ok: true, value: undefined };

		for (let offset = 0; offset < data.length || offset === 0; offset += ENV_WRITE_CHUNK_BYTES) {
			result = await this.call(offset === 0 ? method : "appendFile", [path, data.subarray(offset, offset + ENV_WRITE_CHUNK_BYTES)], context);

			if (!result.ok) return result;
		}

		return result;
	}

	truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
		return this.call("truncateFile", [path, size], context);
	}
	flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		return this.call("flushFile", [path], context);
	}
	renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		return this.call("renameFile", [sourcePath, destinationPath], context);
	}
	fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		return this.call("fileInfo", [path], context);
	}
	listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		return this.call("listDir", [path], context);
	}
	canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.call("canonicalPath", [path], context);
	}
	exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		return this.call("exists", [path], context);
	}
	createDir(
		path: string,
		options:
			| {
					recursive?: boolean;
			  }
			| undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.call("createDir", [path, options], context);
	}
	remove(
		path: string,
		options:
			| {
					recursive?: boolean;
					force?: boolean;
			  }
			| undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.call("remove", [path, options], context);
	}
	createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
		return this.call("createTempDir", [prefix], context);
	}
	createTempFile(
		options:
			| {
					prefix?: string;
					suffix?: string;
			  }
			| undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		return this.call("createTempFile", [options], context);
	}
	async openBinaryReader(...args: Parameters<ExecutionEnv["openBinaryReader"]>): Promise<Result<BinaryReader, FileError>> {
		const [path, options, context] = args;

		const result = await this.call<Result<number, FileError>>("openBinaryReader", [path, options], context);

		if (!result.ok) return result;
		const target = result.value;

		return {
			ok: true,
			value: {
				info: (ctx) => this.call("info", [], ctx, target),
				read: (offset, length, ctx) => this.call("read", [offset, length], ctx, target),
				scanLines: (options, ctx) => this.call("scanLines", [options], ctx, target),
				close: (ctx) => this.call("close", [], ctx, target),
			},
		};
	}
	async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		const result = await this.call<Result<number, FileError>>("openTextLineReader", [path], context);

		if (!result.ok) return result;
		const target = result.value;

		return {
			ok: true,
			value: {
				readLine: (ctx) => this.call("readLine", [], ctx, target),
				close: (ctx) => this.call("close", [], ctx, target),
			},
		};
	}
	async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		const result = await this.call<Result<number, FileError>>("openDirReader", [path], context);

		if (!result.ok) return result;
		const target = result.value;

		return {
			ok: true,
			value: {
				next: (maxEntries, ctx) => this.call("next", [maxEntries], ctx, target),
				close: (ctx) => this.call("close", [], ctx, target),
			},
		};
	}
	async watch(...args: Parameters<ExecutionEnv["watch"]>): Promise<Result<FileWatcher, FileError>> {
		const [targets, onChange, context] = args;

		const result = await this.call<Result<{ handle: number; mode: FileWatcher["mode"] }, FileError>>("watch", [targets], context, 0, undefined, onChange);

		if (!result.ok) {
			for (const [watchId, callback] of this.watchers) if (callback === onChange) this.watchers.delete(watchId);

			return result;
		}

		return {
			ok: true,
			value: {
				mode: result.value.mode,
				close: async (ctx) => {
					await this.call("close", [], ctx, result.value.handle);

					for (const [watchId, callback] of this.watchers) if (callback === onChange) this.watchers.delete(watchId);
				},
			},
		};
	}
}
