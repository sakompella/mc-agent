import { askPython, drawCases, PROPERTIES } from "./properties.ts";
import { writeVectors } from "./vectors.ts";

const CASES = 200;

for (const property of PROPERTIES) {
	const cases = drawCases(property, CASES);
	const answers = askPython(property, cases);

	if (answers === undefined) throw new Error("freezing the vectors needs python3 on PATH, as nix develop gives");
	writeVectors(property.name, cases.map((input, index) => ({ case: input, python: answers[index] ?? null })));
	console.log(`${property.name}: ${cases.length} vectors`);
}
