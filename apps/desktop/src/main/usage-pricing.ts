import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import retiredUsagePrices from "./retired-usage-prices.json" with { type: "json" };

interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: Array<Partial<Rates> & { inputTokensAbove: number }> }
interface CatalogModel { id: string; cost?: Rates }
export interface UsagePriceInput {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
}

const catalogs = new Map<string, Map<string, Rates>>();
const retiredRates: Record<string, Record<string, Rates>> = retiredUsagePrices;
const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

function catalog(provider: string): Map<string, Rates> {
  const cached = catalogs.get(provider);
  if (cached) return cached;
  // External session logs can still refer to models removed from the bundled catalog.
  const result = new Map<string, Rates>(Object.entries(retiredRates[provider] ?? {}));
  try {
    const directory = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")));
    const data = JSON.parse(readFileSync(join(directory, "providers", "data", `${provider}.json`), "utf8")) as Record<string, Record<string, CatalogModel>>;
    for (const models of Object.values(data)) for (const model of Object.values(models)) {
      if (model && typeof model.id === "string" && model.cost && [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].every(valid)) {
        result.set(model.id.toLowerCase(), model.cost);
      }
    }
  } catch { /* Missing catalog/model is unpriced, never a zero-cost estimate. */ }
  catalogs.set(provider, result);
  return result;
}

function identity(input: UsagePriceInput): { provider: string; models: string[] } | undefined {
  let model = input.model.trim().toLowerCase().replace(/\[(?:1m|fast)\]$/i, "");
  let provider = input.provider.trim().toLowerCase();
  if (model.includes("/")) {
    const parts = model.split("/");
    model = parts.at(-1)!;
    if (["anthropic", "openai", "google", "google-gemini-cli", "openai-codex"].includes(parts[0]!)) provider = parts[0]!;
  }
  if (model.startsWith("claude-")) provider = "anthropic";
  else if (/^(?:gpt-|o[134](?:-|$)|codex-)/.test(model)) provider = "openai";
  else if (model.startsWith("gemini-")) provider = "google";
  if (provider === "openai-codex") provider = "openai";
  if (provider === "google-gemini-cli") provider = "google";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(provider) || !model) return undefined;
  const canonical = model.replace(/(?:[-@]20\d{6})$/, "").replace(/-(\d+)\.(\d+)(?=-|$)/g, "-$1-$2");
  return { provider, models: [...new Set([model, canonical])] };
}

/** Estimate usage at API list prices using the bundled current and retired model rates. */
export function estimateUsageCost(input: UsagePriceInput): number | undefined {
  const counts = [input.inputTokens, input.outputTokens, input.cacheReadTokens, input.cacheWriteTokens];
  if (!counts.every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const id = identity(input);
  if (!id) return undefined;
  const models = catalog(id.provider);
  const base = id.models.map((name) => models.get(name)).find(Boolean);
  if (!base) return undefined;
  const prompt = input.inputTokens + input.cacheReadTokens + input.cacheWriteTokens;
  let rates = { ...base };
  for (const tier of [...(base.tiers ?? [])].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)) {
    if (prompt > tier.inputTokensAbove) rates = { ...rates, ...tier };
  }
  if (![rates.input, rates.output, rates.cacheRead, rates.cacheWrite].every(valid)) return undefined;
  const longWrite = Number.isSafeInteger(input.cacheWrite1hTokens) && input.cacheWrite1hTokens! >= 0
    ? Math.min(input.cacheWriteTokens, input.cacheWrite1hTokens!) : 0;
  const cost = (input.inputTokens * rates.input + input.outputTokens * rates.output + input.cacheReadTokens * rates.cacheRead
    + (input.cacheWriteTokens - longWrite) * rates.cacheWrite + longWrite * rates.input * 2) / 1_000_000;
  return valid(cost) ? cost : undefined;
}
