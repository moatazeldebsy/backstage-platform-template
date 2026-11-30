/**
 * One service's LiteLLM spend, for the "Model spend" card on its entity page.
 *
 * Every model caller presents its own LiteLLM virtual key (ADR-0010), and the
 * scaffolder templates record that key's opaque id (token_id, never the raw
 * key) in the `backstage.io/litellm-virtual-key-id` annotation. The card reads
 * LiteLLM's `GET /key/info?key=<token_id>` through the GET-only `/litellm`
 * Backstage proxy, which injects the master key server-side.
 *
 * /key/info reads LiteLLM's database, so it is the authoritative running
 * total. The Prometheus counters behind the Grafana spend panels reset when
 * LiteLLM restarts, and the remaining-budget gauge only updates on successful
 * calls, so those are for trends only.
 */

export interface KeySpend {
  alias: string | null;
  spend: number;
  /** null = no budget set (unlimited). */
  maxBudget: number | null;
  budgetResetAt: string | null;
  expires: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * Picks only the fields the card shows from a /key/info response. Copying
 * named fields (rather than spreading `info`) keeps anything else LiteLLM
 * returns, including any key material, out of component state.
 */
export function parseKeyInfo(body: unknown): KeySpend | null {
  if (!body || typeof body !== 'object') return null;
  const info = (body as { info?: unknown }).info;
  if (!info || typeof info !== 'object') return null;
  const i = info as Record<string, unknown>;
  return {
    alias: str(i.key_alias),
    spend: num(i.spend) ?? 0,
    maxBudget: num(i.max_budget),
    budgetResetAt: str(i.budget_reset_at),
    expires: str(i.expires),
  };
}

export type BudgetLevel = 'none' | 'ok' | 'warn' | 'exhausted';

/** warn from 80% used; exhausted at 100%, where LiteLLM answers 429. */
export function budgetStatus(spend: number, maxBudget: number | null): { level: BudgetLevel; usedRatio: number | null } {
  if (!maxBudget || maxBudget <= 0) return { level: 'none', usedRatio: null };
  const usedRatio = spend / maxBudget;
  if (usedRatio >= 1) return { level: 'exhausted', usedRatio };
  if (usedRatio >= 0.8) return { level: 'warn', usedRatio };
  return { level: 'ok', usedRatio };
}

/** The AI Platform dashboard's "Model spend by key" row, filtered to this key. */
export function grafanaSpendUrl(grafanaBase: string, alias: string): string {
  return `${grafanaBase.replace(/\/+$/, '')}/d/ai-platform?var-key=${encodeURIComponent(alias)}`;
}
