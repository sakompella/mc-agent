import { Clock, Deferred, Effect, Ref, Result } from "effect";
import { round } from "@lamo/core/python-numbers";
import type { VerifierSpec } from "./bench-scoring.ts";
import { deathCount, readPosition } from "./replies.ts";
import { Stop } from "./runner.ts";
import type { Scoring } from "./scoring.ts";
import type { Stage } from "./stage.ts";
import type { Member } from "./team.ts";
import { appendChat, countLines, TEAM_FILES } from "./team-files.ts";
import { teamEnd, teamFields } from "./team-score.ts";
import { writeAtomic } from "./world-backup.ts";

/**
 * Polls every player's score, by `verifier`, each `pollS` until a player's score ends the run, `seconds` have passed, every agent stopped by itself, or Ctrl-C. Times are wall-clock
 * seconds from `start`. After each poll it appends the players' new chat to the chat log and rewrites `live.json` in the team's directory, for whoever watches the run: the time played and the cap, the team's score so far,
 * each player's and its deaths, how many lines the chat log holds, and `ended`, false until the poll that ends the run, then why it ended (Ctrl-C is not written).
 */
export const watchTeam = (stage: Stage, verifier: VerifierSpec, members: ReadonlyArray<Member>, scores: Ref.Ref<Record<string, Scoring>>, start: number, teamDir: string, chatHeard: Ref.Ref<number>) =>
	Effect.gen(function* () {
		const { requested } = yield* Stop;
		const elapsed = Effect.map(Clock.currentTimeMillis, (ms) => (ms - start) / 1000);
		const over = (end: string) => Effect.map(elapsed, (runS) => ({ end, runS }));

		while (true) {
			if (yield* Deferred.isDone(requested)) return yield* over("stopped");
			const tick = yield* Clock.currentTimeMillis;
			const at = yield* elapsed;
			const ended = yield* Effect.forEach(members, (member) => member.contestant.ended);
			const next: Record<string, Scoring> = {};

			for (const [player, scoring] of Object.entries(yield* Ref.get(scores))) {
				const polled = yield* Effect.result(Effect.flatMap(readPosition(player), (position) => scoring.poll(player, at, position)));

				next[player] = Result.isSuccess(polled) ? polled.success : scoring;
			}

			yield* Ref.set(scores, next);
			yield* appendChat(stage.runId, `${teamDir}/${TEAM_FILES.chat}`, chatHeard);
			const byPlayer = Object.fromEntries(Object.entries(next).map(([player, scoring]) => [player, scoring.fields]));

			const deaths = Object.fromEntries(
				yield* Effect.forEach(Object.keys(next), (player) =>
					Effect.map(
						Effect.orElseSucceed(deathCount(player), () => null),
						(count) => [player, count] as const,
					),
				),
			);

			const end = teamEnd(Object.values(next).map((scoring) => scoring.end(at))) ?? (ended.every(Boolean) ? "contestant-ended" : at >= stage.seconds ? "time" : undefined);

			const live = {
				run_id: stage.runId,
				elapsed_s: round(at, 1),
				seconds: stage.seconds,
				score: teamFields(verifier, byPlayer),
				by_player: byPlayer,
				deaths,
				ended: end ?? false,
				chat_lines: yield* countLines(`${teamDir}/${TEAM_FILES.chat}`),
			};

			yield* writeAtomic(`${teamDir}/${TEAM_FILES.live}`, `${JSON.stringify(live, null, 2)}\n`).pipe(Effect.ignore);

			if (end !== undefined) return yield* over(end);
			const wait = Math.max(0, stage.scoring.pollS * 1000 - ((yield* Clock.currentTimeMillis) - tick));

			if (yield* Effect.raceFirst(Effect.as(Deferred.await(requested), true), Effect.as(Effect.sleep(wait), false))) return yield* over("stopped");
		}
	});
