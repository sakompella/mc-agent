import { fixtureCheckout } from "./fixture-checkout.ts";

const VANILLA = {
	mainClass: "net.minecraft.client.main.Main",
	libraries: [
		{ name: "org.lwjgl:lwjgl:3.3.3", downloads: { artifact: { path: "org/lwjgl/lwjgl/3.3.3/lwjgl-3.3.3.jar" } } },
		{ name: "org.lwjgl:lwjgl-natives:3.3.3", downloads: { artifact: { path: "org/lwjgl/natives/osx.jar" } }, rules: [{ action: "allow", os: { name: "osx", arch: "arm64" } }] },
		{ name: "org.lwjgl:lwjgl-natives:3.3.3", downloads: { artifact: { path: "org/lwjgl/natives/windows.jar" } }, rules: [{ action: "allow", os: { name: "windows" } }] },
	],
	logging: { client: { file: { id: "client-1.12.xml" } } },
	assetIndex: { id: "29" },
	arguments: {
		jvm: [
			{ rules: [{ action: "allow", os: { name: "osx" } }], value: "-XstartOnFirstThread" },
			{ rules: [{ action: "allow", os: { name: "windows" } }], value: "-XX:HeapDumpPath=x" },
			"-Djava.library.path=${natives_directory}",
			"-cp",
			"${classpath}",
		],
		game: [
			"--username",
			"${auth_player_name}",
			"--gameDir",
			"${game_directory}",
			"--width",
			"${resolution_width}",
			"--height",
			"${resolution_height}",
			{ rules: [{ action: "allow", features: { is_quick_play_multiplayer: true } }], value: ["--quickPlayMultiplayer", "${quickPlayMultiplayer}"] },
			{ rules: [{ action: "allow", features: { is_demo_user: true } }], value: "--demo" },
		],
	},
};

const FABRIC = {
	mainClass: "net.fabricmc.loader.impl.launch.knot.KnotClient",
	libraries: [{ name: "net.fabricmc:fabric-loader:0.19.5" }],
	arguments: { jvm: ["-DFabricMcEmu=net.minecraft.client.main.Main"], game: [] },
};

export const VANILLA_MANIFEST = VANILLA;

export const FABRIC_MANIFEST = FABRIC;

/** A fixture checkout whose client/main has a vanilla and a Fabric version JSON, as the launcher leaves them. */
export const fixtureLauncher = (files: ReadonlyMap<string, string> = new Map()): string =>
	fixtureCheckout(
		new Map([
			["client/main/versions/1.21.11/1.21.11.json", JSON.stringify(VANILLA)],
			["client/main/versions/fabric-1.21.11-0.19.5/fabric-1.21.11-0.19.5.json", JSON.stringify(FABRIC)],
			...files,
		]),
	);
