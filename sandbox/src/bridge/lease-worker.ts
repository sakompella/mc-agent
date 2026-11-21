import { systemClock } from "./clock.ts";
import { controlRequest } from "./control-wire.ts";
import { LeaseKeeper } from "./lease.ts";
import type { FromWorker, ToWorker } from "./lease-thread.ts";

declare const self: Worker;

let keeper: LeaseKeeper | null = null;

const post = (message: FromWorker): void => self.postMessage(message);

self.onmessage = async (event: MessageEvent<ToWorker>) => {
	const message = event.data;

	switch (message.kind) {
		case "start": {
			const shift = performance.timeOrigin - message.timeOrigin;
			const clock = { now: () => Math.round(shift + performance.now()), sleep: systemClock.sleep };

			keeper = new LeaseKeeper(
				controlRequest(message.connection),
				clock,
				{
					lost: (loss) => post({ kind: "lost", loss }),
					renewal: (renewal) => post({ kind: "renewal", event: renewal }),
					sampled: (offset) => post({ kind: "sampled", offset }),
				},
				message.leaseMs,
			);

			return;
		}

		case "acquire": {
			if (keeper === null) throw new Error("lease worker asked to acquire before it started");
			const acquired = await keeper.acquire();
			post({ kind: "acquired", id: message.id, result: acquired.isOk() ? { ok: true, acquisition: acquired.value } : { ok: false, message: acquired.error.message } });

			return;
		}

		case "stop":
			await keeper?.stop();
			post({ kind: "stopped", id: message.id });
	}
};
