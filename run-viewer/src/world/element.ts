import { Schema } from "effect";
import { Scene } from "../wire.ts";
import type { WorldView } from "./view.ts";

/**
 * `<run-world>`: the 3D view of a run's world, for the run page's frame. Its `run` property names the run, whose scene it fetches (`/api/runs/<run>/scene`), and `at` is the
 * playhead, which moves the players. three.js loads with the first one shown, so a page that never shows the view never fetches it.
 */
class RunWorld extends HTMLElement {
	#run = "";
	#at = 0;
	#view: WorldView | undefined;
	#loading = "";

	get run(): string {
		return this.#run;
	}

	set run(run: string) {
		const changed = run !== this.#run;
		this.#run = run;

		if (changed && this.isConnected) void this.#load();
	}

	get at(): number {
		return this.#at;
	}

	set at(at: number) {
		this.#at = at;
		this.#view?.setTime(at);
	}

	connectedCallback(): void {
		void this.#load();
	}

	disconnectedCallback(): void {
		this.#view?.dispose();
		this.#view = undefined;
		this.#loading = "";
	}

	#say(text: string, error = false): void {
		this.replaceChildren(Object.assign(document.createElement("span"), { className: error ? "nopic err" : "nopic", textContent: text }));
	}

	async #load(): Promise<void> {
		const run = this.#run;

		if (run === "" || this.#loading === run) return;
		this.#loading = run;
		this.#view?.dispose();
		this.#view = undefined;
		this.#say("Loading the world round the players.");
		const [answer, { worldView }] = await Promise.all([fetch(`/api/runs/${encodeURIComponent(run)}/scene`), import("./view.ts")]);

		if (this.#loading !== run) return;

		if (!answer.ok) return this.#say(`No 3D world for this run: ${await answer.text()}`, true);
		const scene = Schema.decodeUnknownSync(Scene)(await answer.json());
		this.replaceChildren();
		const view = await worldView(this, scene, this.#at);

		if (this.#loading === run) this.#view = view;
		else view.dispose();
	}
}

if (customElements.get("run-world") === undefined) customElements.define("run-world", RunWorld);
