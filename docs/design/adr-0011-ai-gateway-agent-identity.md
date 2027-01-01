# ADR-0011: Agents prove who they are to the AI Gateway

**Status:** Accepted · **Date:** 2027-01-01

## Context

Anything that could reach the AI Gateway could use all 55 MCP tools and claim to
be any agent, because `X-Agent-ID` was whatever the caller sent. The MCP servers
could also be called directly, without the gateway. Approvals, consent and the
audit log all go by that name.

Network policies don't close this. EKS doesn't enforce them
([Security](../security.md#network-policies)), and a live test on Kind on
2026-12-25 reached a server that a policy should have blocked.

## Decision

**Each agent has a signed token that names it and lists its tools. The gateway
checks the token, and the MCP servers accept `/mcp` calls only from the gateway.**

| Piece | Where |
|---|---|
| Signing key (RSA) | Secret `kagent/agent-token-signing-key`. Backstage has a copy as `AGENT_TOKEN_SIGNING_KEY` |
| Public key | ConfigMap `ml-platform/ai-gateway-jwks` |
| Agent token | Secret `kagent/<agent>-gateway-token`, sent through the Agent's `headersFrom` |
| App token | Secret `services-dev/<app>-gateway-token`, mounted as `MCP_GATEWAY_AUTHORIZATION` |
| Gateway secret | Secret `mcp-gateway-auth` in `ml-platform` and `services-dev` |

- **Token:** an RS256 JWT with `iss: idp-platform`, `aud: ai-gateway`, `sub`,
  `tools`, `jti` and a one-year `exp`. An agent's `sub` is its name. An app's is
  `app:<name>`, so an app can't pass for the agent of the same name.
- **Gateway:** refuses a missing or invalid token with 401, shows and runs only the
  tools in `tools`, and sets `X-Agent-ID` from `sub`. The token itself isn't passed
  on: the MCP server gets the gateway secret instead.
- **MCP servers:** `/mcp` answers 401 without the gateway secret, and 503 if the
  server has none configured. Health, metrics and the contract server's REST API
  stay open.
- **`kagent-controller`** has a token that can list every tool, for the KAgent UI,
  and call none.
- **Who signs:** `bootstrap-ai.sh` for every Agent in `kagent`, and Backstage for
  what it scaffolds. Apps can only get five read-only tools, and Backstage refuses
  the name of an existing agent.

Model calls are unchanged: they carry a LiteLLM key
([ADR-0010](adr-0010-ai-gateway-caller-identity.md)), not this token.

## Alternatives considered

- **An API key per agent.** Easy to revoke, but every scaffolded agent would edit
  the gateway's config, and per-tool rules for API keys aren't documented.
- **Kubernetes service account tokens.** Kubernetes rotates them, but we found no
  support for them in kagent 0.10.

## Operating it

**Add an agent.** Scaffold it from Backstage. Or, to ship it with the platform:

1. Put its manifest in `kubernetes/kagent/<name>-agent.yaml`, in the `kagent`
   namespace, with `headersFrom` naming `<agent>-gateway-token` as the others do.
2. Add `<name>` to `AGENTS_ALL` in `scripts/bootstrap-ai.sh` and the Agent's name to `PLATFORM_AGENTS` in
   `agentToken.ts`, which reserves the name.
3. Run `bootstrap-ai.sh --agents <list>` with the new agent in the list. Platform
   agents missing from the list are removed.

**Change an agent's tools.** Edit `toolNames` and run `bootstrap-ai.sh`. The token
lists the tools, so editing the Agent alone doesn't grant one.

**Get a token for yourself**, for the console's Tool Playground or an editor:

```bash
./scripts/agent-token.sh issue my-laptop catalog_search list_templates
```

**Renew.** `bootstrap-ai.sh` reissues an agent's token when it is over 30 days old,
its tools changed, or its name or signature is wrong, and then restarts
`kagent-controller`, which doesn't notice changed Secrets. Agents lose their tools
if nobody runs it for a year. It doesn't renew app tokens: see below.

**Issue an app token by hand.** Needed for LangGraph apps deployed before this
change, when an app's token expires, and after replacing the key:

```bash
APP=my-app
TOKEN="$(./scripts/agent-token.sh issue "app:$APP" catalog_search get_service_metrics \
  list_deployments list_apps get_app_health)"
kubectl delete secret "$APP-gateway-token" -n services-dev --ignore-not-found
printf 'Bearer %s' "$TOKEN" | kubectl create secret generic "$APP-gateway-token" \
  -n services-dev --from-file=authorization=/dev/stdin
kubectl label secret "$APP-gateway-token" -n services-dev idp.io/gateway-auth=true
```

The label lets `bootstrap-ai.sh --destroy` find it.

Then restart the app. One deployed before this change also needs the current
`src/mcp_tools.py` and the `MCP_GATEWAY_AUTHORIZATION` entry in its Helm values,
both from the `langgraph-agent` template.

**Revoke one token.** Read its `jti`:

```bash
kubectl get secret cost-agent-gateway-token -n kagent -o jsonpath='{.data.authorization}' \
  | base64 -d | cut -d. -f2 \
  | python3 -c 'import base64, json, sys; print(json.loads(base64.urlsafe_b64decode(sys.stdin.read().strip() + "=="))["jti"])'
```

Add a rule under `mcpAuthorization.rules` in `kubernetes/ml-platform/ai-gateway.yaml`
and apply the file:

```yaml
- deny: 'jwt.jti == "<jti>"'
```

If the agent should keep working, delete its Secret and run `bootstrap-ai.sh` for a
new token. Keep the rule until the old token expires.

**Replace the key**, which revokes every token:

```bash
kubectl delete secret agent-token-signing-key -n kagent
./scripts/bootstrap-ai.sh   # with your usual flags
```

This issues new agent tokens and restarts the gateway, the controller and
Backstage. App tokens have to be issued by hand.

**Replace the gateway secret:** delete `mcp-gateway-auth` in `ml-platform` and run
`bootstrap-ai.sh`. The copy in `services-dev` is overwritten.

## Consequences

- On AWS, run `bootstrap-ai.sh` right after deploying this, and again once CI has
  built the new MCP server images. Until the first run agents have no tools. Until
  the new images are out, `/mcp` on the old ones stays open.
- MCP servers in staging and prod refuse every `/mcp` call, because the gateway only
  targets `services-dev`.
- Anyone who can create or edit Agents in `kagent` can use any agent's token,
  because an Agent can name any Secret in its namespace. Treat that right like the
  signing key.
- Agents outside the `kagent` namespace get no tools. `bootstrap-ai.sh` names them.
- Only the platform team can use Backstage's Kubernetes proxy, which acts with
  Backstage's own rights. Everyone else loses pod logs in the Kubernetes tab, and
  sees demo data on the KAgent page.
- An agent scaffolded by Backstage owns its token's Secret, so Kubernetes deletes
  both together. Any other agent's Secret, and an app's, stays when the agent or app
  is deleted. Scaffolding the same name again is refused until the platform team
  deletes it. The `decommission-service` template says when one is left. It deletes an
  agent only if the agent's `idp.io/source-repo` is the service's repo.
- Deleting the Secret doesn't revoke the token. A copy of it works until it expires:
  see "Revoke one token". If the name is used again, such a copy also passes for the
  new agent, so revoke the token first if it may have been copied.
- **The user an agent acts for is still not verified.** `X-Backstage-User` can be
  forged by anything that can call an agent directly.
