// Writes a dated copy of token prices to data/model-prices.json. Run deliberately:
// past Estimated Costs must not change just because an upstream table did.
//
// Source: LiteLLM's public price table, the same document T3 Code used to ship. Only first-party API prices are kept,
// so a cloud reseller's regional markup never stands in for the provider's own list price.
// Usage: bun run snapshot-prices [path-or-url]   (defaults to LiteLLM's main branch)

export {};

const DEFAULT_SOURCE = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
// LiteLLM provider → prefix it puts on model names that this dashboard stores without one.
const FIRST_PARTY: Record<string, string> = { anthropic: "", openai: "", gemini: "gemini/" };

const source = process.argv[2] ?? DEFAULT_SOURCE;
const raw: Record<string, any> = /^https?:/.test(source) ? await (await fetch(source)).json() : await Bun.file(source).json();

const perMillion = (perToken: number) => Math.round(perToken * 1e12) / 1e6;
const out: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {};
for (const [name, r] of Object.entries(raw)) {
  const prefix = FIRST_PARTY[r?.litellm_provider];
  if (prefix === undefined || (r.mode && r.mode !== "chat" && r.mode !== "responses")) continue;
  if (typeof r.input_cost_per_token !== "number" || typeof r.output_cost_per_token !== "number") continue;
  const model = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  if (model.includes("/")) continue;
  out[model] = {
    input: perMillion(r.input_cost_per_token),
    output: perMillion(r.output_cost_per_token),
    // Providers that bill nothing extra to read or write the cache leave these out; the input rate stands in.
    cacheRead: perMillion(r.cache_read_input_token_cost ?? r.input_cost_per_token),
    cacheWrite: perMillion(r.cache_creation_input_token_cost ?? r.input_cost_per_token),
  };
}
if (Object.keys(out).length < 50) throw new Error(`Only ${Object.keys(out).length} models found in ${source}; refusing to overwrite the price table.`);

// One model per line keeps the file readable and its diffs small.
const sorted = Object.keys(out).sort();
const header = { asOf: new Date().toISOString().slice(0, 10), source, unit: "USD per 1M tokens" };
await Bun.write(
  "data/model-prices.json",
  `{\n${Object.entries(header).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")},\n  "models": {\n${sorted.map((name) => `    ${JSON.stringify(name)}: ${JSON.stringify(out[name])}`).join(",\n")}\n  }\n}\n`,
);
console.log(`${sorted.length} models from ${source}`);
