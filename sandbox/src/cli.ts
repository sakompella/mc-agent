import { parseArgs } from "node:util";
import { hardenedText, pinTag } from "./seccomp.ts";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin`;

const fail = (message: string): never => {
	console.error(message);

	return process.exit(1);
};

const { positionals } = parseArgs({ allowPositionals: true });

const [command, ...rest] = positionals;

switch (command) {
	case "seccomp": {
		const text = hardenedText();

		if (text.isErr()) fail(text.error.message);
		else process.stdout.write(text.value);
		break;
	}

	case "seccomp-pin": {
		const [tag] = rest;

		if (tag === undefined) fail(USAGE);
		else {
			const pin = await pinTag(tag);

			if (pin.isErr()) fail(pin.error.message);
			else console.log(JSON.stringify(pin.value, null, 2));
		}

		break;
	}

	default:
		fail(USAGE);
}
