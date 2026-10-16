/** A block state as the mod writes it (`BlockStateParser.serialize`), e.g. `minecraft:oak_stairs[facing=east,half=bottom]`. */
export interface BlockState {
	namespace: string;
	name: string;
	properties: Partial<Record<string, string>>;
}

const BLOCK_STATE = /^(?:([a-z0-9_.-]+):)?([a-z0-9_./-]+)(?:\[(.*)\])?$/;

/** Parses a block state string, or returns null when it is not one. A missing namespace is `minecraft`. */
export function parseBlockState(text: string): BlockState | null {
	const match = BLOCK_STATE.exec(text);

	if (match === null) return null;

	const [, namespace = "minecraft", name = "", props] = match;
	const properties: Partial<Record<string, string>> = {};

	for (const pair of props === undefined || props === "" ? [] : props.split(",")) {
		const eq = pair.indexOf("=");

		if (eq <= 0 || eq === pair.length - 1) return null;
		properties[pair.slice(0, eq)] = pair.slice(eq + 1);
	}

	return { namespace, name, properties };
}
