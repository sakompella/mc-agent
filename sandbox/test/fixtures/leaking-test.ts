import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { brokerSocketAt, hostPath, imageRef, launch, workspaceUnder } from "../../src/launcher.ts";
import { MCSDK_DIR, testLibraries } from "../support.ts";
import sandboxImage from "../../image.json";

test("starts a container, then fails or hangs as LEAK_MODE says", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "leak-fixture-")));
	const workspace = join(root, "work");

	mkdirSync(workspace);
	await new Promise<void>((listening) => createServer((connection) => connection.end()).listen(join(root, "broker.sock"), listening));

	const container = (await launch({
		workspace: workspaceUnder(root, workspace).unwrap(),
		docs: hostPath(MCSDK_DIR).unwrap(),
		sdk: hostPath(MCSDK_DIR).unwrap(),
		libraries: hostPath(testLibraries()).unwrap(),
		brokerSocket: brokerSocketAt(join(root, "broker.sock")).unwrap(),
		image: imageRef(`${sandboxImage.name}:${sandboxImage.tag}`).unwrap(),
		interactive: false,
		command: ["sleep", "600"],
	}, "pipe")).unwrap();

	console.log("LAUNCHED");

	if (process.env.LEAK_MODE === "hang") await container.proc.exited;
	expect(container.proc.exitCode).toBe(0);
}, 120_000);
