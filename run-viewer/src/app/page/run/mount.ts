import { Effect, Queue, Stream } from "effect";
import { Mount } from "foldkit";
import { dragPlaces, type Frames } from "../../../view/coalesce.ts";
import { Message } from "./main.ts";

const animationFrames: Frames = { request: (run) => requestAnimationFrame(run), cancel: (frame) => cancelAnimationFrame(frame) };

/** A press on `element`, mouse or finger, each move until it lifts and the place it lifts, as a place across it from 0 to 1; moves come at most once an animation frame, and the place it lifts always comes last. */
const pressAndDrag = <M>(element: HTMLElement, toMessage: (fraction: number) => M) =>
	Stream.callback<M>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const places = dragPlaces(animationFrames, (fraction: number) => Queue.offerUnsafe(queue, toMessage(fraction)));

				const fractionOf = (event: PointerEvent): number => {
					const box = element.getBoundingClientRect();

					return box.width > 0 ? (event.clientX - box.left) / box.width : 0;
				};

				const press = (event: PointerEvent): void => {
					element.setPointerCapture(event.pointerId);
					places.move(fractionOf(event));
				};

				const move = (event: PointerEvent): void => {
					if (element.hasPointerCapture(event.pointerId)) places.move(fractionOf(event));
				};

				const lift = (event: PointerEvent): void => {
					if (element.hasPointerCapture(event.pointerId)) places.release(fractionOf(event));
				};

				element.addEventListener("pointerdown", press);
				element.addEventListener("pointermove", move);
				element.addEventListener("pointerup", lift);

				return { press, move, lift, places };
			}),
			({ press, move, lift, places }) =>
				Effect.sync(() => {
					places.stop();
					element.removeEventListener("pointerdown", press);
					element.removeEventListener("pointermove", move);
					element.removeEventListener("pointerup", lift);
				}),
		).pipe(Effect.andThen(Effect.never)),
	);

/** A wheel over `element`, either way it turns, as a scroll of the window by that share of the element's width; turns come at most once an animation frame. */
const wheelScroll = (element: HTMLElement) =>
	Stream.callback<typeof Message.ScrolledWindow.Type>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				let frame = 0;
				let by = 0;

				const send = (): void => {
					frame = 0;
					Queue.offerUnsafe(queue, Message.ScrolledWindow({ by }));
					by = 0;
				};

				const wheel = (event: WheelEvent): void => {
					const width = element.getBoundingClientRect().width;
					const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;

					event.preventDefault();

					if (width <= 0) return;
					by += (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? delta : delta * 40) / width;

					if (frame === 0) frame = requestAnimationFrame(send);
				};

				element.addEventListener("wheel", wheel, { passive: false });

				return { wheel, frame: () => frame };
			}),
			({ wheel, frame }) =>
				Effect.sync(() => {
					cancelAnimationFrame(frame());
					element.removeEventListener("wheel", wheel);
				}),
		).pipe(Effect.andThen(Effect.never)),
	);

/** The timeline's window as a scrubber, a press or drag on it moving the playhead there, and the wheel over it scrolling it. */
export const ScrubTimeline = Mount.defineStream("ScrubTimeline", {
	messages: [Message.ScrubbedTo, Message.ScrolledWindow],
	execute: ({ element }) =>
		!(element instanceof HTMLElement)
			? Stream.empty
			: Stream.merge(
					pressAndDrag(element, (fraction) => Message.ScrubbedTo({ fraction })),
					wheelScroll(element),
				),
});

/** The overview strip of the whole run: a press or drag on it moves the playhead there and the window to it. */
export const ScrubOverview = Mount.defineStream("ScrubOverview", {
	messages: [Message.ScrubbedOverview],
	execute: ({ element }) => (!(element instanceof HTMLElement) ? Stream.empty : pressAndDrag(element, (fraction) => Message.ScrubbedOverview({ fraction }))),
});

/** Scrolls the step or paragraph the playhead is in into view; it sits on a marker only that row has, so it runs each time the playhead moves to another row. */
export const KeepInView = Mount.define("KeepInView", {
	messages: [Message.CompletedKeepInView],
	execute: ({ element }) =>
		Effect.sync(() => {
			const row = element.parentElement;
			const pane = row?.closest(".pane");

			if (row && pane) {
				const above = row.getBoundingClientRect().top - pane.getBoundingClientRect().top;
				const below = row.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom;
				pane.scrollTop += above < 0 ? above : Math.max(0, Math.min(below, above));
			}

			return Message.CompletedKeepInView();
		}),
});
