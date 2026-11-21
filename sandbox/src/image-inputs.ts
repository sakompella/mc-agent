import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import sandboxImage from "../image.json";

/** The label `image.nix` puts on the images it builds: the hash of the files they are built from. */
export const IMAGE_INPUTS_LABEL = "lamo.image-inputs";

const sha256 = (bytes: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** The hash `image.nix` computes for this checkout: the sha256 of each file `image.json` lists as an input, joined by newlines, hashed again. */
export const checkoutImageInputs = (): string => sha256(sandboxImage.inputs.map((file) => sha256(readFileSync(resolve(import.meta.dir, "..", file)))).join("\n"));

/** What to tell a run whose image was built from other inputs than the checkout's, or null when it matches. `labelled` is the image's `lamo.image-inputs` label, null or empty when it has none. */
export const staleImageRefusal = (image: string, labelled: string | null, checkout: string): string | null =>
	labelled === checkout
		? null
		: `the image ${image} in this checkout's launcher store ${labelled ? `was built from other inputs (${labelled})` : "has no inputs label (it was built before the label)"} than this checkout's (${checkout}); rebuild and load it (sandbox/README.md, "Images"): nix build .#sandbox-image --out-link OUT && nix develop -c bun sandbox/src/cli.ts load OUT`;
