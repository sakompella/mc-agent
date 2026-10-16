import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import type { SectionMesh } from "./mesher-protocol.ts";

/** Colours pass through untouched, as in the three.js version prismarine-viewer was written for, so tints and textures look as in the game. */
THREE.ColorManagement.enabled = false;

const SKY = 0x9fc3ff;

const BOX_SCALE = 0.8;

/** The block material: atlas texture with nearest filtering, vertex colours for tint and ambient occlusion, alpha test for cut-outs. */
function blockMaterial(atlas: THREE.Texture, time: { value: number }): THREE.MeshLambertMaterial {
	const material = new THREE.MeshLambertMaterial({ map: atlas, vertexColors: true, transparent: true, alphaTest: 0.1 });

	// Animated textures are vertical runs of frames in the atlas; each vertex carries (frames, frametime, framestep). As upstream's worldrenderer.js.
	material.onBeforeCompile = (shader) => {
		shader.uniforms.time = time;
		shader.vertexShader = shader.vertexShader
			.replace("#include <common>", "attribute vec3 animation;\nuniform float time;\n#include <common>")
			.replace("#include <uv_vertex>", "#include <uv_vertex>\nvMapUv.y += mod(floor(time / animation.y), animation.x) * animation.z;");
	};

	return material;
}

/** The three.js scene: section meshes, boxes for blocks the mesher cannot draw, and the camera with orbit controls. */
export class WorldScene {
	readonly scene = new THREE.Scene();
	readonly camera = new THREE.PerspectiveCamera(70, 1, 0.1, 1000);
	readonly renderer: THREE.WebGLRenderer;
	readonly labels = new CSS2DRenderer();
	readonly controls: OrbitControls;
	private readonly time = { value: 0 };
	private readonly material: THREE.MeshLambertMaterial;
	private readonly boxGeometry = new THREE.BoxGeometry(BOX_SCALE, BOX_SCALE, BOX_SCALE);
	private readonly boxMaterial = new THREE.MeshLambertMaterial();
	private readonly sections = new Map<number, THREE.Object3D[]>();

	constructor(
		private readonly container: HTMLElement,
		atlas: THREE.Texture,
	) {
		this.renderer = new THREE.WebGLRenderer({ antialias: true });
		this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
		this.renderer.setPixelRatio(window.devicePixelRatio);
		this.scene.background = new THREE.Color(SKY);
		container.append(this.renderer.domElement, this.labels.domElement);
		this.labels.domElement.classList.add("labels");

		atlas.magFilter = THREE.NearestFilter;
		atlas.minFilter = THREE.NearestFilter;
		atlas.flipY = false;
		atlas.colorSpace = THREE.NoColorSpace;
		this.material = blockMaterial(atlas, this.time);

		const sun = new THREE.DirectionalLight(0xffffff, 1.6);
		sun.position.set(0.5, 1, 0.3);
		this.scene.add(new THREE.AmbientLight(0xffffff, 2.2), sun);

		this.controls = new OrbitControls(this.camera, this.labels.domElement);
		this.controls.enableDamping = true;
		this.camera.position.set(-10, 90, -10);
		this.resize();
		new ResizeObserver(() => this.resize()).observe(container);
	}

	setSection(key: number, mesh: SectionMesh, boxes: Float32Array): void {
		this.removeSection(key);
		const objects: THREE.Object3D[] = [];

		if (mesh.positions.length > 0) {
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
			geometry.setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3));
			geometry.setAttribute("color", new THREE.BufferAttribute(mesh.colors, 3));
			geometry.setAttribute("uv", new THREE.BufferAttribute(mesh.uvs, 2));
			geometry.setAttribute("animation", new THREE.BufferAttribute(mesh.animations, 3));
			geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
			const section = new THREE.Mesh(geometry, this.material);
			section.position.set(mesh.sx, mesh.sy, mesh.sz);
			objects.push(section);
		}

		if (boxes.length > 0) objects.push(this.boxesMesh(boxes));

		for (const o of objects) this.scene.add(o);
		this.sections.set(key, objects);
	}

	removeSection(key: number): void {
		for (const o of this.sections.get(key) ?? []) {
			this.scene.remove(o);

			if (o instanceof THREE.Mesh && o.geometry !== this.boxGeometry) o.geometry.dispose();

			if (o instanceof THREE.InstancedMesh) o.dispose();
		}

		this.sections.delete(key);
	}

	clear(): void {
		for (const key of this.sections.keys()) this.removeSection(key);
	}

	get meshedSections(): number {
		return this.sections.size;
	}

	render(now: number): void {
		this.time.value = now / 50;
		this.controls.update();
		this.renderer.render(this.scene, this.camera);
		this.labels.render(this.scene, this.camera);
	}

	private boxesMesh(boxes: Float32Array): THREE.InstancedMesh {
		const count = boxes.length / 6;
		const mesh = new THREE.InstancedMesh(this.boxGeometry, this.boxMaterial, count);
		const at = new THREE.Matrix4();
		const color = new THREE.Color();

		for (let i = 0; i < count; i++) {
			const [x = 0, y = 0, z = 0, r = 0, g = 0, b = 0] = boxes.subarray(i * 6, i * 6 + 6);
			mesh.setMatrixAt(i, at.makeTranslation(x + 0.5, y + BOX_SCALE / 2, z + 0.5));
			mesh.setColorAt(i, color.setRGB(r, g, b));
		}

		return mesh;
	}

	private resize(): void {
		const { clientWidth: w, clientHeight: h } = this.container;
		this.renderer.setSize(w, h);
		this.labels.setSize(w, h);
		this.camera.aspect = w / Math.max(h, 1);
		this.camera.updateProjectionMatrix();
	}
}
