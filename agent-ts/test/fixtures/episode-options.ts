import { mock } from "bun:test";
import * as episode from "../../src/live/episode.ts";

mock.module("../../src/live/episode.ts", () => ({
	...episode,
	runEpisode: async (options: episode.EpisodeOptions) => {
		console.log(JSON.stringify({ heightGrid: options.heightGrid, gridNames: options.gridNames, gridFrom: options.gridFrom }));

		return "time";
	},
}));
