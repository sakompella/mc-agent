<script lang="ts">
	import { onMount } from "svelte";
	import * as THREE from "three";
	import { type Status, Viewer } from "./render/viewer.ts";

	let container: HTMLDivElement;

	let viewer: Viewer | null = null;

	let status: Status | null = $state(null);

	let failure = $state("");

	const fixed = (n: number): string => n.toFixed(1);

	onMount(() => {
		let timer: ReturnType<typeof setInterval> | undefined;

		Promise.all([new THREE.TextureLoader().loadAsync("/mc/atlas.png"), fetch("/mc/blockStates.json").then((r) => r.arrayBuffer())])
			.then(([atlas, blockStates]) => {
				const v = new Viewer(container, atlas, blockStates);
				viewer = v;
				window.lamoViewer = v;
				timer = setInterval(() => (status = v.status), 250);
			})
			.catch((error: Error) => (failure = `Could not load the block assets (run bun run assets): ${error.message}`));

		return () => clearInterval(timer);
	});
</script>

<div class="world" bind:this={container}></div>

<aside class="status">
	{#if failure !== ""}
		<p class="failure">{failure}</p>
	{:else if status === null}
		<p>Loading block assets…</p>
	{:else}
		<dl>
			<dt>Feed</dt>
			<dd>{status.connection}{status.connection === "closed" && status.closeReason !== "" ? ` (${status.closeReason})` : ""}</dd>
			<dt>Dimension</dt>
			<dd>{status.dimension || "–"}</dd>
			<dt>Sections</dt>
			<dd>{status.sectionsMeshed} meshed of {status.sectionsLoaded}{status.snapshotDone ? "" : ", snapshot loading"}</dd>
			<dt>Mesh queue</dt>
			<dd>{status.meshPending}</dd>
			<dt>Entities</dt>
			<dd>{status.entities}</dd>
			<dt>Box blocks</dt>
			<dd>{status.fallbackEntries} palette entries</dd>
			<dt>lamo</dt>
			<dd>
				{#if status.pose === null}
					–
				{:else}
					{fixed(status.pose.x)} {fixed(status.pose.y)} {fixed(status.pose.z)}, yaw {fixed(status.pose.yaw)} pitch {fixed(status.pose.pitch)}
				{/if}
			</dd>
		</dl>
		<label><input type="checkbox" checked={status.following} onchange={(e) => viewer?.follow(e.currentTarget.checked)} /> Follow lamo</label>
	{/if}
</aside>

<style>
	:global(html, body) {
		margin: 0;
		height: 100%;
		overflow: hidden;
		font: 13px/1.4 system-ui, sans-serif;
	}

	.world {
		position: fixed;
		inset: 0;
	}

	.world :global(.labels) {
		position: absolute;
		inset: 0;
	}

	.world :global(.label) {
		padding: 1px 5px;
		border-radius: 3px;
		background: rgb(0 0 0 / 0.65);
		color: white;
		font-size: 12px;
		white-space: nowrap;
		pointer-events: none;
	}

	.world :global(.label.lamo) {
		background: #ffd400;
		color: black;
		font-weight: 600;
	}

	.status {
		position: fixed;
		top: 8px;
		left: 8px;
		padding: 8px 10px;
		border-radius: 6px;
		background: rgb(255 255 255 / 0.85);
		min-width: 220px;
	}

	dl {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 2px 10px;
		margin: 0 0 6px;
	}

	dt {
		font-weight: 600;
	}

	dd {
		margin: 0;
		font-variant-numeric: tabular-nums;
	}

	.failure {
		color: #b00020;
		max-width: 320px;
	}
</style>
