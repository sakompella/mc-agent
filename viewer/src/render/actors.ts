import * as THREE from "three";
import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import type { EntityRecord } from "../feed/wire.ts";

const ENTITY_SIZE = { width: 0.6, height: 1.2 };

const EYE_HEIGHT = 1.62;

const FACING_LENGTH = 5;

/** Entity updates come 10 times a second; boxes glide between them over this long. */
const GLIDE_MS = 100;

function label(text: string, className: string): CSS2DObject {
	const element = document.createElement("div");
	element.className = className;
	element.textContent = text;

	return new CSS2DObject(element);
}

const hue = (name: string): number => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7) / 360;

/** Minecraft's look direction: yaw 0 faces +Z, yaw 90 faces -X, pitch 90 faces down. */
export function lookDirection(yaw: number, pitch: number): THREE.Vector3 {
	const [y, p] = [THREE.MathUtils.degToRad(yaw), THREE.MathUtils.degToRad(pitch)];

	return new THREE.Vector3(-Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p));
}

interface Shown {
	group: THREE.Group;
	from: THREE.Vector3;
	to: THREE.Vector3;
	since: number;
}

/** Entities as labelled boxes, coloured by type. The set is replaced by each update; boxes glide to their new place. */
export class EntityLayer {
	readonly group = new THREE.Group();
	private readonly shown = new Map<number, Shown>();
	private readonly geometry = new THREE.BoxGeometry(ENTITY_SIZE.width, ENTITY_SIZE.height, ENTITY_SIZE.width).translate(0, ENTITY_SIZE.height / 2, 0);
	private readonly materials = new Map<string, THREE.MeshLambertMaterial>();

	get count(): number {
		return this.shown.size;
	}

	update(entities: readonly EntityRecord[], typeName: (type: number) => string, now: number): void {
		const seen = new Set<number>();

		for (const e of entities) {
			seen.add(e.id);
			const to = new THREE.Vector3(e.x, e.y, e.z);
			const known = this.shown.get(e.id);

			if (known !== undefined) {
				known.from.copy(known.group.position);
				known.to.copy(to);
				known.since = now;
				known.group.rotation.y = THREE.MathUtils.degToRad(-e.yaw);
				continue;
			}

			const name = typeName(e.type).replace(/^minecraft:/, "");
			const group = new THREE.Group();
			const tag = label(name, "label");
			tag.position.y = ENTITY_SIZE.height + 0.3;
			group.add(new THREE.Mesh(this.geometry, this.material(name)), tag);
			group.position.copy(to);
			group.rotation.y = THREE.MathUtils.degToRad(-e.yaw);
			this.group.add(group);
			this.shown.set(e.id, { group, from: to.clone(), to, since: now });
		}

		for (const [id, s] of this.shown) {
			if (seen.has(id)) continue;
			this.remove(s);
			this.shown.delete(id);
		}
	}

	tick(now: number): void {
		for (const s of this.shown.values()) s.group.position.lerpVectors(s.from, s.to, Math.min(1, (now - s.since) / GLIDE_MS));
	}

	clear(): void {
		for (const s of this.shown.values()) this.remove(s);
		this.shown.clear();
	}

	private remove(s: Shown): void {
		this.group.remove(s.group);

		for (const child of s.group.children) if (child instanceof CSS2DObject) child.element.remove();
	}

	private material(name: string): THREE.MeshLambertMaterial {
		const known = this.materials.get(name);

		if (known !== undefined) return known;

		const made = new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(hue(name), 0.6, 0.5), transparent: true, opacity: 0.85 });
		this.materials.set(name, made);

		return made;
	}
}

/** An arrow along +Y from the origin: a thin shaft and a cone head. Lines are one pixel wide in WebGL, too thin to see. */
function arrow(length: number, color: number): THREE.Group {
	const material = new THREE.MeshBasicMaterial({ color });
	const head = 0.5;
	const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, length - head).translate(0, (length - head) / 2, 0), material);
	const tip = new THREE.Mesh(new THREE.ConeGeometry(0.18, head).translate(0, length - head / 2, 0), material);

	return new THREE.Group().add(shaft, tip);
}

/** lamo: a bright box at the feet position, a label, and an arrow from the eye along the look direction. */
export class LamoMarker {
	readonly group = new THREE.Group();
	readonly eye = new THREE.Vector3();
	private readonly facing = arrow(FACING_LENGTH, 0xff2020);
	private readonly up = new THREE.Vector3(0, 1, 0);

	constructor() {
		const body = new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.8, 0.6).translate(0, 0.9, 0), new THREE.MeshBasicMaterial({ color: 0xffd400 }));
		const edges = new THREE.LineSegments(new THREE.EdgesGeometry(body.geometry), new THREE.LineBasicMaterial({ color: 0x000000 }));
		const tag = label("lamo", "label lamo");
		tag.position.y = 2.2;
		this.group.add(body, edges, tag, this.facing);
		this.group.visible = false;
	}

	update(x: number, y: number, z: number, yaw: number, pitch: number): void {
		this.group.visible = true;
		this.group.position.set(x, y, z);
		this.eye.set(x, y + EYE_HEIGHT, z);
		this.facing.position.set(0, EYE_HEIGHT, 0);
		this.facing.quaternion.setFromUnitVectors(this.up, lookDirection(yaw, pitch));
	}

	hide(): void {
		this.group.visible = false;
	}
}
