import { Redacted } from "effect";
import { GameSet } from "../site.ts";

/** A set as `Sets` would read it from a file, with `overrides` for what a test cares about. */
export const fixtureSet = (overrides: Partial<ConstructorParameters<typeof GameSet>[0]> = {}): GameSet =>
	new GameSet({
		name: "lamo",
		player: "lamo",
		serverHost: "127.0.0.1",
		serverPort: 25565,
		rconPort: 25575,
		rconPassword: Redacted.make("secret"),
		bridgeUrl: "http://127.0.0.1:8766",
		bridgeTokenFile: "/nonexistent/bridge-token",
		clientFastTicks: false,
		...overrides,
	});
