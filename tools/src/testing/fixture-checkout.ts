import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const BASE: ReadonlyMap<string, string> = new Map([
	["client/player_name.txt", "lamo\n"],
	["run/site.env", "MC_SERVER_HOST=10.0.0.1\nMC_SERVER_PORT=25565\nMC_RCON_PASSWORD='a b'\nm5_ssh() { ssh x; }\nMC_SERVER_SSH=\"ssh -o ConnectTimeout=10 me@host\"  # the server host\n"],
	["run/sets/lamo_b.env", "MC_SERVER_PORT=25566\nMC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_TOKEN_FILE=/t/b.token\n"],
	["run/sets/lamo_c.env", "MC_CLIENT_PORT=8768\n"],
]);

/** A checkout's root with the files sets are read from: three sets, one of which lacks its bridge settings. `files` replace or add to them, by path. */
export const fixtureCheckout = (files: ReadonlyMap<string, string> = new Map()): string => {
	const root = mkdtempSync(join(tmpdir(), "checkout-"));

	for (const [path, text] of new Map([...BASE, ...files])) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}

	return root;
};
