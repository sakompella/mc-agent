#!/usr/bin/env bun
import { connect } from "../src/client.ts";
import { programHello } from "../src/execution.ts";
import { delayText, HEARTBEAT_LIMITS, parseDelay } from "../src/heartbeat.ts";

const USAGE = `usage: heartbeat in DELAY [NOTE...]
       heartbeat every DELAY [NOTE...]
       heartbeat list
       heartbeat cancel ID

Wakes your main conversation with the message \`Heartbeat ID: NOTE\`: once after DELAY with \`in\`, or every DELAY with \`every\` until you cancel it or the run ends.
DELAY is a whole number with s, m or h, like 30s, 3m or 1h, from 5s to 24h of play; time the run is paused does not count.
A pending \`in\` heartbeat counts as something of yours running, so no nudge comes while it waits; an \`every\` heartbeat does not. At most ${HEARTBEAT_LIMITS.pending} are pending at once.`;

function usage(problem: string): never {
	console.error(`heartbeat: ${problem}\n${USAGE}`);
	process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "-h" || command === "--help") {
	console.log(USAGE);
	process.exit(0);
}

const { core } = connect(process.env.MCSDK_BROKER ?? "/run/broker.sock", programHello);

const refused = (error: { message: string }): never => {
	console.error(`heartbeat: ${error.message}`);
	process.exit(1);
};

if (command === "list") {
	if (rest.length > 0) usage("list takes no argument");
	const answer = await core.send({ kind: "heartbeat.list" });

	if (answer.isErr()) refused(answer.error);
	else if (answer.value.heartbeats.length === 0) console.log("no heartbeats pending");
	else
		for (const { id, every, ms, leftMs, note } of answer.value.heartbeats)
			console.log(
				`${id}  ${every ? "every" : "in"} ${delayText(ms)}  next in ${delayText(leftMs)} (about ${new Date(Date.now() + leftMs).toISOString().slice(11, 19)} UTC)${note === null ? "" : `  ${note}`}`,
			);
} else if (command === "cancel") {
	const [heartbeat] = rest;

	if (heartbeat === undefined || rest.length > 1) usage("give one heartbeat id, like h1");
	const answer = await core.send({ kind: "heartbeat.cancel", heartbeat });

	if (answer.isErr()) refused(answer.error);
	else console.log(`cancelled ${answer.value.cancelled}`);
} else if (command === "in" || command === "every") {
	const [written, ...words] = rest;
	const ms = written === undefined ? null : parseDelay(written);

	if (ms === null || ms < HEARTBEAT_LIMITS.minMs || ms > HEARTBEAT_LIMITS.maxMs) usage("DELAY is 5s to 24h, written as a whole number with s, m or h, like 30s, 3m or 1h");
	const note = words.join(" ");
	const every = command === "every";
	const answer = await core.send(note.trim() === "" ? { kind: "heartbeat", ms, every } : { kind: "heartbeat", ms, every, note });

	if (answer.isErr()) refused(answer.error);
	else console.log(`heartbeat ${answer.value.id} ${command} ${delayText(ms)}`);
} else usage(command === undefined ? "give in, every, list or cancel" : `no command ${command}`);
