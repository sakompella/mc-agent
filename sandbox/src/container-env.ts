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
} from "@earendil-works/pi-durable/env";
import { Readable, Writable } from "node:stream";
import { launch, type SandboxSpec, type Container } from "./launcher.ts";
import { readReplies, send, type Reply, type WireValue } from "./env-protocol.ts";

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
		}
	>();
	private readonly watchers = new Map<number, (change: WatchChange) => void>();
	private readonly input: Writable;
	private stopped = false;
	private constructor(private readonly container: Container<"pipe">) {
		this.input = new Writable({
			write: (chunk: Buffer, _encoding, callback) => {
				container.proc.stdin?.write(chunk);
				callback();
			},
		});
		void new Response(container.proc.stderr).text().then((stderr) => {
			this.fail(`Environment container ended: ${stderr}`);
		});
		void readReplies(Readable.fromWeb(container.proc.stdout), (reply) => this.receive(reply)).catch((error: Error) => this.fail(String(error)));
	}
	static async start(spec: Omit<SandboxSpec, "command" | "interactive" | "executionToken">): Promise<ContainerExecutionEnv> {
		const container = (
			await launch(
				{
					...spec,
					executionToken: null,
					interactive: true,
					command: ["bun", "/opt/lamo/env-server.js"],
				},
				"pipe",
			)
		).unwrap();

		const env = new ContainerExecutionEnv(container);
		const ready = await env.absolutePath(".", BACKGROUND_CONTEXT);

		if (!ready.ok) {
			await env.cleanup(BACKGROUND_CONTEXT);
			throw ready.error;
		}

		return env;
	}
	private fail(message: string): void {
		this.stopped = true;

		for (const call of this.pending.values()) call.resolve(err<never, FileError>(new FileError("unknown", message)));
		this.pending.clear();
		this.watchers.clear();
	}
	private receive(reply: Reply): void {
		if (reply.kind === "change") {
			// SAFETY: WatchChange is produced only by the baked upstream NodeExecutionEnv.
			this.watchers.get(reply.id)?.(reply.value as WatchChange);

			return;
		}

		const call = this.pending.get(reply.id);

		if (call === undefined) return;

		if (reply.kind === "output") {
			try {
				call.output?.(reply.text, call.context, { stream: reply.stream });
			} catch {
				send(this.input, { kind: "cancel", id: reply.id });
				call.resolve(err<never, ExecutionError>(new ExecutionError("callback_error", "Output callback failed")));
				this.pending.delete(reply.id);
			}

			return;
		}

		this.pending.delete(reply.id);
		// SAFETY: the baked server serializes only upstream result values.
		call.resolve(reply.value as WireValue);
	}
	private async call<T>(method: string, args: unknown[], context: Context, target = 0, output?: ShellExecOptions["onOutput"], change?: (change: WatchChange) => void): Promise<T> {
		if (this.stopped) throw new Error("Environment container is closed");
		const id = ++this.sequence;

		if (change !== undefined) this.watchers.set(id, change);
		const abort = () => send(this.input, { kind: "cancel", id });

		const result = new Promise<WireValue>((resolve) => {
			this.pending.set(id, { resolve, output, context });
			send(this.input, {
				kind: "call",
				id,
				target,
				method,
				args,
				cwd: this.cwd,
				aborted: context.abortSignal?.aborted ?? false,
			});
			context.abortSignal?.addEventListener("abort", abort, { once: true });
		});

		try {
			// SAFETY: The baked server returns the upstream method's result over private launcher stdio.
			return (await result) as T;
		} finally {
			context.abortSignal?.removeEventListener("abort", abort);
		}
	}
	async cleanup(_context: Context): Promise<void> {
		await this.container.kill();
		await this.container.proc.exited;
		this.input.destroy();
		this.fail("Environment container is closed");
	}
	exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
		const { onOutput, ...remote } = options ?? {};

		return this.call("exec", [command, remote], context, 0, onOutput);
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
	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.call("writeFile", [path, content], context);
	}
	appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.call("appendFile", [path, content], context);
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
		const id = this.sequence + 1;

		const result = await this.call<Result<{ handle: number; mode: FileWatcher["mode"] }, FileError>>("watch", [targets], context, 0, undefined, onChange);

		if (!result.ok) {
			this.watchers.delete(id);

			return result;
		}

		return {
			ok: true,
			value: {
				mode: result.value.mode,
				close: async (ctx) => {
					await this.call("close", [], ctx, result.value.handle);
					this.watchers.delete(id);
				},
			},
		};
	}
}
