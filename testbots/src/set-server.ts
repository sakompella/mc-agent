import { join } from "node:path";
import { Result, TaggedError } from "better-result";
import Type from "typebox";
import { Value } from "typebox/value";
import type { Server } from "./test-bot.ts";

export class BadServerConfig extends TaggedError("BadServerConfig")<{ message: string }> {}

const Address = Type.Object({ host: Type.String(), port: Type.Integer({ minimum: 1, maximum: 65_535 }) });

const REPO_ROOT = join(import.meta.dir, "..", "..");

/**
 * The game server of the set LAMO_SET names (the default set without it), as `tools/site_env.py` reads the set's settings for every
 * other program, so the bots and the evaluator never disagree on which server a set is.
 */
export function serverOfSet(environment: Readonly<Record<string, string | undefined>> = process.env): Result<Server, BadServerConfig> {
	const done = Bun.spawnSync(["python3", join(REPO_ROOT, "tools", "site_env.py"), "address"], { env: { ...environment }, stderr: "pipe" });

	if (done.exitCode !== 0) return Result.err(new BadServerConfig({ message: `tools/site_env.py: ${done.stderr.toString().trim() || `exit ${done.exitCode}`}` }));

	const address = Result.try(() => JSON.parse(done.stdout.toString()));

	if (address.isErr() || !Value.Check(Address, address.value)) {
		return Result.err(new BadServerConfig({ message: `tools/site_env.py printed no address: ${done.stdout.toString().slice(0, 120)}` }));
	}

	return Result.ok({ host: address.value.host, port: address.value.port });
}
