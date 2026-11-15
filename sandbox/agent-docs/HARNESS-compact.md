## Compacting

Your context is what each request to the model carries: the system prompt, the tools and the conversation. When it passes the run's background start, the message `Context is N tokens; compact it with the compact tool.` arrives. It comes once. It comes again only after the context has been back under that size.

The `compact` tool changes what you are sent of the older part of the conversation, from the next request on. `list` gives an index of the older entries: tool results first, biggest first, then the others in order. Each line has the entry's id, kind, size in tokens and a one-line gist. `edit` takes `trim` and `squish`. A trim replaces a tool result with a short note. A squish replaces a range of entries with a rewrite you write. The tool refuses an edit, with the reasons, if it does not shrink the context by 40%, if it touches the recent part, or if it leaves a tool call without its result or a result without its call. Then nothing changes. An edit never changes the system prompt or the first message of the run, which states the objective.

The stored conversation keeps every original, and nothing in `/work` changes. A trimmed or squished entry starts with the ids of its originals, and `read` shows them.

If the context reaches the run's blocking threshold, the harness replaces the older part of the conversation with a summary, as in a run without the tool. The summary states the objective.
