import { askPython, drawCases, knownToPython, PROPERTIES } from "./properties.ts";
import { writeVectors } from "./vectors.ts";

const CASES = 200;

const named = process.argv.slice(2);

for (const property of PROPERTIES.filter((each) => named.length === 0 || named.includes(each.name))) {
	const cases = knownToPython(drawCases(property, CASES));
	const answers = askPython(property, cases);

	if (answers === undefined) throw new Error("freezing the vectors needs python3 on PATH, as nix develop gives");
	writeVectors(
		property.name,
		cases.map((input, index) => ({ case: input, python: answers[index] ?? null })),
	);
	console.log(`${property.name}: ${cases.length} vectors`);
}
