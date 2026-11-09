import snapshot from "../../data/model-prices.json";
import manual from "../../data/model-prices-manual.json";

/** One model's prices in USD per 1M tokens, as the price files store them. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Per-token rates in the order input, output, cache read, cache write. A missing cache rate falls back to the input rate. */
function perToken(price: ModelPrice): number[] {
  return [price.input, price.output, price.cacheRead ?? price.input, price.cacheWrite ?? price.input].map((perMillion) => perMillion / 1e6);
}

// Hand-entered overrides win over the snapshot.
const table: Record<string, number[]> = {};
for (const [name, price] of Object.entries({ ...(snapshot.models as Record<string, ModelPrice>), ...(manual.models as Record<string, ModelPrice>) })) {
  table[name] = perToken(price);
}
export const PRICES_AS_OF = Object.keys(manual.models).length ? `${snapshot.asOf} (hand-entered overrides ${manual.asOf})` : snapshot.asOf;

function ratesFor(model: string): number[] | undefined {
  return table[model] ?? table[model.replace(/-\d{8}$/, "")] ?? table[model.replace(/\[.*\]$/, "")];
}

export function isPriced(model: string): boolean {
  return ratesFor(model) !== undefined;
}

export interface TokenCounts {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Per-token rates in the order input, output, cache read, cache write, or undefined when unpriced. */
export function ratesOf(model: string): number[] | undefined {
  return ratesFor(model);
}

/** API-equivalent price of these tokens, or 0 when the model is not in the price table. */
export function estimateCost(model: string, tokens: TokenCounts): number {
  const rates = ratesFor(model);
  if (!rates) return 0;
  const [input = 0, output = 0, cacheRead = 0, cacheWrite = 0] = rates;
  return tokens.uncachedInput * input + tokens.output * output + tokens.cacheRead * cacheRead + tokens.cacheWrite * cacheWrite;
}
