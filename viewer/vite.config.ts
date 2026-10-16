import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [svelte()],
	worker: { format: "es" },
	// three.js alone is about 600 kB.
	build: { chunkSizeWarningLimit: 1000 },
});
