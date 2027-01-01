#!/usr/bin/env bash
# gateway-secret.test.sh — tests for how bootstrap-ai.sh keeps the Secret
# mcp-gateway-auth and the agents' tokens. No cluster: the functions are taken
# out of the script and run against a fake kubectl.
#
# Usage:
#   bash scripts/tests/gateway-secret.test.sh
#
# Needs openssl and python3.
set -euo pipefail

SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/gateway-secret-test.XXXXXX")"
# As in agent-token.test.sh: only reaching the end of the file counts.
FINISHED=
trap 'rm -rf "$WORK"; [[ -n "$FINISHED" ]] || exit 1' EXIT

# shellcheck source=../agent-token.sh
source "$SCRIPTS/agent-token.sh"
for fn in _secret_value _put_secret _mark_restart _ensure_gateway_secret _ensure_agent_token; do
  body="$(sed -n "/^${fn}() {/,/^}/p" "$SCRIPTS/bootstrap-ai.sh")"
  [[ -n "$body" ]] || { echo "no function ${fn} in bootstrap-ai.sh"; exit 1; }
  eval "$body"
done
_GATEWAY_TARGETS="idp qa"
info() { :; }
check() { :; }
warn() { :; }

FAILED=0
expect() { local name="$1"; shift; if "$@"; then echo "ok   $name"; else echo "FAIL $name"; FAILED=1; fi; }

# Keeps each Secret as a file of its base64 value, and logs every write. A Secret
# with a .immutable file fails like the real kubectl, patch and all.
mkdir "$WORK/bin"
cat > "$WORK/bin/kubectl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  "get secret") cat "$STATE/$5.$3" 2>/dev/null || true ;;
  "get deployment") echo "deployment.apps/$3" ;;
  "annotate deployment") echo "mark $5/$3" >> "$STATE/log" ;;
  "create secret") echo "$6.$4 $(openssl base64 -A)" ;;
  "label --local") cat ;;
  "apply -f")
    read -r file value
    if [[ -e "$STATE/$file.immutable" ]]; then
      printf 'Error from server (Invalid): error when applying patch:\n{"data":{"k":"%s"}}\nfor: "STDIN": data: field is immutable when `immutable` is set\n' "$value" >&2
      exit 1
    fi
    [[ "${FAIL_ON:-}" != "$file" ]] || { echo "connection refused" >&2; exit 1; }
    printf '%s' "$value" > "$STATE/$file"
    echo "write $file" >> "$STATE/log" ;;
  *) echo "unexpected: kubectl $*" >&2; exit 1 ;;
esac
SH
chmod +x "$WORK/bin/kubectl"
export PATH="$WORK/bin:$PATH"

new_state() { STATE="$(mktemp -d "$WORK/state.XXXXXX")"; export STATE; : > "$STATE/log"; }
plant() { printf '%s' "$2" | openssl base64 -A > "$STATE/$1"; } # ns.name value
value() { openssl base64 -d -A < "$STATE/$1"; }
logged() { [[ "$(cat "$STATE/log")" == "$1" ]]; }
ML=ml-platform.mcp-gateway-auth
DEV=services-dev.mcp-gateway-auth
ALL_WRITES="mark ml-platform/ai-gateway
write $ML
mark services-dev/idp-mcp-server
mark services-dev/qa-mcp-server
write $DEV"
DEV_WRITES="mark services-dev/idp-mcp-server
mark services-dev/qa-mcp-server
write $DEV"

# ── mcp-gateway-auth ──────────────────────────────────────────────────────────
# Backstage may create Secrets in services-dev, so a value there proves nothing.
new_state
plant "$DEV" planted
_ensure_gateway_secret
same_new_value() { [[ "$(value "$ML")" =~ ^[0-9a-f]{64}$ && "$(value "$DEV")" == "$(value "$ML")" ]]; }
expect planted-secret-is-replaced same_new_value
expect planted-secret-restarts-all logged "$ALL_WRITES"

: > "$STATE/log"
_ensure_gateway_secret
expect rerun-changes-nothing logged ""

new_state
plant "$ML" ours
plant "$DEV" planted
_ensure_gateway_secret
expect ml-platform-wins [ "$(value "$DEV")" = ours ]
expect ml-platform-wins-restarts-servers logged "$DEV_WRITES"

# Stops after the first Secret; the next run does the rest with the same value.
new_state
plant "$DEV" planted
stops() { ! FAIL_ON="$DEV" _ensure_gateway_secret 2>/dev/null; }
expect interrupted-run-fails stops
first="$(value "$ML")"
: > "$STATE/log"
_ensure_gateway_secret
expect interrupted-run-recovers [ "$(value "$ML")/$(value "$DEV")" = "$first/$first" ]
expect interrupted-run-restarts-servers logged "$DEV_WRITES"

new_state
plant "$ML" ours
plant "$DEV" planted
touch "$STATE/$DEV.immutable"
if _ensure_gateway_secret 2> "$WORK/err"; then status=0; else status=$?; fi
expect immutable-secret-fails [ "$status" != 0 ]
expect immutable-secret-names-the-fix grep -q 'kubectl delete secret mcp-gateway-auth -n services-dev' "$WORK/err"
hides_value() { ! grep -q "$(printf ours | openssl base64 -A)" "$WORK/err"; }
expect immutable-secret-hides-the-value hides_value

# ── <agent>-gateway-token ─────────────────────────────────────────────────────
_AGENT_KEY_FILE="$WORK/private.pem"
openssl genrsa -out "$_AGENT_KEY_FILE" 2048 2>/dev/null
SECRET=kagent.cost-agent-gateway-token
ISSUED="mark kagent/kagent-controller
write $SECRET"
new_state
_ensure_agent_token cost-agent '["a_tool"]'
expect token-is-issued logged "$ISSUED"
: > "$STATE/log"
_ensure_agent_token cost-agent '["a_tool"]'
expect valid-token-is-kept logged ""

planted="$(value "$SECRET")"
plant "$SECRET" "${planted%.*}.AAAA"
_ensure_agent_token cost-agent '["a_tool"]'
expect forged-token-is-replaced logged "$ISSUED"

: > "$STATE/log"
plant "$SECRET" "Bearer $(agent_token_sign "$_AGENT_KEY_FILE" app:cost-agent '["a_tool"]')"
_ensure_agent_token cost-agent '["a_tool"]'
expect token-of-another-is-replaced logged "$ISSUED"

FINISHED=1
exit "$FAILED"
