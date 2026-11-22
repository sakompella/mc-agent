import {
	BoxGeometry,
	BufferAttribute,
	BufferGeometry,
	CanvasTexture,
	Color,
	EdgesGeometry,
	Group,
	LineBasicMaterial,
	LineSegments,
	Mesh,
	MeshBasicMaterial,
	NearestFilter,
	PerspectiveCamera,
	Scene as ThreeScene,
	SphereGeometry,
	SRGBColorSpace,
	Vector2,
	Vector3,
	WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { CSS2DObject, CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { atlasColumns, decodeBlocks, type Mesh as Arrays, meshesOf, pathSegments, sampleAt } from "../view/world.ts";
import type { Scene, ScenePlayer } from "../wire.ts";

/** The 3D view of a run's world in a container: the terrain, each player as a labelled marker with its path, blocks broken and placed, deaths, and an orbit or follow camera. */

/** The players' colours, in roster order. */
export const PLAYER_COLOURS = ["#f2b865", "#7d9fd4", "#8fcf8a", "#e07ab8", "#c792ea", "#5fd0d0", "#e0564f", "#d4d47d"] as const;

const TILE = 16;

const loadImage = (png: string): Promise<HTMLImageElement | undefined> =>
	new Promise((resolve) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => resolve(undefined);
		image.src = `data:image/png;base64,${png}`;
	});

/** The textures in one canvas, a 16-pixel tile each: an animated texture (a strip of frames) shows its first frame. */
const atlasOf = async (scene: Scene): Promise<CanvasTexture> => {
	const columns = atlasColumns(scene.textures.length);
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = columns * TILE;
	const context = canvas.getContext("2d");
	const images = await Promise.all(scene.textures.map((texture) => (texture.png === "" ? Promise.resolve(undefined) : loadImage(texture.png))));

	for (const [index, image] of images.entries())
		if (image !== undefined) context?.drawImage(image, 0, 0, image.width, image.width, (index % columns) * TILE, Math.floor(index / columns) * TILE, TILE, TILE);
	const texture = new CanvasTexture(canvas);
	texture.magFilter = NearestFilter;
	texture.minFilter = NearestFilter;
	texture.generateMipmaps = false;
	texture.colorSpace = SRGBColorSpace;

	return texture;
};

/** The meshes' colours are the game's, in sRGB; three.js mixes them in linear light. */
const linear = (colors: Float32Array): Float32Array => colors.map((value) => value ** 2.2);

const geometryOf = (arrays: Arrays): BufferGeometry => {
	const geometry = new BufferGeometry();
	geometry.setAttribute("position", new BufferAttribute(arrays.positions, 3));
	geometry.setAttribute("uv", new BufferAttribute(arrays.uvs, 2));
	geometry.setAttribute("color", new BufferAttribute(linear(arrays.colors), 3));
	geometry.setIndex(new BufferAttribute(arrays.indices, 1));

	return geometry;
};

interface Marker {
	readonly player: ScenePlayer;
	readonly body: Group;
	readonly trail: LineSegments2;
	readonly upTo: ReadonlyArray<number>;
	readonly deaths: ReadonlyArray<readonly [at: number, mark: LineSegments]>;
}

export interface WorldView {
	readonly setTime: (at: number) => void;
	readonly dispose: () => void;
}

/** Builds the view of `scene` in `container`, at time `at` (ms since the epoch, the run's clock). */
export const worldView = async (container: HTMLElement, scene: Scene, at: number): Promise<WorldView> => {
	const [ox, oz] = scene.origin;
	const local = (x: number, y: number, z: number) => new Vector3(x - ox, y, z - oz);
	const three = new ThreeScene();
	three.background = new Color("#9fc3e8");
	const atlas = await atlasOf(scene);
	const [opaque, translucent] = meshesOf(scene, decodeBlocks(scene.blocks));
	three.add(new Mesh(geometryOf(opaque), new MeshBasicMaterial({ map: atlas, vertexColors: true, alphaTest: 0.5 })));
	three.add(new Mesh(geometryOf(translucent), new MeshBasicMaterial({ map: atlas, vertexColors: true, transparent: true, opacity: 0.7, depthWrite: false })));

	const changes = scene.changes.map((change) => {
		const placed = change.placed === null ? undefined : scene.models[change.placed];
		const [mesh] = placed === undefined ? [undefined] : meshesOf({ models: [placed], textures: scene.textures }, Int16Array.from([0, 0, 0, 0, 63]));

		const object =
			mesh === undefined
				? new LineSegments(new EdgesGeometry(new BoxGeometry(1.02, 1.02, 1.02)), new LineBasicMaterial({ color: "#e0564f" }))
				: new Mesh(geometryOf(mesh), new MeshBasicMaterial({ map: atlas, vertexColors: true, alphaTest: 0.5 }));

		object.position.copy(local(change.x, change.y, change.z));

		if (mesh === undefined) object.position.addScalar(0.5);
		three.add(object);

		return [change.at, object] as const;
	});

	const lines: Array<LineMaterial> = [];

	const markers: ReadonlyArray<Marker> = scene.players.map((player, index) => {
		const colour = PLAYER_COLOURS[index % PLAYER_COLOURS.length] ?? "#ffffff";
		const body = new Group();
		const material = new MeshBasicMaterial({ color: colour, depthTest: false, transparent: true });
		const box = new Mesh(new BoxGeometry(0.6, 1.8, 0.6), material);
		const pin = new Mesh(new SphereGeometry(0.4), material);
		box.position.y = 0.9;
		pin.position.y = 2.6;
		const outline = new LineSegments(new EdgesGeometry(box.geometry), new LineBasicMaterial({ color: "#0b0b0d", depthTest: false, transparent: true }));
		outline.position.y = 0.9;
		box.renderOrder = pin.renderOrder = 2;
		outline.renderOrder = 3;
		body.add(box, pin, outline);
		const label = document.createElement("span");
		label.className = "worldlabel";
		label.textContent = player.name;
		label.style.borderColor = colour;
		const tag = new CSS2DObject(label);
		tag.position.y = 3.3;
		body.add(tag);
		three.add(body);
		const [segments, upTo] = pathSegments(player.track);

		const point = (index: number) => {
			const sample = player.track.samples[index];

			return local(sample?.x ?? 0, (sample?.y ?? 0) + 0.15, sample?.z ?? 0).toArray();
		};

		const points = segments.flatMap(([from, to]) => [...point(from), ...point(to)]);

		const pathOf = (line: LineMaterial): LineSegments2 => {
			const path = new LineSegmentsGeometry();
			path.setPositions(points);
			lines.push(line);
			const drawn = new LineSegments2(path, line);
			drawn.renderOrder = 1;
			three.add(drawn);

			return drawn;
		};

		pathOf(new LineMaterial({ color: colour, linewidth: 1.5, transparent: true, opacity: 0.35 }));
		const trail = pathOf(new LineMaterial({ color: colour, linewidth: 2, depthTest: false, transparent: true }));

		const deaths = player.track.deaths.map((died) => {
			const sample = player.track.samples[Math.max(0, sampleAt(player.track, died))];
			const mark = new LineSegments(new EdgesGeometry(new BoxGeometry(0.8, 0.8, 0.8)), new LineBasicMaterial({ color: "#e0564f" }));
			mark.position.copy(local(sample?.x ?? 0, (sample?.y ?? 0) + 0.4, sample?.z ?? 0));
			mark.rotation.y = Math.PI / 4;
			three.add(mark);

			return [died, mark] as const;
		});

		return { player, body, trail, upTo, deaths };
	});

	const renderer = new WebGLRenderer({ antialias: true });
	renderer.setPixelRatio(window.devicePixelRatio);
	const labels = new CSS2DRenderer();
	labels.domElement.className = "worldlabels";
	container.append(renderer.domElement, labels.domElement);
	const camera = new PerspectiveCamera(60, 1, 0.1, 2000);
	const controls = new OrbitControls(camera, labels.domElement);
	const legend = document.createElement("div");
	legend.className = "worldlegend";
	container.append(legend);
	const own = scene.players.findIndex((player) => player.run === scene.run);
	let following: number | null = own < 0 ? null : own;
	let now = at;

	const render = () => {
		renderer.render(three, camera);
		labels.render(three, camera);
	};

	const placeAt = (time: number) => {
		now = time;

		for (const [when, object] of changes) object.visible = when <= time;

		for (const marker of markers) {
			const index = sampleAt(marker.player.track, time);
			const sample = marker.player.track.samples[Math.max(0, index)];
			marker.body.position.copy(local(sample?.x ?? 0, sample?.y ?? 0, sample?.z ?? 0));
			marker.body.visible = sample !== undefined;
			marker.trail.geometry.instanceCount = marker.upTo[index] ?? 0;

			for (const [died, mark] of marker.deaths) mark.visible = died <= time;
		}

		const followed = following === null ? undefined : markers[following];

		if (followed !== undefined) {
			const moved = followed.body.position
				.clone()
				.add(new Vector3(0, 1, 0))
				.sub(controls.target);

			controls.target.add(moved);
			camera.position.add(moved);
			controls.update();
		}

		render();
	};

	const showLegend = () => {
		legend.replaceChildren(
			Object.assign(document.createElement("span"), { className: "tag", textContent: "EVAL ONLY", title: "Telemetry and the world from the server: the agent never saw it" }),
			Object.assign(document.createElement("button"), {
				className: following === null ? "on" : "",
				textContent: "all players",
				title: "Look down on every player; drag to turn, wheel to zoom, right-drag to pan",
				onclick: () => follow(null),
			}),
			...markers.map((marker, index) => {
				const button = Object.assign(document.createElement("button"), {
					className: following === index ? "on" : "",
					textContent: marker.player.name,
					title: `Follow ${marker.player.name}`,
					onclick: () => follow(index),
				});

				button.style.borderLeft = `4px solid ${PLAYER_COLOURS[index % PLAYER_COLOURS.length] ?? "#fff"}`;

				return button;
			}),
			Object.assign(document.createElement("span"), {
				className: "worldsource",
				textContent: `the world at the start · ${scene.chunks} chunks${scene.missing > 0 ? `, ${scene.missing} not generated` : ""} · red: broken, ✕ deaths`,
				title: scene.source.join("\n"),
			}),
		);
	};

	/** Looks down on every player at once, from the south-east, far enough back to hold them all. */
	const overlook = () => {
		const shown = markers.flatMap((marker) => (marker.body.visible ? [marker.body.position] : []));
		const centre = shown.reduce((sum, at) => sum.add(at), new Vector3()).divideScalar(Math.max(1, shown.length));
		const spread = Math.max(16, ...shown.map((at) => at.distanceTo(centre)));
		controls.target.copy(centre);
		camera.position.copy(centre).add(new Vector3(0.6, 1.1, 0.6).multiplyScalar(spread * 1.3));
		controls.update();
	};

	const follow = (index: number | null) => {
		following = index;

		if (index === null) overlook();
		showLegend();
		placeAt(now);
	};

	const resize = () => {
		const { clientWidth: width, clientHeight: height } = container;
		renderer.setSize(width, height);
		labels.setSize(width, height);
		camera.aspect = width / Math.max(1, height);

		for (const line of lines) line.resolution = new Vector2(width, height);
		camera.updateProjectionMatrix();
		render();
	};

	const start = markers.map((marker) => marker.player.track.samples[Math.max(0, sampleAt(marker.player.track, at))]).find((sample) => sample !== undefined);
	controls.target.copy(start === undefined ? new Vector3(0, 70, 0) : local(start.x, start.y + 1, start.z));
	camera.position.copy(controls.target).add(new Vector3(22, 34, 22));
	controls.update();
	controls.addEventListener("change", render);
	const observer = new ResizeObserver(resize);
	observer.observe(container);
	showLegend();
	resize();
	placeAt(at);

	return {
		setTime: placeAt,
		dispose: () => {
			observer.disconnect();
			controls.dispose();
			renderer.dispose();
			atlas.dispose();
			three.traverse((object) => {
				if (object instanceof Mesh || object instanceof LineSegments) object.geometry.dispose();
			});
			container.replaceChildren();
		},
	};
};
