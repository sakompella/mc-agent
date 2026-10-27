/** Schedules work for the next animation frame and cancels it; `requestAnimationFrame` in the page. */
export interface Frames {
	readonly request: (run: () => void) => number;
	readonly cancel: (frame: number) => void;
}

/** A drag's places, sent at most once a frame: `move` keeps the latest for the next frame, `release` sends its own place at once and drops any still waiting, so the last place sent is where the drag ended. */
export const dragPlaces = <A>(frames: Frames, send: (place: A) => void) => {
	let waiting: { readonly frame: number; place: A } | undefined;

	const drop = (): void => {
		if (waiting !== undefined) frames.cancel(waiting.frame);
		waiting = undefined;
	};

	return {
		move: (place: A): void => {
			if (waiting !== undefined) {
				waiting.place = place;

				return;
			}

			const frame = frames.request(() => {
				const sent = waiting;

				waiting = undefined;

				if (sent !== undefined) send(sent.place);
			});

			waiting = { frame, place };
		},
		release: (place: A): void => {
			drop();
			send(place);
		},
		stop: drop,
	};
};
