import { writeFileSync } from "node:fs";
import { fixedRunBodies } from "./request-bodies.ts";

/**
 * Writes the request bodies of the fixed simulated run, one per line, to the file named first. It made
 * `fixtures/request-bodies.jsonl` from 672b283, the commit before the height grid, in a temporary worktree:
 *
 *   git worktree add --detach /tmp/base 672b283 && ln -s "$PWD/agent-ts/node_modules" /tmp/base/agent-ts/node_modules
 *   cp agent-ts/test/request-bodies.ts agent-ts/test/write-request-bodies.ts /tmp/base/agent-ts/test/
 *   (cd /tmp/base/agent-ts && bun run test/write-request-bodies.ts /tmp/bodies.jsonl)
 *
 * It was rewritten once for the standing file (ticket #5): the main model's system text, the descriptions of `say` and `recall`, `say`'s
 * `reply_to`, and the first user message changed; the movement controller bodies are the same bytes. It was rewritten again for chat
 * events (ticket #6): only `say`'s description and its 256-character limit changed, in the main model's seven bodies. It was rewritten
 * before for the removed hazard question (ADR-0022). The careful movement bodies (#10) were appended after the movement bodies; the
 * earlier lines did not change. It was rewritten for the action mode line (#12): the main model's seven bodies gained that line. It was rewritten
 * for the `mode` tool (#13): the main model's seven bodies gained the tool and the layers' wording in `move` and the mode line. It was rewritten
 * for careful movement's cruise answer (#13): the careful bodies' system text gained that answer. It was rewritten again for the `mode` tool's
 * description (#13): the main model's seven bodies changed in that one sentence. It was rewritten for the Decider's new model id
 * (`perplexity/pplx-decider-v1.2`, replacing v1.1 27B): only `model` changed, in the Decider's request bodies. It was rewritten for the claim that is
 * recorded when made (#24): one `say` result in the seventh main body. It was rewritten for the `reconsider` tool (#26): the main model's seven bodies
 * gained the tool after `say`. It was rewritten for the 5000 ms `interact` hold: the main model's seven bodies changed in that tool's
 * description and its allowed `ms` values.
 *
 * When a request changes on purpose, rewrite the file in place and say in the commit what changed:
 *
 *   (cd agent-ts && bun run test/write-request-bodies.ts test/fixtures/request-bodies.jsonl)
 */
writeFileSync(process.argv[2] ?? "request-bodies.jsonl", `${(await fixedRunBodies()).join("\n")}\n`);
