import { budgetStatus, grafanaSpendUrl, parseKeyInfo } from './litellmKeySpend';

describe('parseKeyInfo', () => {
  it('reads spend, budget and alias from a LiteLLM /key/info response', () => {
    // Shape captured from LiteLLM v1.100.1 through the Backstage /litellm proxy.
    const res = {
      key: 'b5f0…token-id',
      info: {
        key_alias: 'checkout-assistant',
        spend: 0.000144,
        max_budget: 50,
        budget_duration: '30d',
        budget_reset_at: '2026-12-30T00:00:00+00:00',
        expires: null,
      },
    };
    expect(parseKeyInfo(res)).toEqual({
      alias: 'checkout-assistant',
      spend: 0.000144,
      maxBudget: 50,
      budgetResetAt: '2026-12-30T00:00:00+00:00',
      expires: null,
    });
  });

  it('treats a missing budget as unlimited, not zero', () => {
    expect(parseKeyInfo({ info: { key_alias: 'a', spend: 2, max_budget: null } })?.maxBudget).toBeNull();
  });

  it('returns null for an error body or anything without info', () => {
    expect(parseKeyInfo({ error: { message: 'Invalid key' } })).toBeNull();
    expect(parseKeyInfo(null)).toBeNull();
    expect(parseKeyInfo('nope')).toBeNull();
  });

  it('never surfaces a raw key, even if LiteLLM included one', () => {
    const parsed = parseKeyInfo({ info: { key_alias: 'a', spend: 1, max_budget: 2, token: 'sk-raw-secret' } });
    expect(JSON.stringify(parsed)).not.toContain('sk-raw-secret');
  });
});

describe('budgetStatus', () => {
  it.each([
    [10, 50, 0.2, 'ok'],
    [40, 50, 0.8, 'warn'],
    [49.99, 50, 0.9998, 'warn'],
    [50, 50, 1, 'exhausted'],
    [60, 50, 1.2, 'exhausted'],
  ])('spend %p of %p → %p, %p', (spend, max, ratio, level) => {
    const s = budgetStatus(spend, max);
    expect(s.level).toBe(level);
    expect(s.usedRatio).toBeCloseTo(ratio as number, 4);
  });

  it('has no ratio when there is no budget', () => {
    expect(budgetStatus(5, null)).toEqual({ level: 'none', usedRatio: null });
    expect(budgetStatus(5, 0)).toEqual({ level: 'none', usedRatio: null });
  });
});

describe('grafanaSpendUrl', () => {
  it('opens the AI Platform dashboard filtered to the key', () => {
    expect(grafanaSpendUrl('http://grafana.idp.local/', 'checkout assistant')).toBe(
      'http://grafana.idp.local/d/ai-platform?var-key=checkout%20assistant',
    );
  });
});
