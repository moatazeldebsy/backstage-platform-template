# ADR-0010: Model calls carry the caller's own LiteLLM key

**Status:** Accepted · **Date:** 2026-11-30

## Context

[ADR-0008](adr-0008-litellm-multiprovider-gateway.md) chose LiteLLM for its
virtual keys: per-caller budgets and spend attribution. `idp:provision-litellm-key`
mints such a key for a scaffolded agent. But every `llm.models` entry in
`kubernetes/ml-platform/ai-gateway.yaml` set `apiKey: "$LITELLM_MASTER_KEY"`,
so the gateway replaced whatever the caller sent with LiteLLM's master key.

A live check on the local cluster (2026-11-29) showed what that meant. It used a
throwaway virtual key with `max_budget` $0.00001:

| Call | Result |
|---|---|
| The key, straight to LiteLLM, once over budget | 429 `Budget has been exceeded!` |
| The same key through the gateway | 200 |
| No key at all through the gateway | 200 |

LiteLLM enforced budgets correctly, but no gateway traffic ever presented a
budgeted key. Per-agent budgets were recorded and never applied. Any pod that
could reach the gateway could spend on the platform's master key, which has no
budget at all.

## Decision

**The gateway forwards the caller's key, and LiteLLM authenticates it.** The
model entries no longer set `apiKey`.

With no backend credential configured, agentgateway v1.5.0 passes the caller's
`x-api-key` or `Authorization` header to the backend unchanged. A throwaway
v1.5.0 gateway tested on 2026-11-30 showed it:

| Call through the gateway | Result |
|---|---|
| No key | 401 `No api key passed in` |
| Bogus key | 401 `Invalid proxy server token` |
| Capped virtual key, first call | 200 |
| Same key, over budget | 429 `Budget has been exceeded!` |
| Same key as `Authorization: Bearer` | 429, the same |

Every caller therefore needs its own LiteLLM virtual key:

- **Built-in agents** use one platform key. `bootstrap-ai.sh` mints it inside the
  LiteLLM pod, with alias `kagent-platform-agents`, into the `kagent-litellm`
  Secret, and the gateway-routed ModelConfigs read that Secret. The key is
  idempotent across re-runs, and `KAGENT_AGENTS_BUDGET_USD` optionally caps it.
- **Apps scaffolded from `llm-app-langfuse` and `langgraph-agent`** get their own
  key. Both templates run `idp:provision-litellm-key` (on by default, with a monthly
  budget, default $50) and mount the key as `ANTHROPIC_API_KEY` from the
  `<name>-litellm-key` Secret. Locally the action writes that Secret. On AWS it
  writes Secrets Manager, and the template adds an ExternalSecret
  (`services/<name>/secrets/litellm-key.yaml`) to its platform PR. LangGraph's
  Ollama backend needs no key.
- **Scaffolded agents** with `provisionLitellmKey=true` still use the shared
  ModelConfigs, so their spend lands on the platform key. A per-agent ModelConfig
  that reads the agent's own key is a follow-up.

The gateway pod no longer mounts `litellm-keys`. It holds no credentials at all.

## Alternatives considered

- **Gateway-native keys.** v1.5.0 has `llm.policies.apiKey`, with per-key
  `budgets` (USD or tokens, rolling windows), `allowedModels` and `metadata`.
  This would put a second key store and a second budget ledger next to
  LiteLLM's. LiteLLM's spend DB is what Backstage's LiteLLM Spend page and the
  Engineering Intelligence collector already read. It remains the fallback if
  passthrough ever stops working.
- **Agents calling LiteLLM directly**, bypassing the gateway for model traffic.
  That gives up the single egress point ADR-0007 chose.
- **JWT passthrough** (`auth.passthrough`). It forwards only a JWT that a
  `jwtAuth` policy validated, and LiteLLM's JWT auth is an enterprise feature.

## Consequences

- LiteLLM is now the authentication point for model traffic. A call without a
  valid virtual key fails with 401, an over-budget key with 429.
- The gateway console's Chat Playground (`ai-gateway.idp.local`) needs a virtual
  key in its request headers.
- `--skip-litellm` still leaves the agents up: `bootstrap-ai.sh` writes a
  placeholder `kagent-litellm`, and model calls fail as before.
- The `resilience/ml-platform` load test needs a key too. Its README shows how to
  mint one limited to the `raac-test` mock model.
- NetworkPolicy (`kubernetes/network-policies/ml-platform.yaml`) still limits
  which namespaces can reach the gateway. The key decides what a caller may
  spend.
