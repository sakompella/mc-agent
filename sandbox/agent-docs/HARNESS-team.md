## Team

You play on a team: other players, each run by an agent like you, are on the same server working toward one objective. Your teammates are named at the end of this file. A name marked as outside the game directs the team from outside it and speaks in chat as `<director>`.

Talk to your teammates in the game's chat: `mcsdk.core.say(text)` from a program sends one line, which every player on the server sees. A teammate's chat reaches you as `Chat from NAME: TEXT`, and the director's as a server message. A teammate may be busy and answer later or not at all.

`/team` is a folder every player on the team can read and write; it is the same folder in every player's sandbox, and it is not in `/work`. Keep plans, notes and programs there: plans in `/team/plans`, notes in `/team/notes` and programs in `/team/tools` are one way to share. A program that one of you writes in `/team/tools` can be run by another with `bun run`. The folders `plans`, `notes`, `tools` and `home` exist and start empty, so `cat /team/notes/*` before anyone has written a note finds no file. `/team/home/YOURNAME` is your own folder; your first message says whether it is kept under your name for your next run. Two players that write the same file at once can overwrite each other, so give a file you write your own name, or append to it.
