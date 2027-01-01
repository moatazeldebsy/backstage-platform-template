#!/usr/bin/env bash
# check-ai-gateway.sh — run the AI Gateway's real config in Docker against a fake
# upstream, and check how it treats model calls, MCP calls, agent tokens and its
# own console.
#
# A wrong setting here doesn't fail kubeconform: the ConfigMap is valid YAML and
# the gateway starts. agentgateway 1.9.0, for example, needs /v1 in every LiteLLM
# baseUrl, and without it each model call is a 502.
#
# Usage:
#   ./scripts/check-ai-gateway.sh [manifest]
#
# Needs Docker, curl, openssl and python3. No cluster.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="${1:-${REPO_ROOT}/kubernetes/ml-platform/ai-gateway.yaml}"

# shellcheck source=agent-token.sh
source "${REPO_ROOT}/scripts/agent-token.sh"

NAME="ai-gateway-check-$$"
WORK="$(mktemp -d)"
cleanup() {
  docker rm -f "${NAME}-gw" "${NAME}-up" >/dev/null 2>&1 || true
  docker network rm "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# The gateway container runs as 65532, like the Deployment.
chmod 755 "$WORK"
mkdir -p "$WORK/config" "$WORK/console" "$WORK/jwks"
python3 - "$MANIFEST" > "$WORK/config/config.yaml" <<'PY'
import sys, textwrap
text = open(sys.argv[1]).read()
print(textwrap.dedent(text.split("  config.yaml: |\n", 1)[1].split("\n---\n", 1)[0]))
PY
IMAGE="$(sed -n 's/^ *image: *\(.*agentgateway:.*\)$/\1/p' "$MANIFEST")"
[[ -n "$IMAGE" ]] || { echo "error: no agentgateway image in $MANIFEST" >&2; exit 1; }
# Same command as bootstrap-ai.sh, so this also checks the hash format.
printf 'admin:%s\n' "$(printf '%s' check-password | openssl passwd -apr1 -stdin)" > "$WORK/console/htpasswd"
cp "${REPO_ROOT}/scripts/testdata/fake-ai-upstream.mjs" "$WORK/"

KEY="$WORK/private.pem"
openssl genrsa -out "$KEY" 2048 2>/dev/null
openssl genrsa -out "$WORK/other.pem" 2048 2>/dev/null
agent_token_jwks "$KEY" > "$WORK/jwks/jwks.json" || { echo "error: could not make a JWKS" >&2; exit 1; }
GATEWAY_SECRET="$(openssl rand -hex 32)"

docker network create "$NAME" >/dev/null

# Every hostname the config names has to resolve. A target that doesn't makes
# `initialize` hang on DNS instead of failing open.
ALIASES=(--network-alias litellm.ml-platform.svc.cluster.local)
# name host port, one line per MCP target.
TARGETS="$(awk '/^mcp:/{f=1} f && $1=="-" && $2=="name:"{n=$3} f && $1=="host:"{h=$2} f && $1=="port:"{print n, h, $2}' "$WORK/config/config.yaml")"
[[ -n "$TARGETS" ]] || { echo "error: no mcp.targets in $MANIFEST" >&2; exit 1; }
PORTS=""
while read -r _ host port; do
  ALIASES+=(--network-alias "$host")
  PORTS+="${port},"
done <<< "$TARGETS"
docker run -d --name "${NAME}-up" --network "$NAME" "${ALIASES[@]}" -e PORTS="${PORTS}4000" \
  -v "$WORK/fake-ai-upstream.mjs:/app/up.mjs:ro" node:22-alpine node /app/up.mjs >/dev/null

docker run -d --name "${NAME}-gw" --network "$NAME" --user 65532:65532 --read-only \
  --tmpfs /data:mode=1777 --tmpfs /gateway-store:mode=1777 \
  -v "$WORK/config:/config:ro" -v "$WORK/console:/secrets/console:ro" -v "$WORK/jwks:/jwks:ro" \
  -e MCP_GATEWAY_TOKEN="$GATEWAY_SECRET" \
  -p 127.0.0.1::3000 -p 127.0.0.1::15001 \
  "$IMAGE" -f /config/config.yaml >/dev/null

# A rejected config makes the container exit, and then it has no ports to read.
sleep 1
if [[ "$(docker inspect -f '{{.State.Running}}' "${NAME}-gw")" != "true" ]]; then
  echo "error: the gateway rejected its config" >&2
  docker logs "${NAME}-gw" 2>&1 | tail -20 >&2
  exit 1
fi

host_port() { docker port "${NAME}-gw" "$1/tcp" 2>/dev/null | head -1 | sed 's/.*://'; }
AGENT="http://127.0.0.1:$(host_port 3000)"
CONSOLE="http://127.0.0.1:$(host_port 15001)"

# Prints the HTTP status, or 000 when nothing answers.
code() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@" || true; }

for _ in $(seq 1 40); do
  [[ "$(code "$AGENT/")" != "000" ]] && break
  sleep 0.5
done
if [[ "$(code "$AGENT/")" == "000" ]]; then
  echo "error: the gateway did not start" >&2
  docker logs "${NAME}-gw" 2>&1 | tail -20 >&2
  exit 1
fi

FAILED=0
want() { # name got want
  if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: got $2, want $3"; FAILED=1; fi
}
contains() { # name text wanted
  if [[ "$2" == *"$3"* ]]; then echo "ok   $1"; else echo "FAIL $1: got ${2:0:200}, want $3"; FAILED=1; fi
}
lacks() { # name text unwanted
  if [[ -n "$2" && "$2" != *"$3"* ]]; then echo "ok   $1"; else echo "FAIL $1: got ${2:0:200}, want no $3"; FAILED=1; fi
}
refused() { # name status
  if [[ "$2" != "200" ]]; then echo "ok   $1"; else echo "FAIL $1: got 200, want anything else"; FAILED=1; fi
}

# What the fake upstream received, one JSON line per request.
upstream_requests() { docker exec "${NAME}-up" wget -qO- http://127.0.0.1:4000/requests; }

# ── Model calls ───────────────────────────────────────────────────────────────
model_call() { # stream? model
  curl -s -m 10 -w '\n%{http_code}' "$AGENT/v1/messages" -H 'content-type: application/json' \
    -H 'x-api-key: sk-caller' -H 'anthropic-version: 2023-06-01' \
    -d "{\"model\":\"$2\",\"max_tokens\":5,\"stream\":$1,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" || true
}
# Every entry has its own baseUrl, so call each one. "*" is the catch-all.
MODELS="$(awk '/^llm:/{f=1} /^mcp:/{f=0} f && $1=="-" && $2=="name:"{print $3}' "$WORK/config/config.yaml" | tr -d '"')"
[[ -n "$MODELS" ]] || { echo "error: no llm.models in $MANIFEST" >&2; exit 1; }
while read -r model; do
  [[ "$model" == "*" ]] && model="unlisted-model"
  want "model-call $model" "$(model_call false "$model" | tail -1)" 200
done <<< "$MODELS"
contains model-stream "$(model_call true unlisted-model)" '"type":"message_stop"'
# ADR-0010: LiteLLM must see the caller's own key.
contains model-call-forwards-key "$(upstream_requests | grep '"path":"/v1/messages"' | head -1)" '"x-api-key":"sk-caller"'

last_call() { upstream_requests | grep "\"path\":\"$1\"" | tail -1; } # path
model_auth() { # base-url [curl args...]
  local base="$1"; shift
  curl -s -m 10 -o /dev/null "$base/v1/messages" -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
    -d '{"model":"claude-haiku-4-5-20251001","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}' "$@" || true
  last_call /v1/messages
}
# A Bearer key works too. The gateway passes it on as x-api-key.
contains model-call-forwards-bearer "$(model_auth "$AGENT" -H 'authorization: Bearer sk-bearer')" '"x-api-key":"sk-bearer"'
# A browser logged in to the console attaches that login to the playground's calls.
playground="$(model_auth "$CONSOLE" -u admin:check-password -H 'x-api-key: sk-playground')"
contains playground-forwards-key "$playground" '"x-api-key":"sk-playground"'
lacks playground-drops-console-login "$playground" 'Basic '
# The scheme name is case-insensitive.
lacks playground-drops-lowercase-login "$(model_auth "$CONSOLE" -H 'x-api-key: sk-playground' \
  -H "authorization: basic $(printf 'admin:check-password' | base64)")" 'basic '

# ── MCP ───────────────────────────────────────────────────────────────────────
# A token with some claims replaced (null drops one), signed with the given key
# but still naming the gateway's.
token_with() { # private.pem claims-json
  local unsigned
  unsigned="$(python3 -c '
import base64, json, sys
header, claims, _ = sys.argv[1].split(".")
claims = json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))
claims.update(json.loads(sys.argv[2]))
claims = json.dumps({k: v for k, v in claims.items() if v is not None}).encode()
print(header + "." + base64.urlsafe_b64encode(claims).decode().rstrip("="))
' "$(agent_token_sign "$KEY" reader-agent '["allowed_tool"]')" "$2")"
  printf '%s.%s' "$unsigned" "$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$1" | _agent_token_b64url)"
}
READER="$(agent_token_sign "$KEY" reader-agent '["allowed_tool"]')"
OTHER="$(agent_token_sign "$KEY" other-agent '["forbidden_tool"]')"
CONTROLLER="$(agent_token_sign "$KEY" kagent-controller '[]')"
NO_TOOLS="$(token_with "$KEY" '{"tools":null}')"

INITIALIZE='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
LIST='{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
mcp() { # base-url body [curl args...]
  local base="$1" body="$2"; shift 2
  curl -s -m 10 "$base/mcp" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -d "$body" "$@" || true
}
mcp_status() { mcp "$1" "$INITIALIZE" -o /dev/null -w '%{http_code}' "${@:2}"; } # base-url [curl args...]
mcp_session() { # base-url token
  mcp "$1" "$INITIALIZE" -H "authorization: Bearer $2" -D - -o /dev/null \
    | tr -d '\r' | awk 'tolower($1)=="mcp-session-id:"{print $2}'
}
mcp_as() { # base-url token body [curl args...]
  local base="$1" token="$2" body="$3"; shift 3
  mcp "$base" "$body" -H "authorization: Bearer $token" -H "mcp-session-id: $(mcp_session "$base" "$token")" "$@"
}
call() { printf '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"%s","arguments":{}}}' "$1"; } # tool

want mcp-no-token "$(mcp_status "$AGENT")" 401
want mcp-wrong-key "$(mcp_status "$AGENT" -H "authorization: Bearer $(token_with "$WORK/other.pem" '{}')")" 401
want mcp-expired "$(mcp_status "$AGENT" -H "authorization: Bearer $(token_with "$KEY" '{"exp":1700000000}')")" 401
want mcp-wrong-audience "$(mcp_status "$AGENT" -H "authorization: Bearer $(token_with "$KEY" '{"aud":"other"}')")" 401
want mcp-wrong-issuer "$(mcp_status "$AGENT" -H "authorization: Bearer $(token_with "$KEY" '{"iss":"other"}')")" 401
# The gateway's own secret is for the MCP servers, not for callers.
want mcp-gateway-secret-is-no-token "$(mcp_status "$AGENT" -H "authorization: Bearer $GATEWAY_SECRET")" 401

list="$(mcp_as "$AGENT" "$READER" "$LIST")"
contains mcp-lists-own-tool "$list" '"allowed_tool"'
lacks mcp-hides-other-tool "$list" forbidden_tool
contains mcp-runs-own-tool "$(mcp_as "$AGENT" "$READER" "$(call allowed_tool)" -H 'x-agent-id: admin')" 'ran allowed_tool'
# What the MCP server saw of that call.
upstream="$(upstream_requests | grep '"tool":"allowed_tool"' | tail -1)"
contains mcp-agent-id-from-token "$upstream" '"x-agent-id":"reader-agent"'
contains mcp-sends-gateway-secret "$upstream" "\"authorization\":\"Bearer $GATEWAY_SECRET\""

contains mcp-refuses-other-tool "$(mcp_as "$AGENT" "$READER" "$(call forbidden_tool)")" '"error"'
# In a session opened by an agent that may use the tool.
lacks mcp-refuses-tool-in-other-session "$(mcp "$AGENT" "$(call forbidden_tool)" -H "authorization: Bearer $READER" \
  -H "mcp-session-id: $(mcp_session "$AGENT" "$OTHER")")" 'ran '
contains mcp-no-tools-claim-runs-nothing "$(mcp_as "$AGENT" "$NO_TOOLS" "$(call forbidden_tool)")" '"error"'
contains mcp-no-tools-claim-lists-nothing "$(mcp_as "$AGENT" "$NO_TOOLS" "$LIST")" '"tools":[]'
# `in` also matches inside a string and the keys of a map.
for shape in 'string "allowed_tool forbidden_tool"' 'map {"allowed_tool":true,"forbidden_tool":true}'; do
  kind="${shape%% *}"
  token="$(token_with "$KEY" "{\"tools\":${shape#* }}")"
  contains "mcp-tools-not-a-list-lists-nothing $kind" "$(mcp_as "$AGENT" "$token" "$LIST")" '"tools":[]'
  contains "mcp-tools-not-a-list-runs-nothing $kind" "$(mcp_as "$AGENT" "$token" "$(call forbidden_tool)")" '"error"'
done
list="$(mcp_as "$AGENT" "$CONTROLLER" "$LIST")"
contains mcp-controller-lists-all "$list" '"allowed_tool"'
contains mcp-controller-lists-all "$list" '"forbidden_tool"'
contains mcp-controller-runs-nothing "$(mcp_as "$AGENT" "$CONTROLLER" "$(call forbidden_tool)")" '"error"'
want mcp-refused-calls-stay-here "$(upstream_requests | grep -c '"tool":"forbidden_tool"' || true)" 0

# The console's Tool Playground calls /mcp on the console's port, with the login
# or with a token pasted into it.
want playground-mcp-login-is-no-token "$(mcp_status "$CONSOLE" -u admin:check-password)" 401
list="$(mcp_as "$CONSOLE" "$READER" "$LIST")"
contains playground-mcp-token "$list" '"allowed_tool"'
lacks playground-mcp-hides-other-tool "$list" forbidden_tool
want mcp-cors-preflight "$(code -X OPTIONS "$AGENT/mcp" -H 'origin: http://ai-gateway.idp.local' \
  -H 'access-control-request-method: POST' -H 'access-control-request-headers: authorization')" 200

# Every MCP request upstream carries the gateway's secret, so never an agent's
# token or the console's login. Model calls never carry it.
want mcp-only-gateway-secret-upstream "$(upstream_requests | grep '"path":"/mcp"' | grep -vcF "\"authorization\":\"Bearer $GATEWAY_SECRET\"" || true)" 0
# And every target got one: a session opens on all of them.
while read -r name _ port; do
  contains "sends-gateway-secret $name" "$(upstream_requests | grep "\"port\":$port,\"path\":\"/mcp\"" | tail -1)" \
    "\"authorization\":\"Bearer $GATEWAY_SECRET\""
done <<< "$TARGETS"
lacks model-calls-lack-gateway-secret "$(upstream_requests | grep '"path":"/v1/messages"')" "$GATEWAY_SECRET"

# The secret only helps if each server asks for it.
for server in idp qa contract github argocd cost incident security; do
  mounts="$(grep -E "^ *app\.[a-z]+\('/mcp'" "${REPO_ROOT}/services/${server}-mcp-server/src/index.ts" || true)"
  want "requires-gateway-secret $server" "${mounts%%, express.json()*}" "app.post('/mcp', requireGateway"
done

# ── Console ───────────────────────────────────────────────────────────────────
# Its API can change the gateway's config (storage.mode: hybrid), so agents must
# not reach it on their own port, and nobody without the login.
refused console-not-on-agent-port "$(code "$AGENT/ui/")"
refused console-api-not-on-agent-port "$(code "$AGENT/api/config/resources")"
want console-needs-login "$(code "$CONSOLE/api/config/resources")" 401
want console-login "$(code -u admin:check-password "$CONSOLE/api/config/resources")" 200
want console-write-needs-login "$(code -X PUT -H 'content-type: application/json' -d '{"value":{}}' "$CONSOLE/api/config/resources/llm.model")" 401
want admin-is-local "$(docker exec "${NAME}-up" node -e "
fetch('http://${NAME}-gw:15000/config_dump').then(r => console.log(r.status), e => console.log(e.cause?.code))")" ECONNREFUSED

exit "$FAILED"
