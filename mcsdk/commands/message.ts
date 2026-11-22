#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { connect } from "../src/client.ts";
import { programHello } from "../src/execution.ts";

const USAGE = `usage: message NAME|all TEXT...
       message --roster

Sends TEXT to the teammate NAME, or to every other player on the team with \`all\`. It reaches their main conversation as a message.
\`message --roster\` prints you and your teammates, and what each was asked to do. Only the main conversation's programs can message; a run with no team refuses.`;

function usage(problem: string): never {
	console.error(`message: ${problem}\n${USAGE}`);
	process.exit(2);
}

const parse = () => {
	try {
		return parseArgs({ allowPositionals: true, options: { roster: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
	} catch (error) {
		return usage(error instanceof Error ? error.message : String(error));
	}
};

const { positionals, values } = parse();

if (values.help === true) {
	console.log(USAGE);
	process.exit(0);
}

const { core } = connect(process.env.MCSDK_BROKER ?? "/run/broker.sock", programHello);

if (values.roster === true) {
	if (positionals.length > 0) usage("--roster takes no other argument");
	const answer = await core.send({ kind: "team.roster" });

	if (answer.isErr()) {
		console.error(`message: ${answer.error.message}`);
		process.exit(1);
	}

	for (const { name, outside } of answer.value.roster) console.log(`${name}${name === answer.value.player ? " (you)" : ""}${outside === true ? " (outside the game)" : ""}`);
	process.exit(0);
}

const [to, ...words] = positionals;

if (to === undefined || words.length === 0) usage("give a name (or all) and the text");

const sent = await core.message(to, words.join(" "));

if (sent.isOk()) console.log(`sent to ${sent.value.to}`);
else {
	console.error(`message: ${sent.error.kind}${"message" in sent.error ? `: ${sent.error.message}` : ""}`);
	process.exitCode = 1;
}
