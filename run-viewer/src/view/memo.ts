/** What `make` gives for `key`, made once while `key` lives. */
export const memo = <K extends object, V>(cache: WeakMap<K, V>, key: K, make: (key: K) => V): V => {
	const known = cache.get(key);

	if (known !== undefined) return known;
	const made = make(key);

	cache.set(key, made);

	return made;
};
