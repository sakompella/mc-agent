/** `fields` without the keys whose value is `undefined`: an optional field is absent, never present with no value. */
export const present = <T extends object>(fields: T): T =>
	// SAFETY: removing keys whose value is `undefined` leaves an object of the same type, whose optional fields are absent.
	Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
