/** Parse a model id with an optional provider qualifier. */
export function parseModelRef(input: string): { provider?: string; model: string } {
  const parts = input.split('/');
  if (parts.some((part) => !part || /[\s:]/u.test(part))) {
    throw new Error(`Invalid model reference ${JSON.stringify(input)}. Expected model or provider/model.`);
  }
  if (parts.length === 1) return { model: input };
  return { provider: parts[0], model: parts.slice(1).join('/') };
}
