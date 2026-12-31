// Tenths of a micro-USD per token. Input includes both cache categories.
export type ModelPrice = { input: bigint; cached: bigint; cacheWrite: bigint; output: bigint };
export const prices = {
  "gpt-oss-20b": { input: 2n, cached: 2n, cacheWrite: 2n, output: 3n },
  "gpt-6.2-sol": { input: 20n, cached: 1n, cacheWrite: 25n, output: 100n },
  "gpt-6.3-astra": { input: 80n, cached: 4n, cacheWrite: 100n, output: 400n },
};
export type TokenLimits = { input: number; output: number };
export type ModelUsage = TokenLimits & { cached: number; cacheWrite: number };
function tokens(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("invalid usage");
  return BigInt(value);
}
export function estimateMaximumCost(model: ModelPrice, limits: TokenLimits) {
  const worst = [model.input, model.cached, model.cacheWrite].reduce((a, b) => (a > b ? a : b));
  return (tokens(limits.input) * worst + tokens(limits.output) * model.output + 9n) / 10n;
}
export function settleMeasuredCost(model: ModelPrice, usage: ModelUsage) {
  const ordinary = tokens(usage.input) - tokens(usage.cached) - tokens(usage.cacheWrite);
  if (ordinary < 0n) throw Error("invalid usage");
  return (
    (ordinary * model.input +
      tokens(usage.cached) * model.cached +
      tokens(usage.cacheWrite) * model.cacheWrite +
      tokens(usage.output) * model.output +
      9n) /
    10n
  );
}

export const liveLimits = { input: 131072, output: 4096 };
export const trialLimits = { input: 10240, output: 1024 };
export function modelLimits(model: keyof typeof prices) {
  return model === "gpt-oss-20b" ? trialLimits : liveLimits;
}
