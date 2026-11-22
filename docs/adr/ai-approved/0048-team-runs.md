# 0048. Team runs: several agents, one world, one score

- Status: accepted
- Date: 2026-11-21
- Approved by: none yet (agent decision, recording Aditya's design points of 2026-11-21)

## Context

Aditya, 2026-11-21: several programming agents should play as different players on one server toward one team objective, with one team score ("swarm mode"). Earlier work: a prime-agent pilot where each player was a prime-agent session over the SDK (its lead could not spawn its workers, and nobody could say where they were); YC Labs' team mode (a roster, direct messages with unread counts, one shared machine with plans, notes and tools, public chat off, staggered starts, a personality per agent); RuneBench, where one model writes the code that drives many players. Identical agents that vote add little; agents that split the work buy speed. Aditya, 2026-11-21: no roles; the players get the objective, the roster and the means to talk, and split the work themselves if they want. Later that day: players need distinct identities, a real name and their own notes tied to it; Anthropic's report on multi-agent work found that an individual identity with its own data cuts duplicated work, and that agents should treat other agents' messages as claims to check.

## Decision

A team run is a run spec with `team`: one set's server and world, one task, and one player per entry of `team.players`, each its own programming agent (ADR-0042) with its own main loop, sandbox, broker and client, as in a single-player run.

- **The players choose their own split.** No player is given a role. Each may have a personality in the spec, told only to itself, so that the players' attempts differ, and its own agent settings over the run's (a different model or effort, say). Its first message states the team objective, that the team is scored together, the other players' names and its personality if it has one. Nothing more about how to play.
- **Each player is someone.** A player has its own name in the game, chosen for the client that plays it (`tools/clients.sh rename`), not the set's, and its own folder `/team/home/NAME`. With a team home (`team.home`) that folder is kept under the name from run to run, so a player's notes stay its own and the players' work is less alike. A player's first message says that a teammate's message is a claim to check, not an order.
- **Messages are pushed.** A player sends a message to one player or to all with the `message` command or `mcsdk.core.message`; the broker stamps the sender, so no player can speak for another. A message reaches the recipient's main conversation the way chat does (ADR-0024), at its next step, and programs see it in the event journal. Messages go through a mailbox file in the team's run directory that each player's runtime follows; nothing reaches another player's sandbox but its own messages.
- **One shared folder.** Every sandbox of the run mounts the team's `shared/` folder at `/team`, read-write, so a player can leave plans and notes and write a program another runs. It holds nothing of the evaluator's.
- **Public chat stays on.** The game's chat is part of what a player sees; the agents may use it.
- **One world, one score.** The evaluator sets the world up once, puts every player on the start with nothing, starts the agents a few seconds apart, and scores the team from server state: done when any player meets the objective; each milestone at the first player to reach it; counted rewards (iron ingots held) summed over the players. The time limit is the team's, in wall-clock seconds; one agent's rate-limit pause does not freeze the game, since the others play on.
- **Records per player.** Each player's run is an ordinary run directory and run record, named after the team's run and the player, so the run viewer and `liveeval history` show each; the team's directory holds the roster, the mailbox, the shared folder, the server telemetry and `team.json` with the team score.
- **A world may last.** A team run may save its world, as it leaves it, as a template (`team.save_world_as`), so the next run plays on what the team built; inventories are not carried. Off unless the spec names it; a scored comparison plays a fresh template.
- **Fairness is unchanged.** ADR-0030 holds for each player: a player learns of another only from what it sees and from what that player chose to say. Reads beyond a fair player's (a coordinates read, say) are separate switches, off by default.

## Consequences

- A team of N costs N clients, N sandboxes and N agents' model calls; the clients are the limit (each a full game client).
- Players of one server need their own clients and bridges (`tools/clients.sh add`), and the server must allow them (`MC_MAX_PLAYERS`).
- Without a position read, "come to me" works only by sight; the common start is what lets players find each other.
- A team score is not comparable to a single player's score of the same task.
