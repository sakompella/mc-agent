#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { mcsdk, type Papercut } from "../src/index.ts";

const USAGE = 'usage: papercut "summary" --expected "..." --happened "..." [--reproduce "..."]';

function usage(problem: string): never {
	console.error(`papercut: ${problem}\n${USAGE}`);
	process.exit(2);
}

const parse = () => {
	try {
		return parseArgs({ allowPositionals: true, options: { expected: { type: "string" }, happened: { type: "string" }, reproduce: { type: "string" } } });
	} catch (error) {
		return usage(error instanceof Error ? error.message : String(error));
	}
};

const { positionals, values } = parse();

if (positionals.length !== 1 || values.expected === undefined || values.happened === undefined) usage("give one summary, --expected and --happened");

const report: Papercut = { summary: positionals[0] ?? "", expected: values.expected, happened: values.happened };

if (values.reproduce !== undefined) report.reproduce = values.reproduce;

const filed = await mcsdk.papercut(report);

if (filed.ok) console.log("recorded");
else {
	console.error(`papercut: ${filed.error.kind}${filed.error.kind === "BadArgument" ? ` at ${filed.error.field}: ${filed.error.message}` : ""}`);
	process.exitCode = 1;
}
