## act

This run has the `act` tool. It runs a short TypeScript snippet in one Bun process that stays running in the sandbox between calls, so a call takes tens of milliseconds plus what the snippet waits for. It is for a few quick steps at a time: look, observe, aim, mine, walk a little.

The snippet is the body of an async function, or one expression. In scope are `mcsdk`, `core`, `bot`, `waitFor`, `state` (the state before the snippet ran, as `core.state()` gives it, read only when the snippet uses the variable `state`; a property such as `o.state` does not read it) and `kept`, an object that stays between calls for your own values. The process takes control before each snippet. The call answers with the snippet's value, its console output and the state after it, as a bash answer ends with it, or with what it threw.

Calls run one at a time. A call that passes its `timeout` (10 seconds unless given) kills the process, which releases the keys and loses `kept`. The next call starts a new process. A program you run with bash that takes control takes it from the act process until the next act. Between calls the act process does not count as running (see Stops), and neither does work a snippet started without waiting for it, so a turn that ends while only that work goes on is at a stop. Write a program and run it with bash for anything longer.
