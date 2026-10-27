import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RESOURCE_LIMITS } from "./resource-limits.ts";

let bytes = 0;

let entries = 0;

const directories = [process.argv[2] ?? ""];

while (directories.length > 0 && bytes <= RESOURCE_LIMITS.workspaceSoftBytes && entries <= RESOURCE_LIMITS.workspaceSoftEntries) {
	const directory = directories.pop();

	if (directory === undefined) break;

	let names: string[];

	try {
		names = readdirSync(directory);
	} catch {
		continue;
	}

	for (const name of names) {
		const path = join(directory, name);
		let stat;

		try {
			stat = lstatSync(path);
		} catch {
			continue;
		}

		entries += 1;
		bytes += stat.size;

		if (stat.isDirectory() && !stat.isSymbolicLink()) directories.push(path);

		if (bytes > RESOURCE_LIMITS.workspaceSoftBytes || entries > RESOURCE_LIMITS.workspaceSoftEntries) break;
	}
}

console.log(JSON.stringify({ bytes, entries }));
