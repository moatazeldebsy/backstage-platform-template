#!/usr/bin/env bash
# agent-token.test.sh — tests for scripts/agent-token.sh. No cluster: `issue`
# runs against a fake kubectl.
#
# Usage:
#   bash scripts/tests/agent-token.test.sh
#
# Needs openssl and python3.
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/agent-token.sh"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-token-test.XXXXXX")"
# bash 3.2 can exit 0 from a `set -e` failure once there is an EXIT trap, so only
# reaching the end of the file counts.
FINISHED=
trap 'rm -rf "$WORK"; [[ -n "$FINISHED" ]] || exit 1' EXIT

# shellcheck source=../agent-token.sh
source "$SCRIPT"

FAILED=0
ok() { echo "ok   $1"; }
fail() { echo "FAIL $1"; FAILED=1; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else fail "$name"; fi; }
refuses() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then fail "$name"; else ok "$name"; fi; }

# In a clean shell: this one already has `set -euo pipefail`, which would hide it.
check source-changes-nothing "$BASH" -c '
  before="$(set +o; shopt -p; trap)"
  out="$(source "$1" 2>&1)" && [[ -z "$out" ]] || exit 1
  source "$1"
  [[ "$(set +o; shopt -p; trap)" == "$before" ]]' _ "$SCRIPT"

KEY="$WORK/private.pem"
openssl genrsa -out "$KEY" 2048 2>/dev/null
openssl rsa -in "$KEY" -pubout -out "$WORK/public.pem" 2>/dev/null
openssl rsa -in "$KEY" -pubout -outform DER -out "$WORK/public.der" 2>/dev/null
MODULUS="$(openssl rsa -in "$KEY" -noout -modulus)"
KID="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest()[:16])' "$WORK/public.der")"

# A tool name that breaks naive JSON quoting.
TOOLS='["b_tool", "a_tool", "q\"uo\\te"]'

# Checks the signature and the claims of a token.
verify() { # jwt sub tools-json
  python3 - "$1" "$WORK" <<'PY' || return 1
import base64, sys
jwt, work = sys.argv[1:3]
assert "=" not in jwt
signed, sig = jwt.rsplit(".", 1)
open(work + "/signed", "w").write(signed)
open(work + "/sig", "wb").write(base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)))
PY
  openssl dgst -sha256 -verify "$WORK/public.pem" -signature "$WORK/sig" "$WORK/signed" >/dev/null || return 1
  python3 - "$1" "$2" "$3" "$KID" <<'PY'
import base64, json, sys, time
jwt, sub, tools, kid = sys.argv[1:]
header, claims = (json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
                  for p in jwt.split(".")[:2])
assert header == {"alg": "RS256", "typ": "JWT", "kid": kid}, header
assert set(claims) == {"iss", "aud", "sub", "tools", "jti", "iat", "exp"}, claims
assert claims["iss"] == "idp-platform" and claims["aud"] == "ai-gateway", claims
assert claims["sub"] == sub and claims["tools"] == json.loads(tools), claims
assert claims["jti"] and abs(claims["iat"] - time.time()) < 60, claims
assert claims["exp"] - claims["iat"] == 365 * 24 * 3600, claims
PY
}

TOKEN="$(agent_token_sign "$KEY" cost-agent "$TOOLS")"
check sign verify "$TOKEN" cost-agent "$TOOLS"
check sign-no-tools verify "$(agent_token_sign "$KEY" kagent-controller '[]')" kagent-controller '[]'
check sign-escapes-name verify "$(agent_token_sign "$KEY" 'a"b\c' '[]')" 'a"b\c' '[]'
refuses sign-rejects-non-list agent_token_sign "$KEY" x '"a_tool"'
refuses sign-rejects-bad-json agent_token_sign "$KEY" x '[a_tool'
refuses sign-fails-without-key agent_token_sign "$WORK/missing.pem" x '[]'
refuses jwks-fails-without-key agent_token_jwks "$WORK/missing.pem"

jwks_matches() {
  python3 - "$(agent_token_jwks "$KEY")" "$KID" "$MODULUS" <<'PY'
import base64, json, sys
jwks, kid, modulus = sys.argv[1:]
(key,) = json.loads(jwks)["keys"]
num = lambda s: int.from_bytes(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)), "big")
assert "=" not in key["n"] + key["e"]
assert num(key.pop("n")) == int(modulus.split("=")[1], 16)
assert num(key.pop("e")) == 65537
assert key == {"kty": "RSA", "kid": kid, "alg": "RS256", "use": "sig"}, key
PY
}
check jwks jwks_matches

# The same token with its iat moved back (forward, if negative), signed again.
aged_seconds() { # seconds
  local unsigned
  unsigned="$(python3 - "$TOKEN" "$1" <<'PY'
import base64, json, sys
header, body, _ = sys.argv[1].split(".")
claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
claims["iat"] -= int(sys.argv[2])
print(header + "." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("="))
PY
)"
  printf '%s.%s' "$unsigned" "$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$KEY" | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
}
aged() { aged_seconds $(($1 * 24 * 3600)); } # days
openssl genrsa -out "$WORK/other.pem" 2048 2>/dev/null
stale() { agent_token_stale "$1" cost-agent "${2:-$TOOLS}" "${3:-$KEY}"; } # jwt [tools-json [private.pem]]
refuses stale-fresh stale "$TOKEN"
refuses stale-tools-reordered stale "$TOKEN" '["q\"uo\\te", "a_tool", "b_tool"]'
refuses stale-29-days stale "$(aged 29)"
check stale-31-days stale "$(aged 31)"
check stale-tools-changed stale "$TOKEN" '["a_tool", "b_tool"]'
check stale-other-key stale "$TOKEN" "$TOOLS" "$WORK/other.pem"
check stale-missing-key stale "$TOKEN" "$TOOLS" "$WORK/missing.pem"
check stale-empty stale ""
check stale-garbage stale not.a.jwt
check stale-no-signature stale "${TOKEN%.*}"
check stale-empty-signature stale "${TOKEN%.*}."
check stale-extra-part stale "$TOKEN.x"
refuses stale-clock-skew stale "$(aged_seconds -30)"
check stale-future-iat stale "$(aged -1)"
# Anyone can read the kid and make up the rest.
OTHER="$(agent_token_sign "$WORK/other.pem" cost-agent "$TOOLS")"
check stale-forged-signature stale "${TOKEN%.*}.${OTHER##*.}"
check stale-other-name stale "$(agent_token_sign "$KEY" app:cost-agent "$TOOLS")"

# A python3 that dies, or says nothing, must not read as fresh.
stale_with_python() { # exit-status
  mkdir -p "$WORK/python-$1"
  printf '#!/bin/sh\nexit %s\n' "$1" > "$WORK/python-$1/python3"
  chmod +x "$WORK/python-$1/python3"
  (PATH="$WORK/python-$1:$PATH"; stale "$TOKEN")
}
for status in 127 137 0; do
  check "stale-python-exits-$status" stale_with_python "$status"
done

# ── The issue command ─────────────────────────────────────────────────────────
mkdir "$WORK/bin" "$WORK/tmp"
cat > "$WORK/bin/kubectl" <<'SH'
#!/bin/sh
[ "$*" = "get secret agent-token-signing-key -n kagent -o jsonpath={.data.private\.pem}" ] || exit 1
[ -n "$FAKE_KEY" ] || { echo 'Error from server (NotFound)' >&2; exit 1; }
openssl base64 -A -in "$FAKE_KEY"
SH
chmod +x "$WORK/bin/kubectl"
issue() { # key-file [args...]
  local key="$1"; shift
  FAKE_KEY="$key" PATH="$WORK/bin:$PATH" TMPDIR="$WORK/tmp" "$BASH" "$SCRIPT" "$@"
}
no_temp_files() { [[ -z "$(ls -A "$WORK/tmp")" ]]; }

check issue verify "$(issue "$KEY" issue me a_tool 'q"uo\te')" me '["a_tool", "q\"uo\\te"]'
check issue-removes-key no_temp_files
refuses issue-without-secret issue "" issue me a_tool
printf 'not a key\n' > "$WORK/bad.pem"
refuses issue-with-bad-key issue "$WORK/bad.pem" issue me a_tool
check issue-failure-removes-key no_temp_files
refuses issue-without-tools issue "$KEY" issue me
refuses issue-unknown-command issue "$KEY" revoke me a_tool

FINISHED=1
exit "$FAILED"
