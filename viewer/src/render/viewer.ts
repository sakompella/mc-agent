import * as THREE from "three";
import { unpackIndices } from "../feed/packing.ts";
import { FeedDecoder, type FeedMessage } from "../feed/wire.ts";
import { columnKey, sectionKey } from "../world/block-world.ts";
import { EntityLayer, LamoMarker } from "./actors.ts";
import { MeshPool, type SectionPos } from "./mesh-pool.ts";
import type { Meshed, ToMesher } from "./mesher-protocol.ts";
import { WorldScene } from "./world-scene.ts";

const WORKERS = 4;

const RECONNECT_MS = 2000;

const FIRST_CAMERA_OFFSET = new THREE.Vector3(-8, 6, -8);

const SELF_AND_NEIGHBOURS: [number, number, number][] = [
	[0, 0, 0],
	[1, 0, 0],
	[-1, 0, 0],
	[0, 1, 0],
	[0, -1, 0],
	[0, 0, 1],
	[0, 0, -1],
];

export interface Pose {
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
}

export interface Status {
	connection: "connecting" | "open" | "closed";
	following: boolean;
	/** Why the last connection closed, as the server said. */
	closeReason: string;
	dimension: string;
	snapshotDone: boolean;
	sectionsLoaded: number;
	sectionsMeshed: number;
	meshPending: number;
	entities: number;
	pose: Pose | null;
	/** Palette entries drawn as boxes in the map colour because the mesher cannot draw them. */
	fallbackEntries: number;
}

/** Connects to the viewer server's feed relay and keeps the scene in step with it. */
export class Viewer {
	private readonly world: WorldScene;
	private readonly pool: MeshPool;
	private readonly entities = new EntityLayer();
	private readonly lamo = new LamoMarker();
	private readonly loaded = new Map<number, SectionPos>();
	private readonly loadedColumns = new Set<number>();
	private readonly meshed = new Set<number>();
	private readonly fallbackIds = new Set<number>();
	private readonly entityTypes = new Map<number, string>();
	private following = true;
	private decoder = new FeedDecoder();
	private state: Status = {
		connection: "connecting",
		following: true,
		closeReason: "",
		dimension: "",
		snapshotDone: false,
		sectionsLoaded: 0,
		sectionsMeshed: 0,
		meshPending: 0,
		entities: 0,
		pose: null,
		fallbackEntries: 0,
	};

	constructor(container: HTMLElement, atlas: THREE.Texture, blockStates: ArrayBuffer) {
		this.world = new WorldScene(container, atlas);
		this.pool = new MeshPool(WORKERS, blockStates, (result) => this.meshDone(result));
		this.world.scene.add(this.entities.group, this.lamo.group);
		this.connect();

		const frame = (now: number): void => {
			this.entities.tick(now);
			this.world.render(now);
			requestAnimationFrame(frame);
		};

		requestAnimationFrame(frame);
	}

	get status(): Status {
		return {
			...this.state,
			following: this.following,
			sectionsLoaded: this.loaded.size,
			sectionsMeshed: this.meshed.size,
			meshPending: this.pool.pending,
			entities: this.entities.count,
			fallbackEntries: this.fallbackIds.size,
		};
	}

	follow(on: boolean): void {
		this.following = on;
	}

	/** Puts the camera at `eye` looking at `target`, and stops following lamo. */
	lookAt(eye: THREE.Vector3Like, target: THREE.Vector3Like): void {
		this.following = false;
		this.world.camera.position.copy(eye);
		this.world.controls.target.copy(target);
	}

	private connect(): void {
		const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/feed`);
		ws.binaryType = "arraybuffer";
		this.state.connection = "connecting";
		this.decoder = new FeedDecoder();
		ws.onopen = () => {
			this.state.connection = "open";
			this.state.closeReason = "";
		};

		ws.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
			for (const m of this.decoder.push(new Uint8Array(data))) this.handle(m);
		};

		ws.onclose = ({ reason }) => {
			this.state.connection = "closed";
			this.state.closeReason = reason;
			setTimeout(() => this.connect(), RECONNECT_MS);
		};
	}

	private handle(m: FeedMessage): void {
		switch (m.kind) {
			case "hello":
				this.reset();
				this.state.dimension = m.dimension;
				this.pool.broadcast({ kind: "reset", minY: m.minY, height: m.height });
				break;
			case "palette":
				this.pool.broadcast(m satisfies ToMesher);
				break;
			case "section": {
				const indices = unpackIndices(m.bits, m.longs);
				this.pool.broadcast({ kind: "section", section: { cx: m.cx, sy: m.sy, cz: m.cz, biome: m.biome, palette: Int32Array.from(m.palette), indices } });
				this.loaded.set(sectionKey(m.cx, m.sy, m.cz), { cx: m.cx, sy: m.sy, cz: m.cz });
				this.changed(m);
				this.columnArrived(m.cx, m.cz);
				break;
			}

			case "clear":
				this.pool.broadcast(m);
				this.dropSection(sectionKey(m.cx, m.sy, m.cz));
				this.changed(m);
				break;
			case "unload":
				this.pool.broadcast(m);

				for (const [key, pos] of this.loaded) if (pos.cx === m.cx && pos.cz === m.cz) this.dropSection(key);
				this.loadedColumns.delete(columnKey(m.cx, m.cz));
				break;
			case "entity-types":
				for (const t of m.types) this.entityTypes.set(t.index, t.name);
				break;
			case "entities":
				this.entities.update(m.entities, (type) => this.entityTypes.get(type) ?? `entity ${type}`, performance.now());
				break;
			case "pose":
				this.moveLamo(m);
				break;
			case "snapshot-done":
				this.state.snapshotDone = true;
				break;
		}
	}

	/** A section changed: it and its six neighbours (whose faces against it may change) are meshed again. */
	private changed(pos: SectionPos): void {
		for (const [dx, dy, dz] of SELF_AND_NEIGHBOURS) {
			const at = { cx: pos.cx + dx, sy: pos.sy + dy, cz: pos.cz + dz };
			const key = sectionKey(at.cx, at.sy, at.cz);

			if (this.loaded.has(key)) this.pool.markDirty(key, at);
		}
	}

	/** The mesher culls faces against a column that is not loaded, so when one loads, every section beside it is meshed again, whatever its y. */
	private columnArrived(cx: number, cz: number): void {
		if (this.loadedColumns.has(columnKey(cx, cz))) return;

		this.loadedColumns.add(columnKey(cx, cz));

		for (const [key, pos] of this.loaded) if (Math.abs(pos.cx - cx) + Math.abs(pos.cz - cz) === 1) this.pool.markDirty(key, pos);
	}

	private dropSection(key: number): void {
		this.loaded.delete(key);
		this.meshed.delete(key);
		this.pool.forget(key);
		this.world.removeSection(key);
	}

	private meshDone(result: Meshed): void {
		if (!this.loaded.has(result.key)) return;

		this.world.setSection(result.key, result.mesh, result.boxes);
		this.meshed.add(result.key);

		for (const id of result.boxIds) this.fallbackIds.add(id);
	}

	/** While following, the camera keeps its offset from the orbit target, and the target is lamo's eye. */
	private moveLamo(pose: Pose): void {
		const first = this.state.pose === null;
		this.state.pose = { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch };
		this.lamo.update(pose.x, pose.y, pose.z, pose.yaw, pose.pitch);
		this.pool.setFocus(pose.x, pose.y, pose.z);

		if (!this.following) return;

		const { camera, controls } = this.world;
		const offset = first ? FIRST_CAMERA_OFFSET.clone() : camera.position.clone().sub(controls.target);
		controls.target.copy(this.lamo.eye);
		camera.position.copy(this.lamo.eye).add(offset);
	}

	private reset(): void {
		for (const key of this.loaded.keys()) this.dropSection(key);
		this.loadedColumns.clear();
		this.pool.forgetAll();
		this.world.clear();
		this.entities.clear();
		this.lamo.hide();
		this.fallbackIds.clear();
		this.entityTypes.clear();
		this.state = { ...this.state, dimension: "", snapshotDone: false, pose: null };
	}
}
