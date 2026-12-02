import { copyTree } from "../../core/src/copy-tree.ts";

export { copyTree };

/** The runtime runs the copy through `podman unshare`, since the workspace's files belong to a subordinate uid: `bun copy-tree.ts FROM TO` prints the skipped paths as JSON. */
if (import.meta.main) {
	const [from = "", to = ""] = process.argv.slice(2);

	process.stdout.write(JSON.stringify(copyTree(from, to)));
}
