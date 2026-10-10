/** Any of the given values found in a text: an evaluator value that reached a model. */
export const findEvaluatorLeaks = (haystack: string, canaries: readonly string[]): string[] => canaries.filter((c) => haystack.includes(c));
