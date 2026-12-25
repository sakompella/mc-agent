/** The faults a test can set as a number of calls. `dropSubmits` and `dropStops` lose a call before it arrives; the others lose the answer of a call the bridge served. */
type CountedFault = "dropSubmits" | "dropStops" | "loseResponses" | "loseStopResponses";

/** Faults a test can set on the bridge. */
export class SimFaults implements Record<CountedFault, number> {
	dropSubmits = 0;
	dropStops = 0;
	loseResponses = 0;
	loseStopResponses = 0;
	stallFramesUntil = 0;
	stallMode: "none" | "503" | "frozen" = "none";
	extraTransportMs = 0;

	/** Whether this call has `fault`, which it then uses up. */
	take(fault: CountedFault): boolean {
		if (this[fault] <= 0) return false;
		this[fault] -= 1;

		return true;
	}
}
