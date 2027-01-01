# Agent Approvals

Human-in-the-loop (HiTL) gate for agent-initiated mutating actions — powered by `approval-service`, a policy ConfigMap, and enforcement inside the MCP tool servers themselves.

Shipped as ADP Phase 4, extended by Phase 4b (below) with a consent/delegation layer and verified identity. See [Agentic Development Platform](agentic-platform.md) for how it fits the wider agent architecture.

---

## The Problem

Agents that can only read are safe and not very useful. The moment an agent can sync an ArgoCD app, roll back a deployment, or approve a pull request, "the system prompt tells it to ask first" stops being a control — it's a suggestion the model is free to skip, and nothing in the platform records that it did.

## The Solution

A mutating tool call fails unless it carries an `approval_id` whose recorded status is `approved`. The check lives in the tool server's own code path, not in the prompt, so an agent cannot talk its way past it. Which actions need a human is data (a ConfigMap), not code — and every request, auto-approval, and human decision lands in an audit log.

---

## How it works

![Agent approval gate: the agent checks policy, requests approval and polls status, then calls the MCP server, which rejects the real action unless approval-service reports it approved; a human approves or denies in Backstage](assets/agent-approvals-flow.png)

| Piece | Path |
|---|---|
| REST API + `agent_approvals` table | `services/approval-service/` |
| Policy rules | `kubernetes/kagent/policies/configmap.yaml` → `src/policy.ts` |
| Agent-facing tools (`check_policy`, `request_approval`, `get_approval_status`) | `services/idp-mcp-server/src/server.ts` |
| Enforcement on `sync_app` / `rollback_app` | `services/argocd-mcp-server/src/server.ts` (`requireApproval`) |
| Enforcement on `approve_pr` | `services/github-mcp-server/src/server.ts` |
| Enforcement on `scaffold_service` | `services/idp-mcp-server/src/server.ts` (`gateScaffold`) |
| Enforcement on `scaffold_test_suite` | `services/qa-mcp-server/src/approval.ts` (`gateTestSuite`) |
| Approvals UI | `backstage/app/packages/app/src/extensions.tsx` (`ApprovalsPage`) |

The `agent_approvals` table lives on the **existing Backstage Postgres** — RDS on AWS, the docker-compose pgvector container locally (reached from Kind pods via `host.docker.internal`). No new database.

### Enforcement is opt-in, and silent when off

`requireApproval()` returns immediately if `APPROVAL_SERVICE_URL` is unset, so a tool server running without the gate still works. **An unset `APPROVAL_SERVICE_URL` means mutating tools run ungated** — it is the first thing to check when the gate appears not to work. The servers log a warning naming the action and target on every such call, so it leaves a trace in the pod logs rather than passing silently.

`APPROVAL_SERVICE_URL` is declared in each server's `helm-values-aws.yaml` and `helm-values-local.yaml`, which means **the gate is on by default**. It was previously patched in by `bootstrap-ai.sh --adp` with `kubectl set env`, making it opt-in. That stopped working when the MCP services were adopted into ArgoCD: `set env` is an out-of-band mutation, so `selfHeal` reconciled the Deployments back to their git-declared spec and stripped the variable. Every mutating agent tool ran ungated for as long as that went unnoticed, while every Application reported `Synced/Healthy`. Anything that must reach a pod belongs in a values file, not in a `kubectl` call after the fact.

### What the gate actually verifies

Beyond "is it approved", `requireApproval()` rejects a mismatched `action`/`target` pair — an approval issued for `sync_app` on `dev-hello-service` cannot be replayed against `prod-payments-api`. Without that check the gate would be a rubber stamp.

The target also carries what the call will do, so an approval can't be reused for something the approver didn't see:

| Action | Target |
|---|---|
| `sync_app` | `<app>` for a plain sync; `<app>@<sha>`, `<app>@HEAD+prune` or `<app>@<sha>+prune` otherwise. A revision must be a full commit SHA, because a branch or tag could move after the approval |
| `rollback_app` | `<app>@<revision_id>` |
| `approve_pr` | `<repo>#<pr>@<head_sha>`. The call is refused if the PR has new commits, and the review is pinned to that commit |

The ArgoCD dry runs return this string as `approval_target`, and the "Approval required" error quotes it.

**Approvals are single-use.** Right before acting, every gate (`requireApproval()` in argocd-mcp-server and github-mcp-server, and `scaffold_service` in idp-mcp-server) calls `POST /approvals/:id/consume`. approval-service marks the approval used in one conditional `UPDATE`, which matches only if the approval is approved, unused, and for this exact action and target. So one human decision authorises one action. A second call with the same `approval_id`, including a concurrent one, gets 409 and is refused with "has already been used". A retry after a failed action needs a new approval too, because the approval is consumed before the action runs. That's on purpose: a failed sync or scaffold should go back to a human.

### Scaffolding through an agent

`scaffold_service` runs any golden-path template, including the ones that create AWS resources, ECR repos with IAM roles, namespaces and clusters, so it is gated too. The target is the template's `namespace/name`, lower-cased (`default/s3-bucket-crossplane`), so a same-named template registered in another catalog namespace can't match an auto-approve rule. The flow differs from `sync_app` in one way: **`scaffold_service` files the approval request itself**, so the agent can't describe the request differently from what will run.

1. The agent calls `scaffold_service` without `approval_id`. If the policy requires approval, nothing is created. The tool files an approval whose context holds a summary, the agent's `reason`, the template's `idp.io/estimated-monthly-usd` annotation (`unknown` if missing), the exact values and `values_sha256`. It returns `status: pending_approval` with the `approval_id` and the approvals URL.
2. A teammate other than the requester approves it on `/approvals`, which shows the summary, reason, cost and values.
3. The agent calls `scaffold_service` again with the same values and the `approval_id`. The call runs only if the approval is `approved`, was issued for `scaffold_service` on the same template, and the values stored on the approval (the ones the approver saw) hash to the same SHA-256 as the values sent now (key-sorted JSON). An approved S3 bucket can't be replayed as an RDS instance, or with a different name. `request_approval` refuses both scaffold actions, so an agent can't file a scaffold approval with a context of its own making.

Templates that only open a PR on an existing repo, or only touch local Kind, are auto-approved (see the policy below); the PR review is their gate. `scaffold_test_suite` (qa-mcp-server, `src/approval.ts`) follows the same three steps and always needs approval, because every test-suite template can create a GitHub repo. With `APPROVAL_SERVICE_URL` unset, `scaffold_service` runs ungated and logs `approval_gate_disabled`, the same fail-open behaviour as the other servers.

---

## Policy

`kubernetes/kagent/policies/configmap.yaml` is mounted at `/etc/approval-service/policy.json`. Rules are evaluated **top to bottom, first match wins**, so specific patterns must precede `*`:

| Action | Target pattern | Requires approval | Rationale |
|---|---|---|---|
| `sync_app` | `prod-*`, `*-prod*` | yes | Production sync always needs a human |
| `sync_app` | `*@*` | yes | A chosen revision or a prune can deploy unreviewed code or delete resources |
| `sync_app` | `*` | no | Non-prod sync is reversible by another sync |
| `rollback_app` | `*` | yes | Reverts a live deployment regardless of environment |
| `approve_pr` | `*` | yes | Merge-enabling action |
| `request_changes` | `*` | no | Blocks merge rather than enabling it |
| `scaffold_test_suite` | `*` | yes | Creates a GitHub repo, and some templates create secrets |
| `scaffold_service` | `default/slo-definition`, `default/enable-datadog-apm`, `default/enable-langfuse-tracing`, `default/enable-security-scanning`, `default/deploy-to-kind` | no | Opens a PR on an existing repo, or deploys to local Kind only |
| `scaffold_service` | `*` | yes | Creates repos, cloud resources, IAM, namespaces or secrets |

`targetPattern` supports exact match and `*` anywhere in the pattern. **An action with no matching rule fails safe** — it requires approval (`matchedRule: "default-fallback"`). Adding a new mutating tool therefore defaults to gated, not open.

`src/policy.ts` also carries a `DEFAULT_POLICY` used only when the ConfigMap isn't mounted (local `npm run dev`, unit tests). It is stricter than the shipped policy — every `sync_app` requires approval. Don't read it as the deployed behaviour.

Policy is cached at first read. **Editing the ConfigMap requires a pod restart** to take effect:

```bash
kubectl apply -f kubernetes/kagent/policies/configmap.yaml
kubectl rollout restart deployment/approval-service -n services-dev
```

---

## Using it from Backstage

Open **<http://backstage.idp.local/approvals>** (nav item: **Agent Approvals**). The page lists pending approvals by default, with an **All (last 100)** toggle for history, and shows each request's action, target, requesting agent, and the free-form `context` the agent supplied — its stated reason for wanting the action.

Approve or deny writes `decided_by` from your Backstage identity, resolved server-side: the page posts to `/api/idp-approvals/approvals/:id/decide` (`idpApprovalDecision.ts`), which ignores any client-supplied name, and the `/approval-service` proxy is GET-only. You cannot approve a request made on your own behalf (`requested_by_user` equal to the decider gets a 403); you can still deny it. The agent's next `get_approval_status` call sees the decision and either retries or reports the denial.

The page requires `bootstrap-ai.sh --adp` to have run: it reveals the route in the generated `local/backstage/app-config.ai.yaml`, and Backstage reads config **only at startup**, so restart it afterwards with `./scripts/bootstrap-local.sh --start-backstage`. Without that, the route is disabled; with the route on but `approval-service` down, the page shows `HTTP … — is approval-service deployed?`. See [AI Assistant § Where the AI pages come from](ai-assistant.md#where-the-ai-pages-come-from-and-why-theyre-hidden) for how that gating works.

---

## API reference

Base URL: `http://approval-service.idp.local` (local) · `http://approval-service.services-dev.svc.cluster.local:3009` (in-cluster). People go through Backstage's `/api/idp-approvals` routes (`idpApprovalDecision.ts`), which add the token. Every endpoint except `/healthz`, `/ready` and `/metrics` needs a token: see [Service token](#service-token) and [Decider token](#decider-token).

| Method | Path | Body / query | Returns |
|---|---|---|---|
| `POST` | `/policy/check` | `{action, target}` | `{requires_approval, reason, matched_rule}` |
| `POST` | `/approvals` | `{action, agent, target, context?}` | 201 — the approval, already `approved` if policy auto-approves |
| `GET` | `/approvals` | `?status=pending` | `{total, approvals[]}` (unfiltered: last 100) |
| `GET` | `/approvals/:id` | — | the approval, or 404 |
| `POST` | `/approvals/:id/decide` | `{decision: approved\|denied, decided_by}` | the updated approval; 409 if already decided; 403 if `decided_by` is the requester approving their own request |
| `POST` | `/approvals/:id/consume` | `{action, target, consumed_by}` | the approval, now with `consumed_at`/`consumed_by`; 409 `{reason: already_used\|mismatch\|not_approved}`; 404 if unknown. Called by the gates, not by people |
| `GET` | `/healthz` · `/ready` · `/metrics` | — | health, readiness, Prometheus metrics |

### Decider token

`POST /approvals/:id/decide`, `/consent/grant`, `/consent/revoke` and `/agents/reset` require `Authorization: Bearer <DECIDER_TOKEN>`. Without it they return **401**. The other endpoints need the [service token](#service-token). The decider token's job is to make sure only Backstage can record a human decision: `idpApprovalDecision.ts` sends it along with the verified `decided_by`. Before this, anything that could reach approval-service could approve under any name. Locally that was anything on your machine, through `approval-service.idp.local`.

| Where | What holds the token |
|---|---|
| approval-service | `DECIDER_TOKEN` from Secret `approval-service-auth` (namespace `services-dev`) |
| Backstage, local | `APPROVAL_SERVICE_DECIDER_TOKEN` in `local/backstage/.env`, passed through `docker-compose.yml` |
| Backstage, AWS | `APPROVAL_SERVICE_DECIDER_TOKEN` from Secret `backstage-approval-service` (namespace `backstage`), via an optional `envFrom` |

`bootstrap-ai.sh --adp` creates all three. It reuses an existing token, and restarts approval-service and Backstage when the value changes. It **fails closed**: if `DECIDER_TOKEN` is unset, those endpoints return **503** rather than accepting unauthenticated calls. If Backstage has no token, it logs a warning at startup and approve/deny fails with 401.

### Service token

Every other endpoint (`/policy/check`, creating, listing, reading and consuming approvals, `/consent/check`, `GET /consent`) requires `Authorization: Bearer <SERVICE_TOKEN>`, or the decider token. Without either it returns **401**. Before this, anything that could reach approval-service could file approval requests, read every pending request with its parameters, or use up another agent's approval.

| Where | What holds the token |
|---|---|
| approval-service | `SERVICE_TOKEN` from Secret `approval-service-auth` (namespace `services-dev`) |
| `idp-mcp-server`, `argocd-mcp-server`, `github-mcp-server`, `qa-mcp-server` | `APPROVAL_SERVICE_TOKEN`, from the same Secret's `SERVICE_TOKEN` key (`helm-values-*.yaml`) |
| Backstage | Sends its decider token, which approval-service also accepts here. The Approvals page lists through `GET /api/idp-approvals/approvals` |

`bootstrap-ai.sh --adp` generates `SERVICE_TOKEN` next to `DECIDER_TOKEN`, reuses it when it exists, and restarts approval-service and the four MCP servers when it's new. With neither token set, these endpoints fail closed with **503**. The Secret lives in `services-dev` only: an MCP server running from `helm-values-staging.yaml` or `helm-values-prod.yaml` in another namespace needs a copy of `approval-service-auth` there, or its gated calls are refused with 401.

To call approval-service by hand as an admin (granting consent, the end-to-end test below):

```bash
DECIDER_TOKEN=$(kubectl get secret approval-service-auth -n services-dev -o jsonpath='{.data.DECIDER_TOKEN}' | base64 -d)
SERVICE_TOKEN=$(kubectl get secret approval-service-auth -n services-dev -o jsonpath='{.data.SERVICE_TOKEN}' | base64 -d)
```

`decide` is guarded by `WHERE status = 'pending'`, so a second decision on the same approval returns **409** rather than overwriting the first — decisions are immutable once made.

### Audit log

`approval-service` emits `[AUDIT]` JSON lines for `approval_requested`, `approval_auto_approved`, `approval_decided`, `approval_consumed` and `approval_consume_refused`, each carrying `approval_id`; gated tools' own `[AUDIT]` entries carry the `approval_id` they were given. Together they reconstruct who authorised what, when, and on whose behalf.

```bash
kubectl logs -n services-dev deployment/approval-service | grep AUDIT
```

See [AI Assistant § Structured audit log](ai-assistant.md).

---

## Testing the gate

### Unit tests

```bash
cd services/approval-service && npm ci && npm test   # policy rules + all five endpoints (store mocked)
cd services/argocd-mcp-server && npm ci && npm test  # approval-gate.test.ts
```

### End-to-end, local

```bash
./scripts/bootstrap-ai.sh --adp
./scripts/bootstrap-local.sh --start-backstage        # reveal /approvals

# 0. the gate is actually wired in
kubectl get deploy argocd-mcp-server -n services-dev -o jsonpath='{..env}' | tr ',' '\n' | grep APPROVAL

# 1. policy says prod needs a human
curl -s http://approval-service.idp.local/policy/check \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"action":"sync_app","target":"prod-payments-api"}'

# 2. agent requests approval → pending
ID=$(curl -s http://approval-service.idp.local/approvals \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"action":"sync_app","agent":"release-agent","target":"prod-payments-api",
       "context":{"reason":"deploy v1.4.2 after green CI"}}' | jq -r .id)

# 3. approve it (or use the Backstage UI)
curl -s http://approval-service.idp.local/approvals/$ID/decide \
  -H "authorization: Bearer $DECIDER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"decision":"approved","decided_by":"your.name"}'
```

Cases worth asserting, because each is a different failure mode:

| Case | Expected |
|---|---|
| `sync_app` on `dev-*` | created already `approved`, `decided_by: policy:auto-approve` |
| unknown action (`delete_cluster`) | `requires_approval: true` (fail-safe) |
| deciding the same ID twice | 409 |
| `sync_app` real call, no `approval_id` | rejected: "Approval required for …" |
| replaying an approval on a different app | rejected: "requested for a different action/target" |
| retry after a **denial** | rejected: "is not approved (status: denied)" |
| reusing an approval that already ran | rejected: "has already been used" |

---

## Phase 4b — Consent, delegation, and verified identity

Phase 4 answers "did *some* authorized human sign off on this specific call". It doesn't answer a different question: did the user an agent claims to be acting for actually agree that agent may act for them at all? Before Phase 4b, `X-Backstage-User` — the header `idp-mcp-server` binds user-memory operations to, and which now stamps `agent_approvals.requested_by_user` — was set by the **browser**, and the generic `/api/proxy/kagent` passthrough forwards headers verbatim. Anyone with a valid Backstage session could set a different value and have it trusted downstream.

### Verified identity

`backstage/app/packages/backend/src/modules/idpAiIdentityProxy.ts` replaces that path. The AI Assistant chat page now POSTs to `POST /api/idp-ai-identity/a2a/kagent/:agent` instead of `/api/proxy/kagent/a2a/kagent/:agent`. The new route resolves the caller's identity server-side via `httpAuth.credentials(req, { allow: ['user'] })` — the same pattern `idpLearningCenter.ts` uses — ignores any client-supplied `X-Backstage-User`, and sets the header itself before forwarding to KAgent (`KAGENT_EXTERNAL_URL`, same env var `idpDeployAgent.ts` / `idpSetupContractTesting.ts` already use). A forged header in the incoming browser request never reaches KAgent.

The route calls the agent's own pod, not the KAgent controller. The controller's A2A proxy (`kagent.idp.local/a2a/...`) drops custom headers, so in a November 2026 live run on KAgent 0.10.0 every approval recorded the agent as `Go-http-client/1.1` with an empty `requested_by_user`, and the self-approval and consent checks skipped themselves. The direct path has three parts:

- `KAGENT_AGENT_URL` holds the agent URL, with `{agent}` standing for the agent name. On AWS it's `http://{agent}.kagent.svc.cluster.local:8080/` (`aws/backstage/deployment.yaml`). Locally Backstage runs in Docker Compose, outside the cluster, so it's `http://kagent-agents.idp.local/{agent}/`, an ingress (`local/kagent/ingress-agents.yaml`) that `bootstrap-ai.sh` applies. On an existing setup, re-run `bootstrap-ai.sh` to create the ingress and rebuild Backstage to pick up the code and `KAGENT_AGENT_URL`. Until then Backstage falls back to the controller, as before.
- The route sends `X-Backstage-User` and `X-Agent-ID` (the agent name) to the agent.
- Every Agent's `mcpServer` tool lists `allowedHeaders: [x-backstage-user, x-agent-id]`, so the agent forwards both on its MCP tool calls. That covers the manifests in `kubernetes/kagent/`, the CRs `idpDeployAgent.ts` and `idpSetupContractTesting.ts` generate, and the `ai-agent-kagent` template. The AI Gateway then replaces `X-Agent-ID` with the name in the agent's signed token ([ADR-0011](design/adr-0011-ai-gateway-agent-identity.md)).

The local ingress lists only the built-in agents. Any other agent (one scaffolded from a template, say) gets a 404 there, and the route falls back to the controller with a logged warning, so that agent's calls still carry no identity locally. On AWS every agent resolves directly. The fallback only happens when the request never reached an agent (404, DNS failure, refused connection). A connection that fails mid-turn returns 502 instead of re-running the turn through the controller, because the agent may already have acted.

### Consent grants

A new `consent_grants` table on the same approval-service Postgres records standing authorizations: *user X allows agent Y to use tool Z*, with an optional expiry.

```sql
consent_grants (id, user_ref, agent, scope, granted_at, expires_at, revoked_at)
```

| Method | Path | Body / query | Returns |
|---|---|---|---|
| `POST` | `/consent/grant` | `{user_ref, agent, scope, expires_at?}` | 201 — the grant (upsert; re-granting un-revokes and refreshes expiry) |
| `POST` | `/consent/revoke` | `{user_ref, agent, scope}` | the revoked grant, or 404 if none was active |
| `POST` | `/agents/reset` | `{agent}` | `{consents, approvals}` — how many grants were revoked, and pending or unused approvals denied |
| `GET` | `/consent/check` | `?user_ref=&agent=&scope=` | `{granted, expires_at?}` — `false` if missing, revoked, or expired |
| `GET` | `/consent` | `?user_ref=` | `{total, grants[]}` — a user's own grants |

`idp-mcp-server`'s `scaffold_service`, and `argocd-mcp-server`/`github-mcp-server`'s `sync_app` / `rollback_app` / `approve_pr`, call `GET /consent/check` immediately before their existing `requireApproval()`/policy check on a real (non-dry-run) call. Same fail-open shape as Phase 4: the check is skipped — not denied — when `APPROVAL_SERVICE_URL` is unset, or when there's no verified `userRef` (a call that didn't come through `idpAiIdentityProxy.ts`). A denial returns a structured message naming the agent, user, and scope rather than a bare error.

Consent is default-deny: with no grant, the call is refused. Now that identity reaches the MCP servers ([Verified identity](#verified-identity)), this applies to every user who talks to an agent through Backstage, so each user has to allow an agent before it can act for them. They do that on **`/approvals` → Agent permissions**: pick an agent and an action (`scaffold_service`, `sync_app`, `rollback_app` or `approve_pr`), click **Allow**, and **Revoke** to take it back. The page calls `GET /api/idp-approvals/consent` and `POST /api/idp-approvals/consent/grant|revoke` (`idpApprovalDecision.ts`), which take `user_ref` from the signed-in session and add the decider token, so nobody can grant or revoke for someone else. A grant only means the agent may ask: a call the policy gates still needs a teammate's approval.

Grants and approvals go by the agent's name. So that a new agent doesn't inherit what an earlier one of that name was allowed, Backstage calls `/agents/reset` before it creates an agent, and creates none if that fails. An agent created by hand needs the same call first.

Consent and approval are independent gates that both apply to the same call: consent answers "did the user agree this agent may act for them", approval answers "did a human reviewer sign off on this specific action". A `[AUDIT] consent_granted` / `consent_revoked` / `consent_check_denied` line is emitted for each; `approval_requested` now also carries `user_ref` when the caller is on the identity-verified path.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| Mutating tools succeed with no approval | `APPROVAL_SERVICE_URL` unset on that tool server. Check the pod's env, not the values file — a live sync can differ from git. Look for the "approval gate disabled" warning in the pod logs |
| `/approvals` 404s or is missing from the nav | AI overlay written with the layer off, or Backstage not restarted since |
| Approvals page shows an HTTP error | `approval-service` not running, or the proxy target in `app-config.local.yaml` / `app-config.aws.yaml` (which `/api/idp-approvals` reads) unreachable. HTTP 401: Backstage's decider token doesn't match `approval-service-auth` |
| Gated agent calls fail with `HTTP 401` | The MCP server has no `APPROVAL_SERVICE_TOKEN`, or it started before the Secret had `SERVICE_TOKEN`. Re-run `bootstrap-ai.sh --adp`, or `kubectl rollout restart deployment/<mcp-server> -n services-dev` |
| Pod crash-loops on start | Postgres unreachable — locally the compose Postgres must be up and reachable at `host.docker.internal:5432`; on AWS `approval-service-db` is copied from `backstage-secrets`, which requires `bootstrap.sh` to have run |
| Policy edits have no effect | Policy is cached — `kubectl rollout restart deployment/approval-service -n services-dev` |
| `409` on every decide | The approval was already decided; decisions are one-shot by design |
| Approve/deny fails with `401` | Backstage has no `APPROVAL_SERVICE_DECIDER_TOKEN`, or it doesn't match `approval-service-auth`. Re-run `bootstrap-ai.sh --adp`; locally it recreates the Backstage container |
| Approve/deny fails with `503` | approval-service started without `DECIDER_TOKEN`. The Secret was created after the pod started: `kubectl rollout restart deployment/approval-service -n services-dev` |
