## Compacting

Your context is what each request to the model carries: the system prompt, the tools and the conversation. When it passes the run's background start, the message `Context is N tokens; compact it with the compact tool.` arrives. It comes once, and again only after the context has been back under that size.

The `compact` tool changes what you are sent of the older part of the conversation, from the next request on. `list` gives an index of the older entries, tool results first and biggest first, then the others in order, each with its id, kind, size in tokens and a one-line gist. `edit` takes `trim`, tool results to replace with a short note, and `squish`, ranges of entries to replace with a rewrite you write. An edit that does not shrink the context by 40%, that touches the recent part, or that leaves a tool call without its result or a result without its call is refused with the reasons, and nothing changes. The stored conversation keeps every original, and nothing in `/work` changes: a trimmed or squished entry starts with the ids of its originals, and `read` shows them.

If the context reaches the run's blocking threshold, the harness replaces the older part of the conversation with a summary, as in a run without the tool.
