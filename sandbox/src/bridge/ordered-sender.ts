import { Result } from "better-result";
import { type AdmissionReceipt, PortError, type PortResult } from "./port.ts";

/** The sends of one submission: the first, and one more when it failed in transit. */
const SENDS = 2;

/**
 * A control session's one ordered sender. A submission goes out after every earlier one has ended, and a send that failed in transit goes
 * out once more, unchanged, before any later submission, so a retry never reaches the bridge behind a newer sequence. Nothing more is sent
 * once `until.signal` aborts, as it does when the submission's action ends, or once `until.lost` says the session was lost.
 */
export class OrderedSender {
	private tail: Promise<void> = Promise.resolve();

	submit(send: () => PortResult<AdmissionReceipt>, until: { signal: AbortSignal | undefined; lost: () => boolean }): PortResult<AdmissionReceipt> {
		const sent = this.tail.then(async () => {
			for (let n = 1; ; n++) {
				if (until.lost()) return Result.err(new PortError({ message: "control session: session lost" }));

				if (until.signal?.aborted === true) return Result.err(new PortError({ message: "control session: submission ended" }));
				const answer = await send();

				if (answer.isOk() || n === SENDS) return answer;
			}
		});

		this.tail = sent.then(() => undefined);

		return sent;
	}
}
