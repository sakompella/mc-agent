import { Effect } from "effect";
import { Remote, type RemoteFailed, type RemoteHost } from "./remote.ts";

/** Seconds in a `ps -o time=` value, `[[dd-]hh:]mm:ss`. */
export const psSeconds = (text: string): number => {
	const [days, clock] = text.includes("-") ? [Number(text.slice(0, text.indexOf("-"))), text.slice(text.indexOf("-") + 1)] : [0, text];

	return clock.split(":").reduceRight((sum, part, at, parts) => sum + Number(part) * 60 ** (parts.length - 1 - at), days * 86_400);
};

/** The CPU seconds a process has used and its resident memory in MB, as `ps` on `host` reports them. */
export const processUse = (host: RemoteHost, pid: number): Effect.Effect<{ readonly cpuSeconds: number; readonly rssMb: number }, RemoteFailed, Remote> =>
	Effect.gen(function* () {
		const remote = yield* Remote;
		const answer = yield* remote.run(host, `ps -o time=,rss= -p ${pid}`);
		const [time = "", rss = ""] = answer.stdout.trim().split(/\s+/);

		return { cpuSeconds: psSeconds(time), rssMb: Number(rss) / 1024 };
	});

/** The last garbage-collection pause in the end of a GC log, as its line reads after the decorations. */
export const lastGcPause = (log: string): string | undefined => {
	const pause = log
		.split("\n")
		.slice(-200)
		.findLast((line) => line.includes("Pause"));

	if (pause === undefined) return undefined;

	const decoration = pause.indexOf("] ");

	return decoration < 0 ? pause : pause.slice(decoration + 2);
};
