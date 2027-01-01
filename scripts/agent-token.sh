#!/usr/bin/env bash
# agent-token.sh — the signed tokens agents show the AI Gateway.
#
# Source it for the functions (bootstrap-ai.sh, check-ai-gateway.sh), or run it
# to get a token for yourself, for the Tool Playground or an editor.
#
# Usage:
#   ./scripts/agent-token.sh issue <name> <tool>...
#
# Needs openssl and python3. `issue` also needs kubectl and the cluster that
# holds the signing key.
#
# Sourcing it runs nothing and leaves the caller's shell options alone.

_agent_token_b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# kid: the first 16 hex characters of the public key's SHA-256.
_agent_token_kid() { # private.pem
  openssl pkey -in "$1" -pubout -outform DER | python3 -c '
import hashlib, sys
der = sys.stdin.buffer.read()
if not der:
    sys.exit(1)
print(hashlib.sha256(der).hexdigest()[:16])'
}

# Prints a JWT for the agent <name>, allowed the tools in <tools-json>.
agent_token_sign() { # private.pem name tools-json
  local kid unsigned sig
  kid="$(_agent_token_kid "$1")" || return 1
  unsigned="$(python3 -c '
import base64, json, sys, time, uuid
kid, name, tools = sys.argv[1:]
tools = json.loads(tools)
if not isinstance(tools, list) or not all(isinstance(t, str) for t in tools):
    sys.exit("error: tools must be a JSON list of names")
now = int(time.time())
header = {"alg": "RS256", "typ": "JWT", "kid": kid}
claims = {"iss": "idp-platform", "aud": "ai-gateway", "sub": name, "tools": tools,
          "jti": str(uuid.uuid4()), "iat": now, "exp": now + 365 * 24 * 3600}
print(".".join(base64.urlsafe_b64encode(json.dumps(p, separators=(",", ":")).encode())
               .decode().rstrip("=") for p in (header, claims)))
' "$kid" "$2" "$3")" || return 1
  sig="$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$1" | _agent_token_b64url)" || return 1
  [[ -n "$sig" ]] || return 1
  printf '%s.%s\n' "$unsigned" "$sig"
}

# Prints the JWKS the gateway verifies tokens with.
agent_token_jwks() { # private.pem
  local kid
  kid="$(_agent_token_kid "$1")" || return 1
  openssl pkey -in "$1" -pubout | openssl rsa -pubin -noout -modulus -text | python3 -c '
import base64, json, re, sys
text = sys.stdin.read()
def b64(n):
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")
n = int(re.search(r"^Modulus=([0-9A-F]+)$", text, re.M).group(1), 16)
e = int(re.search(r"Exponent: (\d+)", text).group(1))
print(json.dumps({"keys": [{"kty": "RSA", "kid": sys.argv[1], "alg": "RS256",
                            "use": "sig", "n": b64(n), "e": b64(e)}]}))
' "$kid"
}

# Succeeds if the token must be reissued: older than 30 days or dated ahead, for
# another name, with other tools, not signed with this key, or unreadable. RS256
# always gives the same signature, so signing again verifies it. Only a "fresh"
# answer counts as fresh, so an openssl or python3 that dies means reissue.
agent_token_stale() { # jwt name tools-json private.pem
  local unsigned="${1%.*}" sig verdict
  sig="$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$4" 2>/dev/null | _agent_token_b64url)" || return 0
  [[ -n "$sig" && "$1" == "${unsigned}.${sig}" ]] || return 0
  verdict="$(printf '%s' "$unsigned" | python3 -c '
import base64, json, sys, time
_, claims = sys.stdin.read().split(".")
claims = json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))
if (claims["sub"] == sys.argv[1]
        and sorted(claims["tools"]) == sorted(json.loads(sys.argv[2]))
        and -60 <= time.time() - claims["iat"] <= 30 * 24 * 3600):
    print("fresh")
' "$2" "$3" 2>/dev/null)" || return 0
  [[ "$verdict" != "fresh" ]]
}

# ── Command ───────────────────────────────────────────────────────────────────
# Every failure exits explicitly: with an EXIT trap, bash 3.2 can turn a `set -e`
# failure into exit 0.
_agent_token_main() {
  if [[ $# -lt 3 || "$1" != "issue" ]]; then
    echo "usage: $0 issue <name> <tool>..." >&2
    exit 2
  fi
  local name="$2" tools
  shift 2
  tools="$(python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@")" || exit 1

  # Global, so the trap can still see it.
  AGENT_TOKEN_KEY_FILE="$(mktemp "${TMPDIR:-/tmp}/agent-token.XXXXXX")" || exit 1
  trap 'rm -f "$AGENT_TOKEN_KEY_FILE"' EXIT
  kubectl get secret agent-token-signing-key -n kagent -o 'jsonpath={.data.private\.pem}' \
    | openssl base64 -d -A > "$AGENT_TOKEN_KEY_FILE" \
    && [[ -s "$AGENT_TOKEN_KEY_FILE" ]] \
    || { echo "error: no signing key in Secret kagent/agent-token-signing-key (run bootstrap-ai.sh)" >&2; exit 1; }
  agent_token_sign "$AGENT_TOKEN_KEY_FILE" "$name" "$tools" || exit 1
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  _agent_token_main "$@"
fi
