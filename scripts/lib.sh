#!/usr/bin/env bash
# lib.sh — Shared helpers for IDP bootstrap scripts.
# Source this file; do not execute it directly.
[[ -n "${_IDP_LIB_LOADED:-}" ]] && return 0
_IDP_LIB_LOADED=1

# ── Shared helm --wait timeouts ──────────────────────────────────────────────
# Use these instead of hand-rolled --timeout values so a slow Docker pull on a
# cold cluster doesn't silently trip the helm default (5m).
HELM_WAIT_SHORT="${HELM_WAIT_SHORT:-5m}"
HELM_WAIT_MED="${HELM_WAIT_MED:-10m}"
HELM_WAIT_LONG="${HELM_WAIT_LONG:-15m}"
# Extra-long tier for charts whose FIRST install legitimately outlasts LONG.
# Langfuse is the case that forced it: the chart pulls Postgres, ClickHouse,
# Valkey and MinIO at once, and on a slow link the pods are still healthily
# pulling well past 15m, so a shorter budget fails a release that is fine.
HELM_WAIT_XL="${HELM_WAIT_XL:-25m}"

BOLD='\033[1m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
RED='\033[0;31m'
RESET='\033[0m'

log()   { echo -e "[$(date +%T)] $*"; }
warn()  { echo -e "[$(date +%T)] ${YELLOW}WARN${RESET}  $*"; }
err()   { echo -e "[$(date +%T)] ${RED}ERROR${RESET} $*" >&2; exit 1; }
step()  { echo -e "\n${BOLD}▶ $*${RESET}"; }
check() { echo -e "[$(date +%T)] ${GREEN}✓${RESET} $*"; }

# ── Step timing ──────────────────────────────────────────────────────────────
# Per-step wall-clock timing so "the bootstrap is slow" can be answered with
# data instead of a guess. Parallel arrays rather than an associative array:
# lib.sh targets Bash 3.2 (macOS default), which has neither `declare -A` nor
# `${EPOCHREALTIME}`.
#
# Usage:
#   timer_start "KAgent"
#   ...work...
#   timer_end   "KAgent"
# and once, near the top of a script:
#   timer_enable_summary        # installs the EXIT trap
#
# Set IDP_TIMING=0 to silence both the per-step lines and the summary.
_TIMER_LABELS=()
_TIMER_SECONDS=()
_TIMER_ACTIVE_LABEL=""
_TIMER_ACTIVE_START=""
_TIMER_RUN_START="$(date +%s)"

timer_start() {
  [[ "${IDP_TIMING:-1}" == "1" ]] || return 0
  _TIMER_ACTIVE_LABEL="$1"
  _TIMER_ACTIVE_START="$(date +%s)"
}

# Records elapsed time for $1 and prints it. Tolerates a missing/mismatched
# timer_start (e.g. a step that exited early) instead of emitting a bogus
# duration measured from some unrelated earlier step.
timer_end() {
  [[ "${IDP_TIMING:-1}" == "1" ]] || return 0
  local label="$1" elapsed
  if [[ -z "$_TIMER_ACTIVE_START" || "$_TIMER_ACTIVE_LABEL" != "$label" ]]; then
    _TIMER_ACTIVE_LABEL=""; _TIMER_ACTIVE_START=""
    return 0
  fi
  elapsed=$(( $(date +%s) - _TIMER_ACTIVE_START ))
  _TIMER_LABELS+=("$label")
  _TIMER_SECONDS+=("$elapsed")
  _TIMER_ACTIVE_LABEL=""; _TIMER_ACTIVE_START=""
  echo -e "[$(date +%T)] ${CYAN}⏱${RESET}  ${label}: $(_fmt_duration "$elapsed")"
}

_fmt_duration() {
  local s="$1"
  if (( s < 60 )); then printf '%ds' "$s"; else printf '%dm%02ds' $(( s / 60 )) $(( s % 60 )); fi
}

# Slowest-first table plus total wall time. Safe to call with no recorded
# steps (prints nothing), so the EXIT trap is harmless on an early failure.
timer_summary() {
  [[ "${IDP_TIMING:-1}" == "1" ]] || return 0
  (( ${#_TIMER_LABELS[@]} > 0 )) || return 0
  local i total
  total=$(( $(date +%s) - _TIMER_RUN_START ))
  echo ""
  echo -e "${BOLD}▶ Step timings (slowest first)${RESET}"
  for (( i = 0; i < ${#_TIMER_LABELS[@]}; i++ )); do
    printf '%s\t%s\n' "${_TIMER_SECONDS[$i]}" "${_TIMER_LABELS[$i]}"
  done | sort -rn | while IFS=$'\t' read -r secs label; do
    printf '  %-46s %s\n' "$label" "$(_fmt_duration "$secs")"
  done
  printf '  %-46s %s\n' "TOTAL (wall clock)" "$(_fmt_duration "$total")"
  echo ""
}

# Print the summary on exit, including on failure — the timings for the steps
# that DID complete are exactly what you want when a run dies partway through.
# Chains onto any EXIT trap the caller already installed.
timer_enable_summary() {
  [[ "${IDP_TIMING:-1}" == "1" ]] || return 0
  local existing
  existing="$(trap -p EXIT | sed -n "s/^trap -- '\(.*\)' EXIT$/\1/p")"
  if [[ -n "$existing" ]]; then
    # shellcheck disable=SC2064
    trap "${existing}; timer_summary" EXIT
  else
    trap 'timer_summary' EXIT
  fi
}

# GNU vs BSD sed differ in how `-i` takes its backup suffix. Detect once per
# shell rather than per call: `sed --version 2>&1 | grep -q GNU` is two forked
# processes, and _sed paid that on *every* invocation — three processes per file
# in the personalisation pass, which is the bulk of its cost.
_SED_FLAVOR="${_SED_FLAVOR:-}"
_sed_flavor_init() {
  [[ -n "${_SED_FLAVOR:-}" ]] && return 0
  if sed --version 2>&1 | grep -q GNU; then
    _SED_FLAVOR=gnu
  else
    _SED_FLAVOR=bsd
  fi
}

_sed() {
  _sed_flavor_init
  if [[ "$_SED_FLAVOR" == gnu ]]; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

_upsert_env() {
  local file="$1" key="$2" val="$3"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    _sed "s|^${key}=.*|${key}=${val}|" "$file"
  else
    echo "${key}=${val}" >> "$file"
  fi
}

# Mint a non-expiring API token for an apiKey-only ArgoCD account
# (`accounts.<name>: apiKey` in the ArgoCD Helm values). The admin password is
# only used to get a short-lived session to mint with; the token that comes
# back belongs to <account> and carries that account's RBAC role.
#
# Retries because the ingress can answer 404/502 for a while after
# `helm --wait` returns. Prints the token on stdout and nothing else, so it is
# safe to capture; returns 1 with no output on failure.
# Usage: mint_argocd_account_token <account> [base_url] [attempts]
mint_argocd_account_token() {
  local account="$1" base_url="${2:-http://argocd.idp.local}" attempts="${3:-12}"
  local pass admin token i
  pass=$(kubectl -n argocd get secret argocd-initial-admin-secret \
    -o jsonpath='{.data.password}' 2>/dev/null | base64 -d 2>/dev/null || true)
  [[ -z "$pass" ]] && return 1

  for ((i = 1; i <= attempts; i++)); do
    admin=$(curl -sk --max-time 10 -X POST "${base_url}/api/v1/session" \
      -H 'Content-Type: application/json' \
      -d "{\"username\":\"admin\",\"password\":\"${pass}\"}" 2>/dev/null \
      | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    if [[ -n "$admin" ]]; then
      token=$(curl -sk --max-time 10 -X POST "${base_url}/api/v1/account/${account}/token" \
        -H "Authorization: Bearer ${admin}" -H 'Content-Type: application/json' -d '{}' 2>/dev/null \
        | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
      if [[ -n "$token" ]]; then
        echo "$token"
        return 0
      fi
    fi
    (( i < attempts )) && sleep 5
  done
  return 1
}

# Make sure local/backstage/.env holds a working ARGOCD_AUTH_TOKEN for the
# Backstage proxy. Keeps the current one if it still works and belongs to the
# `backstage` account; otherwise mints a new one. Never writes an empty value:
# on failure it warns and leaves the file alone, so a transient ArgoCD outage
# can't wipe out a good token.
#
# The token is for the `backstage` account rather than an admin login session
# because a session JWT expires after 24h, which left the ArgoCD page showing
# demo data a day after every bootstrap.
# Usage: ensure_backstage_argocd_token <env_file> [base_url]
ensure_backstage_argocd_token() {
  local env_file="$1" base_url="${2:-http://argocd.idp.local}" current sub new
  current=$(grep -E '^ARGOCD_AUTH_TOKEN=' "$env_file" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  if [[ -n "$current" ]]; then
    sub=$(python3 -c '
import base64, json, sys
try:
    p = sys.argv[1].split(".")[1]
    print(json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))).get("sub", ""))
except Exception:
    pass
' "$current" 2>/dev/null || true)
    if [[ "$sub" == backstage* ]] && curl -sfk -o /dev/null --max-time 10 \
        -H "Authorization: Bearer ${current}" "${base_url}/api/v1/applications"; then
      log "  ArgoCD token for Backstage is still valid — keeping it"
      return 0
    fi
  fi

  if new=$(mint_argocd_account_token backstage "$base_url"); then
    _upsert_env "$env_file" ARGOCD_AUTH_TOKEN "$new"
    log "  ArgoCD token for the 'backstage' account written to ${env_file#"${ROOT_DIR:-}/"} (ARGOCD_AUTH_TOKEN, no expiry)"
    return 0
  fi
  warn "Could not mint an ArgoCD token for Backstage — the ArgoCD page will show demo data. Re-run: ./scripts/bootstrap-local.sh --install-argocd"
  return 1
}

# Source .idp-config.env (the single-source-of-truth file written by setup.sh)
# into the current shell. Exports every assignment so child processes see them.
# No-op when the file is absent — callers can still rely on local/.env fallback.
load_idp_config() {
  local f="${ROOT_DIR:-$(pwd)}/.idp-config.env"
  if [[ -f "$f" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$f"
    set +a
  fi
}

# Parse scripts/placeholders.conf into parallel arrays:
#   MANIFEST_NAMES, MANIFEST_PLACEHOLDERS, MANIFEST_DEFAULTS,
#   MANIFEST_LITERALS, MANIFEST_PROMPTS, MANIFEST_REQUIREDS
# (Bash 3.2-compatible — macOS default. No associative arrays.)
#
# DEFAULTS = prompt default (display only)
# LITERALS = hardcoded value to also sed-replace (blank = none)
load_placeholder_manifest() {
  local manifest="${ROOT_DIR:-$(pwd)}/scripts/placeholders.conf"
  [[ -f "$manifest" ]] || err "Manifest not found: $manifest"
  MANIFEST_NAMES=(); MANIFEST_PLACEHOLDERS=(); MANIFEST_DEFAULTS=()
  MANIFEST_LITERALS=(); MANIFEST_PROMPTS=(); MANIFEST_REQUIREDS=()
  # Bash parameter expansion for whitespace trimming — avoids forking `echo | sed`
  # per field per row (48 subprocesses on macOS = ~9s; this is ~instant).
  _trim() {
    local s="$1"
    s="${s#"${s%%[![:space:]]*}"}"
    s="${s%"${s##*[![:space:]]}"}"
    printf '%s' "$s"
  }
  local name placeholder default literal prompt required
  while IFS='|' read -r name placeholder default literal prompt required; do
    name="$(_trim "$name")"
    [[ -z "$name" || "$name" =~ ^# ]] && continue
    placeholder="$(_trim "$placeholder")"
    default="$(_trim "$default")"
    literal="$(_trim "$literal")"
    prompt="$(_trim "$prompt")"
    required="$(_trim "$required")"
    MANIFEST_NAMES+=("$name")
    MANIFEST_PLACEHOLDERS+=("$placeholder")
    MANIFEST_DEFAULTS+=("$default")
    MANIFEST_LITERALS+=("$literal")
    MANIFEST_PROMPTS+=("$prompt")
    MANIFEST_REQUIREDS+=("$required")
  done < "$manifest"
  unset -f _trim
}

# Wait for a namespace to leave the Terminating phase before re-applying it.
# A previous failed run can leave namespaces stuck Terminating while finalisers
# clear; subsequent creates fail with "namespace is being terminated".
#   $1 = namespace name
#   $2 = optional max wait seconds (default 120)
wait_namespace_clear() {
  local ns="$1" max="${2:-120}" phase elapsed=0
  while (( elapsed < max )); do
    phase=$(kubectl get ns "$ns" -o jsonpath='{.status.phase}' 2>/dev/null || echo "")
    [[ "$phase" != "Terminating" ]] && return 0
    sleep 2
    elapsed=$((elapsed + 2))
  done
  warn "Namespace $ns still Terminating after ${max}s — continuing anyway."
}

# Wait for the Kubernetes API to respond. Useful right after a control-plane
# restart (e.g. k3s on Rancher Desktop) where kubectl racy-rejects requests.
#   $1 = optional max wait seconds (default 60)
wait_kubectl_ready() {
  local max="${1:-60}" elapsed=0
  while (( elapsed < max )); do
    kubectl get --raw='/readyz' >/dev/null 2>&1 && return 0
    sleep 2
    elapsed=$((elapsed + 2))
  done
  warn "kubectl API not ready after ${max}s — continuing, downstream steps may fail."
}

# Poll a predicate until it succeeds, or give up.
#
# The bootstrap scripts had eight near-identical hand-rolled `while … sleep n`
# loops between them, each with its own off-by-one and its own idea of whether
# timing out is fatal. This is that shape, once.
#
#   poll_until <desc> <max-seconds> <interval-seconds> <command...>
#
# Returns 0 as soon as the command exits 0; returns 1 on timeout (the caller
# decides whether that is fatal — this never exits the script itself). Progress
# is logged at most once every ~30s so a long wait shows life without flooding.
poll_until() {
  local desc="$1" max="$2" interval="$3"; shift 3
  local elapsed=0 next_note=30
  while (( elapsed < max )); do
    if "$@"; then
      # log(), not info(): info() is defined only in bootstrap-ai.sh, while this
      # helper is shared. Called from bootstrap.sh or bootstrap-local.sh
      # it emitted "lib.sh: line NNN: info: command not
      # found" and swallowed the progress line — so a long poll went silent exactly
      # when the operator most wants to see it. Not fatal only because every caller
      # invokes poll_until in a condition or `|| ` context, which suppresses set -e.
      # Observed 2026-08-12.
      (( elapsed > 0 )) && log "  ${desc}: ready after ${elapsed}s."
      return 0
    fi
    sleep "$interval"
    elapsed=$((elapsed + interval))
    if (( elapsed >= next_note )); then
      log "  ${desc}: still waiting (${elapsed}s/${max}s)..."
      next_note=$((elapsed + 30))
    fi
  done
  return 1
}

# Map a helm repo short-name to its chart index URL. Single source of truth so
# each bootstrap script doesn't hand-maintain its own copy (they drifted before:
# some scripts hardcoded `helm repo update` with no repo arg, refreshing every
# repo the user has ever added, not just the ones this run needs).
_helm_repo_url() {
  case "$1" in
    ingress-nginx)        echo "https://kubernetes.github.io/ingress-nginx" ;;
    prometheus-community) echo "https://prometheus-community.github.io/helm-charts" ;;
    opencost)             echo "https://opencost.github.io/opencost-helm-chart" ;;
    argo)                 echo "https://argoproj.github.io/argo-helm" ;;
    grafana)              echo "https://grafana.github.io/helm-charts" ;;
    gatekeeper)           echo "https://open-policy-agent.github.io/gatekeeper/charts" ;;
    kyverno)              echo "https://kyverno.github.io/kyverno/" ;;
    external-secrets)     echo "https://charts.external-secrets.io" ;;
    bitnami)              echo "https://charts.bitnami.com/bitnami" ;;
    datadog)              echo "https://helm.datadoghq.com" ;;
    vmware-tanzu)         echo "https://vmware-tanzu.github.io/helm-charts" ;;
    *)                    echo "" ;;
  esac
}

# Add (idempotent, local-only, no network) every repo this script needs, then
# run exactly one `helm repo update` scoped to just those repos — replaces the
# old pattern of calling `helm repo add`/`helm repo update` before every single
# chart install, which re-fetched the same repo's index multiple times per run
# and, in a few scripts, called a bare `helm repo update` that refreshes every
# repo ever added on the machine, not just the ones this run touches.
#   $@ = repo short-names (must be known to _helm_repo_url)
ensure_helm_repos() {
  local repo url wanted=()
  for repo in "$@"; do
    url=$(_helm_repo_url "$repo")
    if [[ -z "$url" ]]; then
      warn "ensure_helm_repos: unknown repo '${repo}' — skipping"
      continue
    fi
    # `helm repo add` is local-only apart from the initial index fetch, which is
    # exactly what we want: a repo that is new to this machine lands with a
    # fresh index and therefore needs no update below.
    helm repo add "$repo" "$url" 2>/dev/null || true
    wanted+=("$repo")
  done

  (( ${#wanted[@]} > 0 )) || return 0

  # Refresh the indexes only when at least one is older than the TTL.
  #
  # Measured on a warm local bootstrap: this single `helm repo update` across
  # seven repos took 1m57s of a 5m39s run — 35% of the whole thing — and it ran
  # on every invocation regardless of how recently the indexes had been fetched.
  #
  # Freshness is read from Helm's own repository cache rather than a stamp file
  # we maintain, so the check cannot drift out of step with reality: a repo
  # whose index is missing (never added, or the cache was cleared) always
  # triggers an update, and so does a newly-added repo the moment its index
  # ages out. IDP_HELM_REPO_TTL=0 or IDP_FORCE=1 restores the old behaviour.
  local ttl="${IDP_HELM_REPO_TTL:-3600}"
  if [[ "${IDP_FORCE:-0}" == "1" || "$ttl" == "0" ]]; then
    helm repo update "${wanted[@]}"
    return 0
  fi

  local cache_dir now idx oldest="" age stale=0
  cache_dir=$(helm env HELM_REPOSITORY_CACHE 2>/dev/null | tr -d '"')
  # No readable cache path means we cannot prove freshness — update, don't guess.
  if [[ -z "$cache_dir" || ! -d "$cache_dir" ]]; then
    helm repo update "${wanted[@]}"
    return 0
  fi

  now=$(date +%s)
  for repo in "${wanted[@]}"; do
    idx="${cache_dir}/${repo}-index.yaml"
    if [[ ! -f "$idx" ]]; then
      stale=1
      oldest="$repo (no index)"
      break
    fi
    age=$(( now - $(_mtime "$idx") ))
    if (( age > ttl )); then
      stale=1
      oldest="$repo ($(( age / 60 ))m old)"
      break
    fi
  done

  if (( stale )); then
    log "  Refreshing chart repo indexes (${oldest} exceeds ${ttl}s TTL)..."
    helm repo update "${wanted[@]}"
  else
    log "  Chart repo indexes are under ${ttl}s old — skipping helm repo update (IDP_FORCE=1 to refresh)."
  fi
}

# Load every `terraform output` value for the current stack once, cached in
# _TF_OUTPUTS_JSON for the life of the shell process. Replaces the pattern of
# calling `terraform output -raw <name>` once per value, which re-parses the
# whole state file and re-runs provider handshakes on every single call.
#   $1 = terraform working dir (default: $TF_DIR, else "terraform")
tf_outputs_load() {
  local tf_dir="${1:-${TF_DIR:-terraform}}"
  _TF_OUTPUTS_JSON=$(cd "$tf_dir" && terraform output -json 2>/dev/null) || true
  # Must not end on a short-circuit: `[[ -z X ]] && Y` returns 1 whenever X is
  # non-empty, which is the *success* case here. As the function's last
  # statement that made tf_outputs_load return 1 to its caller, and under
  # `set -euo pipefail` a bare `tf_outputs_load "$TF_DIR"` then aborted the
  # whole script — bootstrap.sh died right after `terraform apply` precisely
  # when terraform outputs were readable. Explicit `return 0` so the exit
  # status can't drift again.
  [[ -n "${_TF_OUTPUTS_JSON:-}" ]] || _TF_OUTPUTS_JSON='{}'
  return 0
}

# Public URL (host, or host:port) of an ALB Ingress, or empty while pending.
#
# The platform's ALB Ingresses share ONE load balancer (IngressGroup
# `idp-platform`), each on its own listener port, because an ALB per Ingress
# cost ~$0.0375/h each (the LB hour plus 3 public IPv4 addresses) — ~9 of them
# on a full install. The hostname is therefore the same for all of them and
# only the port tells them apart; it is read from the Ingress's own
# listen-ports annotation so the port map lives in one place (the manifests).
# Port 80/443 is omitted. Usage: alb_ingress_url <ingress> <namespace>
alb_ingress_url() {
  local host ports port
  host=$(kubectl get ingress "$1" -n "$2" \
    -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || true)
  [[ -n "$host" ]] || return 0
  ports=$(kubectl get ingress "$1" -n "$2" \
    -o jsonpath="{.metadata.annotations['alb\.ingress\.kubernetes\.io/listen-ports']}" 2>/dev/null || true)
  port=$(PORTS="$ports" python3 -c '
import json, os
try:
    first = json.loads(os.environ["PORTS"] or "[]")[0]
    p = int(next(iter(first.values())))
except Exception:
    p = 80
print("" if p in (80, 443) else p)' 2>/dev/null || true)
  echo "${host}${port:+:${port}}"
}

# Read a single output value from the JSON loaded by tf_outputs_load. Returns
# empty string (never errors) when the key is absent, matching the existing
# `terraform output -raw X 2>/dev/null || echo ""` fallback callers already rely on.
tf_output() {
  local name="$1" json="${_TF_OUTPUTS_JSON:-}"
  # Deliberately not `<<<"${_TF_OUTPUTS_JSON:-{}}"`: bash ends the parameter
  # expansion at the first `}` of the `{}` default, so that form expands to the
  # JSON with a stray `}` appended. jq then printed the right value but also
  # "parse error: Unmatched '}'" on stderr and exited non-zero on every single
  # call — noise on success, and a non-zero status from what looks like a pure
  # accessor.
  [[ -n "$json" ]] || json='{}'
  jq -r --arg n "$name" '.[$n].value // empty' <<<"$json"
}

# Same as tf_output, but aborts the script (via err/exit 1) when the value is
# missing — use for outputs the original `terraform output -raw <name>` call
# (with no `2>/dev/null || echo ""` fallback) would have relied on `set -e` to
# fail on. tf_output alone never errors, so callers that need fail-fast
# behavior must use this instead of silently continuing with an empty value.
tf_output_required() {
  local name="$1" val
  val=$(tf_output "$name")
  [[ -n "$val" ]] || err "terraform output '${name}' is empty or missing — check terraform apply/workspace succeeded"
  printf '%s' "$val"
}

# Keep the repo's AWS_ROLE_ARN Actions secret in step with the GitHub OIDC role
# Terraform owns (terraform/iam.tf). With an ARN: set it. Without one: delete it.
#
# build-and-deploy.yml skips the ECR push only when the secret is *empty*. Nothing
# used to touch it, so after cleanup.sh destroyed the role the secret still held
# its ARN, and every main push that touched a service failed at "Configure AWS
# credentials (OIDC)" — "The web identity token provided could not be validated"
# — until someone noticed and deleted it by hand. Observed 2026-10-01.
#
# Non-fatal by design: the AWS stack itself is fine either way, so a missing or
# unauthenticated gh only warns and prints the manual command.
#   $1 = role ARN, or empty to delete the secret
#   $2 = secret name (default AWS_ROLE_ARN)
sync_actions_role_secret() {
  # $2: the secret name. AWS_ROLE_ARN is the main-branch deploy role;
  # AWS_PR_ROLE_ARN is the read-only role pull_request runs use (terraform/iam.tf).
  local arn="${1:-}" name="${2:-AWS_ROLE_ARN}" repo
  if ! command -v gh >/dev/null 2>&1 || ! gh auth status >/dev/null 2>&1; then
    if [[ -n "$arn" ]]; then
      warn "gh not available/authenticated — set the ${name} Actions secret yourself:"
      warn "  gh secret set ${name} --body '${arn}'"
    else
      warn "gh not available/authenticated — delete the stale ${name} Actions secret yourself:"
      warn "  gh secret delete ${name}"
    fi
    return 0
  fi
  repo=$(cd "${ROOT_DIR:-.}" && gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null) || repo=""
  if [[ -z "$repo" ]]; then
    warn "Could not resolve the GitHub repo from the git remote — ${name} secret not synced."
    return 0
  fi
  if [[ -n "$arn" ]]; then
    gh secret set "$name" --repo "$repo" --body "$arn" >/dev/null \
      && log "  ${name} Actions secret set on ${repo}." \
      || warn "  Failed to set ${name} on ${repo} — run: gh secret set ${name} --body '${arn}'"
  elif gh secret list --repo "$repo" 2>/dev/null | grep -q "^${name}\b"; then
    gh secret delete "$name" --repo "$repo" >/dev/null \
      && log "  ${name} Actions secret deleted on ${repo} (CI skips its AWS steps until the next bootstrap.sh)." \
      || warn "  Failed to delete ${name} on ${repo} — run: gh secret delete ${name}"
  fi
  return 0
}

# Sizing profile (terraform/profiles/<name>.tfvars) for bootstrap.sh / cleanup.sh.
#
# The profiles are what turn on per-AZ NAT and RDS Multi-AZ (ADR-0009), but
# nothing used to apply them: bootstrap.sh relied on terraform.tfvars alone, so
# every scripted install got one NAT gateway — an AZ-level egress SPOF.
#
# The chosen profile is remembered in terraform/.idp-profile (gitignored, next to
# backend.hcl). Without that, a plain re-run after `--profile medium` would quietly
# fall back to terraform.tfvars and turn Multi-AZ RDS off, drop to one NAT and
# shrink the node group.
#
#   tf_profile_resolve <tf_dir> [requested]
#     requested = small|medium|large → validate, remember, use it
#     requested = none               → forget any remembered profile, use none
#     requested empty                → reuse the remembered profile, if any
#   Sets TF_PROFILE (name or "") and TF_PROFILE_ARGS (array, -var-file=… or empty).
tf_profile_resolve() {
  local tf_dir="$1" requested="${2:-}" state_file="$1/.idp-profile"
  TF_PROFILE=""
  TF_PROFILE_ARGS=()
  case "$requested" in
    none)
      rm -f "$state_file"
      return 0 ;;
    "")
      [[ -f "$state_file" ]] && requested=$(tr -d '[:space:]' < "$state_file")
      [[ -n "$requested" ]] || return 0 ;;
  esac
  [[ -f "${tf_dir}/profiles/${requested}.tfvars" ]] \
    || err "Unknown profile '${requested}' — expected one of: $(cd "${tf_dir}/profiles" && ls *.tfvars | sed 's/\.tfvars$//' | paste -sd' ' -), or 'none'"
  TF_PROFILE="$requested"
  TF_PROFILE_ARGS=(-var-file="${tf_dir}/profiles/${requested}.tfvars")
  printf '%s\n' "$requested" > "$state_file"
}

# Create the Terraform S3 state bucket and DynamoDB lock table, then write
# terraform/backend.hcl for `terraform init -backend-config=`.
#
# Terraform cannot create its own backend — the bucket must exist before init —
# so this is the one piece of infrastructure that has to be provisioned outside
# it. terraform/main.tf declares a partial `backend "s3" {}` and takes every
# value from the generated file.
#
# Idempotent: existing bucket and table are reused, and the file is rewritten
# with the same content, so this is safe on every run.
#
# Args: <region> <cluster-name>
ensure_tf_state_backend() {
  local region="$1" cluster="$2"
  local account bucket table hcl

  account=$(aws sts get-caller-identity --query Account --output text 2>/dev/null) \
    || err "Cannot read the AWS account id — run 'aws configure' (or set AWS_PROFILE) and retry."

  # Bucket names are globally unique across all of AWS, so the account id is not
  # decoration — without it the first two people to try this template collide.
  #
  # This pattern deliberately reproduces the names the old hardcoded backend used
  # (idp-mvp-terraform-state-<account> / idp-mvp-terraform-locks). Any existing
  # install therefore resolves to the bucket its state is already in; a different
  # naming scheme would init an empty backend, read no state, and re-create the
  # entire VPC and cluster alongside the running one.
  bucket="${cluster}-terraform-state-${account}"
  table="${cluster}-terraform-locks"
  hcl="${ROOT_DIR}/terraform/backend.hcl"

  if aws s3api head-bucket --bucket "$bucket" &>/dev/null; then
    log "  Terraform state bucket s3://${bucket} already exists."
  else
    log "  Creating Terraform state bucket s3://${bucket} in ${region}..."
    # us-east-1 is the one region that rejects LocationConstraint.
    if [[ "$region" == "us-east-1" ]]; then
      aws s3api create-bucket --bucket "$bucket" --region us-east-1 >/dev/null \
        || err "Could not create s3://${bucket}. The name may be taken in another account, or your credentials lack s3:CreateBucket."
    else
      aws s3api create-bucket --bucket "$bucket" --region "$region" \
        --create-bucket-configuration "LocationConstraint=${region}" >/dev/null \
        || err "Could not create s3://${bucket}. The name may be taken in another account, or your credentials lack s3:CreateBucket."
    fi
    # Versioning is what makes a corrupted or truncated state recoverable.
    aws s3api put-bucket-versioning --bucket "$bucket" \
      --versioning-configuration Status=Enabled
    aws s3api put-bucket-encryption --bucket "$bucket" \
      --server-side-encryption-configuration \
      '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
    aws s3api put-public-access-block --bucket "$bucket" \
      --public-access-block-configuration \
      'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'
    log "  Created s3://${bucket} (versioned, SSE-S3, public access blocked)."
  fi

  if aws dynamodb describe-table --table-name "$table" --region "$region" &>/dev/null; then
    log "  Terraform lock table ${table} already exists."
  else
    log "  Creating Terraform lock table ${table}..."
    aws dynamodb create-table --table-name "$table" --region "$region" \
      --attribute-definitions AttributeName=LockID,AttributeType=S \
      --key-schema AttributeName=LockID,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST >/dev/null \
      || err "Could not create the DynamoDB lock table ${table} — check your credentials have dynamodb:CreateTable."
    aws dynamodb wait table-exists --table-name "$table" --region "$region"
    log "  Created ${table}."
  fi

  cat > "$hcl" <<EOF
# Generated by scripts/setup.sh — gitignored, do not commit.
# Consumed by: terraform init -backend-config=backend.hcl
bucket               = "${bucket}"
key                  = "terraform.tfstate"
workspace_key_prefix = "platform"
region               = "${region}"
dynamodb_table       = "${table}"
encrypt              = true
EOF
  log "  Wrote ${hcl}"
}

# sha256 of a file, portable across macOS (no sha256sum by default, has shasum)
# and Linux (has sha256sum, may lack shasum).
# Epoch mtime of $1. BSD stat (macOS) and GNU stat (Linux) take different flags;
# this is the same portability split as _sha256 below. Prints 0 when the file is
# unreadable, which callers treat as "infinitely old".
# Langfuse's seeded admin login, as "email / password", or empty when Langfuse
# is not deployed. Headless init puts these in secret/langfuse-init, and without
# printing them the banner offers a URL nobody can get into — the credentials are
# generated, so there is nothing to guess and nowhere else to look.
#
# Consistent with the ArgoCD row, which has always printed its admin password.
# These are local dev clusters; treat the output accordingly.
langfuse_admin_login() {
  local ns="${1:-ml-platform}" email pass
  email=$(kubectl -n "$ns" get secret langfuse-init \
    -o jsonpath='{.data.LANGFUSE_INIT_USER_EMAIL}' 2>/dev/null | base64 -d 2>/dev/null) || return 0
  pass=$(kubectl -n "$ns" get secret langfuse-init \
    -o jsonpath='{.data.LANGFUSE_INIT_USER_PASSWORD}' 2>/dev/null | base64 -d 2>/dev/null) || return 0
  [[ -n "$email" && -n "$pass" ]] && printf '%s / %s' "$email" "$pass"
  return 0
}

# One row of a URL banner, padded to the box's 77-character interior.
#
# printf pads by BYTES, but the banners contain multibyte characters (box-drawing
# glyphs, the em dash in a title), so a plain %-73s renders those rows short and
# leaves the right border ragged. Widen the pad by the byte/character difference.
#
# Shared by bootstrap-local.sh and bootstrap-ai.sh: both drew the same box, and
# bootstrap-ai.sh's rows had no closing border at all.
#
# Content longer than the interior is NOT truncated — the border is pushed right
# instead. That is deliberate: these rows carry URLs, and a clipped AWS ALB
# hostname cannot be copied and pasted, which is the only thing the row is for. A
# ragged edge on a handful of AWS rows is the cheaper cost. Local rows fit.
box_row() {
  local text="$1" chars bytes
  chars=${#text}
  bytes=$(LC_ALL=C printf '%s' "$text" | wc -c)
  printf '║  %-*s║\n' "$(( 73 + bytes - chars ))" "$text"
}

_mtime() {
  stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null || echo 0
}

_sha256() {
  if command -v sha256sum &>/dev/null; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Skip-if-unchanged check for a Helm release, so re-running a bootstrap script
# against an already-healthy cluster doesn't pay for a full `helm upgrade
# --install --wait` (which can look "stuck" for minutes with no output even
# when it ultimately succeeds). Only ever skips when BOTH the chart
# version+values fingerprint from the last successful install matches the
# caller's current desired fingerprint AND Helm itself reports the release as
# "deployed" — an edited values file, a version bump, or a release Helm
# considers unhealthy always falls through to a real install. This mirrors
# the plan's "skip rebuilding verifiably unchanged artifacts" rule, applied to
# Helm releases instead of Docker images.
#   $1 = release name   $2 = namespace   $3 = fingerprint file path
#   $4 = desired fingerprint (caller computes, e.g. "<version>:<sha256 of values file>")
#   $5.. = optional extra flags forwarded to `helm status` (e.g. --kube-context
#          <ctx>), so the health check runs against the cluster the release
#          actually lives on rather than whatever context happens to be current.
helm_release_unchanged() {
  local release="$1" ns="$2" fp_file="$3" desired="$4"; shift 4
  [[ -f "$fp_file" ]] || return 1
  [[ "$(cat "$fp_file" 2>/dev/null)" == "$desired" ]] || return 1
  # Plain-text `helm status` output (not -o json) so this has no jq dependency —
  # jq isn't a required tool for local (Kind) bootstrap runs.
  helm status "$release" -n "$ns" "$@" 2>/dev/null | grep -q '^STATUS: deployed'
}

# Record the fingerprint used by helm_release_unchanged after a successful
# install — call only once the install/upgrade actually succeeded.
#   $1 = fingerprint file path   $2 = fingerprint value
helm_record_fingerprint() {
  mkdir -p "$(dirname "$1")"
  printf '%s' "$2" > "$1"
}

# Drop-in replacement for `helm upgrade --install <release> <chart> [flags...]`
# that skips the call entirely when nothing that affects the result has changed
# and Helm still reports the release deployed.
#
#   helm_upgrade_cached <release> <namespace> <chart> [helm flags...]
#
# The fingerprint is derived from the full argument list — chart reference,
# --version, every --set — plus the *contents* of every file passed to --values
# or -f. So a values edit, a chart bump, or a changed --set all fall through to
# a real install; only a byte-identical invocation against a healthy release is
# skipped. `helm upgrade --install` is itself idempotent, but not free: each one
# re-renders and diffs the chart and then blocks on `--wait` polling, which on a
# cold cluster is minutes per release.
#
# Set IDP_FORCE=1 to bypass every skip (equivalent to the callers' --force-*
# flags, and useful for a one-off "reinstall everything" run).
helm_upgrade_cached() {
  local release="$1" ns="$2"; shift 2
  local a prev="" desired ctx=""
  # Pick the target cluster out of the flags. Two reasons this matters when
  # the same release name+namespace is installed on more than one cluster:
  #   1. the fingerprint file must not be shared between clusters, or each run
  #      would overwrite the other's and neither would ever cache; and
  #   2. the `helm status` health check must run against the right cluster, or
  #      a healthy release on one could green-light skipping the install on another.
  for a in "$@"; do
    [[ "$prev" == "--kube-context" ]] && ctx="$a"
    prev="$a"
  done
  prev=""

  local fp_file="${IDP_CACHE_DIR:-${ROOT_DIR:-$(pwd)}/.idp-cache}/helm-${ctx:+${ctx}-}${ns}-${release}.fingerprint"
  desired=$(
    {
      printf '%s\n%s\n' "$release" "$ns"
      for a in "$@"; do
        if [[ "$prev" == "--values" || "$prev" == "-f" ]] && [[ -f "$a" ]]; then
          # Hash the file's CONTENT and deliberately NOT its path: several call
          # sites render values through `mktemp` (prometheus, velero), so the
          # path is different on every run and including it would defeat the
          # cache entirely. Content is what actually affects the release.
          _sha256 "$a"
        else
          printf '%s\n' "$a"
        fi
        prev="$a"
      done
    } | _sha256_stdin
  )

  local status_args=()
  [[ -n "$ctx" ]] && status_args=(--kube-context "$ctx")

  if [[ "${IDP_FORCE:-0}" != "1" ]] && \
     helm_release_unchanged "$release" "$ns" "$fp_file" "$desired" ${status_args[@]+"${status_args[@]}"}; then
    log "  ${release}: chart and values unchanged, release healthy — skipping helm upgrade${ctx:+ (context: $ctx)}."
    return 0
  fi

  helm upgrade --install "$release" "$@" || return $?
  helm_record_fingerprint "$fp_file" "$desired"
}

# Install Argo Workflows plus its RBAC and WorkflowTemplates.
#
#   install_argo_workflows local
#   install_argo_workflows aws
#
# Lives here because it has three callers with one behaviour. It used to be
# inlined in bootstrap.sh (AWS, behind --with-ai) and bootstrap-local.sh
# (behind --install-argo-workflows), and bootstrap-ai.sh — which owns the whole
# AI/ML layer on both targets — had no copy at all. So `bootstrap-ai.sh --aws`
# brought up KAgent, MLflow and the MCP servers but never Argo Workflows, and
# the live cluster had no argo-workflows namespace: the ML training pipeline was
# unavailable there. Phase 6 of the hardening
# plan called for this extraction and only half landed.
#
# The AWS branch additionally creates the artifact bucket, resolves the IRSA
# role from Terraform outputs, and substitutes the placeholders in
# aws/argo-workflows/values.yaml. Callers must have run tf_outputs_load first
# for the role ARN to resolve; an empty ARN is tolerated (artifact upload is
# the only thing that degrades).
install_argo_workflows() {
  local mode="${1:-local}"
  local root="${ROOT_DIR:-${REPO_ROOT:-$(pwd)}}"
  local values_file

  # Self-contained rather than relying on the caller's up-front repo list:
  # bootstrap.sh and bootstrap-local.sh already pass `argo` to
  # ensure_helm_repos, but bootstrap-ai.sh has no such call at all, and a
  # missing repo here fails as an opaque "chart not found".
  ensure_helm_repos argo

  if [[ "$mode" == "aws" ]]; then
    # Bucket and role both come from Terraform (terraform/s3.tf, iam.tf), gated
    # on enable_ai. The bucket used to be created right here with `aws s3 mb`,
    # and the role output it read never existed, so S3 artifact upload never
    # worked (#357). Either output missing — a state applied before #357, or
    # enable_ai=false — means no usable artifact store: turn archiveLogs off
    # rather than ship a default that fails every workflow on log upload.
    local argo_bucket argo_role_arn
    argo_bucket=$(tf_output argo_workflows_bucket_name)
    argo_role_arn=$(tf_output argo_workflows_role_arn)

    local archive_logs=true
    if [[ -z "$argo_bucket" || -z "$argo_role_arn" ]]; then
      warn "No argo_workflows_bucket_name / argo_workflows_role_arn Terraform output — S3 artifact upload is unavailable."
      warn "  Run terraform apply with enable_ai=true (./scripts/bootstrap.sh --with-ai) to create them."
      warn "  Disabling archiveLogs so workflows still run. Artifacts stay in-pod."
      archive_logs=false
      # The chart still needs a bucket string to render; nothing can write to it
      # without the role.
      argo_bucket="${argo_bucket:-unset-${CLUSTER_NAME}}"
    fi


    # Rendered to a temp file rather than piped, so the substituted values are
    # inspectable after a failed run.
    values_file="/tmp/argo-values-${CLUSTER_NAME}.yaml"
    sed "s|CLUSTER_NAME_PLACEHOLDER|${CLUSTER_NAME}|g; \
         s|REGION_PLACEHOLDER|${AWS_REGION}|g; \
         s|ARGO_WORKFLOWS_BUCKET_PLACEHOLDER|${argo_bucket}|g; \
         s|ARGO_WORKFLOWS_ROLE_ARN_PLACEHOLDER|${argo_role_arn}|g" \
      "${root}/aws/argo-workflows/values.yaml" > "$values_file"
  else
    values_file="${root}/local/argo-workflows/values.yaml"
  fi

  # Failure here is non-fatal to the wider bootstrap, but it must not be
  # reported as success: the first real run of this install failed to render
  # the chart and still printed "✓ Argo Workflows deployed", which is the same
  # healthy-while-broken reporting this whole change exists to remove.
  local helm_ok=true
  helm_upgrade_cached argo-workflows argo-workflows argo/argo-workflows \
    --namespace argo-workflows \
    --create-namespace \
    -f "$values_file" \
    ${archive_logs:+--set artifactRepository.archiveLogs=$archive_logs} \
    --wait \
    --timeout 300s \
    || helm_ok=false

  if [[ "$helm_ok" != "true" ]]; then
    warn "Argo Workflows Helm install FAILED — the ML training pipeline and the LLM eval"
    warn "  pipeline will be unavailable on this cluster."
    warn "  Bootstrap continues; re-run once the cause above is fixed."
  fi

  kubectl apply -f "${root}/kubernetes/argo-workflows/rbac.yaml" 2>/dev/null || true

  # Patch the pipeline runner SA with the IRSA role so workflow artifacts can
  # reach the bucket created above. Non-fatal: pipelines still run without
  # artifact upload.
  if [[ "$mode" == "aws" ]]; then
    if [[ -n "${argo_role_arn:-}" ]]; then
      kubectl annotate serviceaccount ml-pipeline-runner -n ml-platform \
        "eks.amazonaws.com/role-arn=${argo_role_arn}" --overwrite 2>/dev/null || true
    else
      # Clusters installed before #357 carry the literal
      # REPLACE_WITH_ARGO_WORKFLOWS_ROLE_ARN that rbac.yaml used to ship, which
      # reads as a configured role and is not one. Remove it — an absent
      # annotation is honest, a placeholder one is not.
      kubectl annotate serviceaccount ml-pipeline-runner -n ml-platform \
        "eks.amazonaws.com/role-arn-" 2>/dev/null || true
    fi
  fi

  # WorkflowTemplates. Without these the training pipeline has nothing to
  # reference and idp:run-training-job silently falls back to a bare Job,
  # losing the accuracy gate and the approval step.
  kubectl apply -f "${root}/kubernetes/argo-workflows/workflowtemplates/" 2>/dev/null \
    || warn "Could not apply WorkflowTemplates — idp:run-training-job will fall back to a Job"

  if [[ "$helm_ok" != "true" ]]; then
    return 1
  elif [[ "$mode" == "aws" ]]; then
    check "Argo Workflows deployed — UI pending ALB provisioning"
  else
    check "Argo Workflows installed — UI at http://argo-workflows.idp.local"
  fi
}

# Content hash of a source directory, used to decide whether a Docker image
# needs rebuilding. Prefers `git ls-files -s` (already-computed blob SHAs — no
# re-hashing of file contents, and it honours .gitignore so node_modules/dist
# never enter the hash). Falls back to hashing file contents directly for an
# untracked directory (e.g. a service scaffolded but not yet committed).
#
# NOTE: the git path hashes *committed/staged* blob SHAs, so an uncommitted
# working-tree edit does not change the hash on its own. `git status
# --porcelain` for the directory is folded in to cover exactly that case.
#   $1 = directory path
#
# Extra git pathspecs may follow the directory, typically exclusions:
#
#   dir_content_hash services/hello-service ':!services/hello-service/helm-values-aws.yaml'
#
# Use that for files the build does not consume but the bootstrap itself
# rewrites — otherwise the script's own output feeds back into the fingerprint
# and every run looks changed. Exclusions apply to the git path only; the
# non-git `find` fallback ignores them, which is safe because that path is for
# directories git cannot see at all.
dir_content_hash() {
  local dir="$1"; shift
  local top listing=""
  local -a specs=("$dir" "$@")
  if top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null); then
    listing=$(
      # Tracked files: index blob SHAs, no content re-hashing.
      git -C "$top" ls-files -s -- "${specs[@]}" 2>/dev/null
      # Modified, deleted, and untracked-but-not-ignored files: the blob SHAs
      # above are stale (or absent) for these, so mix in live content. -z plus
      # `read -d ''` keeps paths with spaces and renames intact.
      git -C "$top" ls-files -m -d -o --exclude-standard -z -- "${specs[@]}" 2>/dev/null \
        | while IFS= read -r -d '' rel; do
            printf '%s ' "$rel"
            [[ -f "$top/$rel" ]] && _sha256 "$top/$rel"
            printf '\n'
          done
    )
  fi
  if [[ -n "$listing" ]]; then
    printf '%s' "$listing" | _sha256_stdin
  else
    # Not a git work tree, or the whole directory is gitignored — hash contents
    # directly. Without this an ignored dir would hash to a constant and every
    # build would be skipped forever.
    find "$dir" -type f \
      ! -path '*/node_modules/*' ! -path '*/dist/*' ! -path '*/.git/*' \
      -print0 2>/dev/null | sort -z | xargs -0 shasum -a 256 2>/dev/null | _sha256_stdin
  fi
}

# sha256 of stdin (companion to _sha256, which takes a file path).
_sha256_stdin() {
  if command -v sha256sum &>/dev/null; then
    sha256sum | awk '{print $1}'
  else
    shasum -a 256 | awk '{print $1}'
  fi
}

# Skip-if-unchanged check for a Docker image build, the image-level counterpart
# to helm_release_unchanged. Skips only when BOTH the recorded fingerprint from
# the last successful build+push matches the caller's current source hash AND
# the tag still actually exists in the target registry — so a wiped local
# registry (the normal state after `bootstrap-local.sh --destroy`) or a deleted
# ECR tag always falls through to a real build instead of leaving the cluster
# pointing at an image that isn't there.
#   $1 = fingerprint file path
#   $2 = desired fingerprint (e.g. output of dir_content_hash)
#   $3 = command string that exits 0 iff the tag exists in the registry
image_unchanged() {
  local fp_file="$1" desired="$2" verify_cmd="$3"
  [[ -f "$fp_file" ]] || return 1
  [[ "$(cat "$fp_file" 2>/dev/null)" == "$desired" ]] || return 1
  eval "$verify_cmd" &>/dev/null
}

# Build a linux/amd64 image and push it, reusing a registry-side layer cache.
#
# On an Apple-Silicon host `--platform linux/amd64` runs the whole build under
# QEMU emulation, which for the npm/yarn-install-heavy images here is by far the
# slowest single operation in an AWS bootstrap. The emulation can't be avoided
# while the EKS nodes are amd64, but re-emulating layers that haven't changed
# can: `--cache-from/--cache-to type=registry` keeps the layer cache in ECR
# next to the image, so a rebuild only re-runs the stages that actually changed
# (and a build on a different machine, or in CI, hits the same cache).
#
#   docker_build_push_amd64 <context> <cache-repo> [-t tag]... [-f file] [--build-arg ...]
#
# Always pushes. Falls back to plain `docker build` + `docker push` per -t tag
# when buildx isn't available, so this stays safe on an older Docker.
docker_build_push_amd64() {
  local ctx="$1" cache_ref="$2"; shift 2
  local a prev="" tags=()
  for a in "$@"; do
    [[ "$prev" == "-t" ]] && tags+=("$a")
    prev="$a"
  done

  if docker buildx version &>/dev/null; then
    docker buildx build \
      --platform linux/amd64 --provenance=false \
      --cache-from "type=registry,ref=${cache_ref}:buildcache" \
      --cache-to "type=registry,ref=${cache_ref}:buildcache,mode=max,image-manifest=true" \
      "$@" --push "$ctx"
  else
    docker build --platform linux/amd64 --provenance=false "$@" "$ctx"
    local t
    for t in "${tags[@]}"; do docker push "$t"; done
  fi
}

# Wait for a background job (started with `cmd >"$log" 2>&1 & pid=$!`), cat
# its captured log, and return the job's own exit code. `set -euo pipefail`
# does NOT propagate a backgrounded job's failure automatically, so every
# parallel section must wait on each PID individually and check its exit
# code — this is that check, done consistently everywhere instead of
# hand-rolled per call site.
#
# Deliberately does NOT decide warn-vs-abort itself and must NOT be used to
# short-circuit (e.g. `_bg_join .. || err ..`) inside a loop over several
# jobs — that would exit before the remaining jobs are waited on, leaving
# them running detached after the script exits. Callers that need "any
# failure aborts the script" (matching a step that was fail-fast before
# parallelizing) must call this for every job first, aggregate the results,
# and only then call err() once, after every job has actually finished. See
# the Steps 5b/5b-pre/5c/5d block in bootstrap-local.sh for the pattern.
#   $1 = pid (empty is a no-op that returns 0 — lets callers unconditionally
#        call this even for a step that was skipped and never backgrounded)
#   $2 = log file path
_bg_join() {
  local pid="$1" log="$2" rc=0
  [[ -z "$pid" ]] && return 0
  wait "$pid" || rc=$?
  cat "$log"
  rm -f "$log"
  return "$rc"
}

# Kyverno's admission-controller Deployment can report Available before its
# self-managed webhook TLS cert has finished propagating — a request landing
# in that window fails with "remote error: tls: internal error" and a 10s
# webhook timeout even though the pod itself is healthy (observed: ArgoCD's
# routine reconciliation of kubernetes/namespaces/namespaces.yaml hit this
# right after a Kyverno reinstall). `kubectl wait --for=condition=Available`
# only checks the Deployment, not the webhook path itself, so probe the
# webhook directly with a harmless dry-run apply (still goes through
# admission, creates nothing) before declaring Kyverno ready.
#   $1 = optional max wait seconds (default 30)
#   $2 = optional kubectl context name (for multi-cluster scripts)
wait_kyverno_webhook_ready() {
  local max="${1:-30}" ctx="${2:-}" elapsed=0
  local -a ctx_args=()
  [[ -n "$ctx" ]] && ctx_args=(--context "$ctx")
  while (( elapsed < max )); do
    kubectl create namespace kyverno-webhook-probe --dry-run=server -o yaml ${ctx_args[@]+"${ctx_args[@]}"} &>/dev/null && return 0
    sleep 2
    elapsed=$((elapsed + 2))
  done
  warn "Kyverno webhook not responding after ${max}s — later applies may hit transient TLS errors until it settles."
}

# Append entries from a hosts-style file to /etc/hosts.
#   $1 = path to source file (lines like "127.0.0.1 hostname.idp.local")
#   $2 = optional ERE filter — only lines matching this regex are processed
# Idempotent: skips entries already present. Flushes the macOS DNS cache when
# anything was added. Returns 0 even if no changes were made.
append_hosts_file() {
  local file="$1" filter="${2:-}"
  [[ -f "$file" ]] || { warn "append_hosts_file: $file not found"; return 0; }
  local added=false failed=0 line hostname
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ -n "$filter" ]] && ! echo "$line" | grep -qE "$filter" && continue
    hostname=$(awk '{print $2}' <<< "$line")
    [[ -z "$hostname" ]] && continue
    if ! grep -qF "$hostname" /etc/hosts 2>/dev/null; then
      if sudo sh -c "echo '$line' >> /etc/hosts"; then
        log "  Added to /etc/hosts: $hostname"
        added=true
      else
        failed=$((failed + 1))
        warn "  Could not add '$hostname' to /etc/hosts. Add manually:"
        warn "  echo '$line' | sudo tee -a /etc/hosts"
      fi
    fi
  done < "$file"

  if $added; then
    if [[ "$(uname)" == "Darwin" ]]; then
      sudo dscacheutil -flushcache 2>/dev/null || true
      sudo killall -HUP mDNSResponder 2>/dev/null || true
      log "  macOS DNS cache flushed."
    elif command -v resolvectl &>/dev/null; then
      sudo resolvectl flush-caches 2>/dev/null || true
    fi
  elif (( failed > 0 )); then
    # Do not claim success here. This branch used to log "already up to date"
    # whenever nothing was added — including the case where every single append
    # FAILED (no tty for sudo, or the user declined). The run then continued and
    # died much later on hostnames that never resolved, with a log that said the
    # hosts file was fine. Observed 2026-08-18.
    warn "  /etc/hosts NOT updated: ${failed} hostname(s) could not be added (sudo unavailable?)."
    warn "  Every *.idp.local URL will fail to resolve until these are added — see the lines above."
  else
    log "  /etc/hosts already up to date — no changes needed."
  fi
}

# Discover and remove user-scaffolded services from ArgoCD, Helm, and the git repo.
# Built-in platform services are never touched. Safe to call while the cluster is up;
# all cluster operations are best-effort (|| true) so failure never aborts a destroy.
#   $1 = env_suffix: "local" (Kind/Rancher) | "dev" (AWS)
_cleanup_scaffolded_services() {
  local env_suffix="${1:-local}"
  local PLATFORM_BUILTINS=("hello-service" "idp-mcp-server" "qa-mcp-server" "contract-mcp-server" "github-mcp-server" "argocd-mcp-server" "cost-mcp-server" "agent-event-router" "approval-service" "incident-mcp-server" "security-mcp-server")
  local svc builtin skip

  local SCAFFOLDED=()
  if [[ -d "${ROOT_DIR}/services" ]]; then
    while IFS= read -r svc; do
      # Only directories with Helm values are deployable services — that is
      # what the idp-services ApplicationSet actually deploys from. A shared
      # library like services/mcp-common (no values, nothing to deploy, never
      # an ArgoCD Application) must not be swept up here: it was deleted by
      # exactly this loop once already.
      # Do NOT test for a Dockerfile instead: scaffolded services keep their
      # source (and Dockerfile) in their own repo — the platform repo only gets
      # services/<name>/helm-values-*.yaml — so a Dockerfile test matches only
      # the built-ins and this function silently cleans up nothing, leaving
      # the ApplicationSet to recreate every scaffolded app on the next cluster.
      [[ -f "${ROOT_DIR}/services/${svc}/helm-values-local.yaml" \
        || -f "${ROOT_DIR}/services/${svc}/helm-values-aws.yaml" ]] || continue
      skip=false
      for builtin in "${PLATFORM_BUILTINS[@]}"; do
        [[ "$svc" == "$builtin" ]] && { skip=true; break; }
      done
      $skip || SCAFFOLDED+=("$svc")
    done < <(find "${ROOT_DIR}/services" -maxdepth 1 -mindepth 1 -type d -exec basename {} \;)
  fi

  if [[ ${#SCAFFOLDED[@]} -eq 0 ]]; then
    log "  No scaffolded services found — nothing to clean up."
    return 0
  fi

  log "  Found ${#SCAFFOLDED[@]} scaffolded service(s): ${SCAFFOLDED[*]}"

  # Delete ArgoCD Applications (cascade-deletes all managed K8s resources).
  for svc in ${SCAFFOLDED[@]+"${SCAFFOLDED[@]}"}; do
    local app_name="${svc}-${env_suffix}"
    log "  Deleting ArgoCD Application: ${app_name}"
    if command -v argocd &>/dev/null; then
      argocd app delete "${app_name}" --cascade --yes --grpc-web 2>/dev/null || true
    fi
    kubectl delete application "${app_name}" -n argocd --ignore-not-found 2>/dev/null || true
  done

  # Uninstall Helm releases (belt-and-suspenders for services deployed via idp:deploy-local).
  for svc in ${SCAFFOLDED[@]+"${SCAFFOLDED[@]}"}; do
    log "  Uninstalling Helm release: ${svc}"
    helm uninstall "${svc}" -n services-dev 2>/dev/null || true
    helm uninstall "${svc}" -n services    2>/dev/null || true
  done

  # Remove services/ directories and commit so new clusters don't re-discover them.
  local removed=()
  for svc in ${SCAFFOLDED[@]+"${SCAFFOLDED[@]}"}; do
    if [[ -d "${ROOT_DIR}/services/${svc}" ]]; then
      rm -rf "${ROOT_DIR}/services/${svc}"
      removed+=("$svc")
      log "  Removed: services/${svc}/"
    fi
  done

  # Remove IDP catalog GitHub topics so the org provider doesn't re-discover
  # these repos on the next fresh cluster install.
  if [[ -z "${GITHUB_ORG:-}" ]]; then
    warn "GITHUB_ORG not set — skipping GitHub topic cleanup for scaffolded repos (run setup.sh or source .idp-config.env first)."
  elif [[ -n "${GITHUB_TOKEN:-}" ]] && command -v gh &>/dev/null; then
    local org="${GITHUB_ORG}"
    for svc in ${SCAFFOLDED[@]+"${SCAFFOLDED[@]}"}; do
      gh repo edit "${org}/${svc}" \
        --remove-topic idp \
        --remove-topic idp-service \
        --remove-topic idp-app \
        --remove-topic idp-module 2>/dev/null \
        || true
      log "  Removed IDP topics from GitHub repo: ${org}/${svc}"
    done
  fi

  # Clean up committed catalog entries for ML experiments and team-namespace groups
  # that are not covered by the services/ scan above.
  local catalog_changed=false

  if compgen -G "${ROOT_DIR}/backstage/catalog/ml-experiments/*/catalog-info.yaml" > /dev/null 2>&1; then
    find "${ROOT_DIR}/backstage/catalog/ml-experiments" -mindepth 1 -maxdepth 1 -type d \
      -exec rm -rf {} +
    catalog_changed=true
    log "  Removed stale ml-experiments catalog entries"
  fi

  local stale_groups
  stale_groups=$(find "${ROOT_DIR}/backstage/catalog/groups" -name "*.yaml" -not -name ".gitkeep" 2>/dev/null)
  if [[ -n "${stale_groups}" ]]; then
    find "${ROOT_DIR}/backstage/catalog/groups" -name "*.yaml" -not -name ".gitkeep" -delete
    catalog_changed=true
    log "  Removed stale group catalog entries"
  fi

  if [[ ${#removed[@]} -gt 0 ]]; then
    git -C "${ROOT_DIR}" add -A -- services/ 2>/dev/null || true
    if [[ "${catalog_changed}" == "true" ]]; then
      git -C "${ROOT_DIR}" add -A -- \
        backstage/catalog/ml-experiments/ \
        backstage/catalog/groups/ 2>/dev/null || true
    fi
    if ! git -C "${ROOT_DIR}" diff --cached --quiet 2>/dev/null; then
      git -C "${ROOT_DIR}" commit \
        -m "chore(cleanup): remove scaffolded services from platform repo [skip ci]" \
        2>/dev/null || true
      git -C "${ROOT_DIR}" push 2>/dev/null \
        || warn "  Could not push service cleanup to remote — commit the services/ deletions manually: ${removed[*]}"
    fi
  elif [[ "${catalog_changed}" == "true" ]]; then
    git -C "${ROOT_DIR}" add -A -- \
      backstage/catalog/ml-experiments/ \
      backstage/catalog/groups/ 2>/dev/null || true
    if ! git -C "${ROOT_DIR}" diff --cached --quiet 2>/dev/null; then
      git -C "${ROOT_DIR}" commit \
        -m "chore(cleanup): remove stale catalog entries [skip ci]" \
        2>/dev/null || true
      git -C "${ROOT_DIR}" push 2>/dev/null \
        || warn "  Could not push catalog cleanup to remote"
    fi
  fi

  log "  Scaffolded service cleanup complete."
}

# Shared placeholder-substitution engine, used by both setup.sh (first-time,
# interactive) and bootstrap-local.sh (day-2 standalone reruns). Previously each
# script carried its own copy of this logic with hand-maintained target-dir and
# exclusion lists that had drifted apart — a placeholder fixed in one script
# could still be missed by the other. Consolidating here keeps them identical.
#
# Reads resolved values via `${!name}` from already-exported MANIFEST_NAMES
# variables — setup.sh exports them from user prompts, bootstrap-local.sh
# exports them via load_idp_config() sourcing .idp-config.env. Requires
# load_placeholder_manifest to have been called first.
#
# On return, sets:
#   PERSONALIZATION_TARGETS — full candidate file list (newline-separated),
#                              for callers that need to run their own
#                              post-substitution checks (e.g. setup.sh's
#                              _verify_no_remaining).
run_personalization_pass() {
  # Union of every directory/file either script previously scanned.
  PERSONALIZATION_TARGETS=$(LC_ALL=C find \
    "${ROOT_DIR}/aws" \
    "${ROOT_DIR}/backstage/catalog" \
    "${ROOT_DIR}/backstage/app" \
    "${ROOT_DIR}/backstage/app-config.yaml" \
    "${ROOT_DIR}/backstage/app-config.local.yaml" \
    "${ROOT_DIR}/backstage/app-config.aws.yaml" \
    "${ROOT_DIR}/kubernetes" \
    "${ROOT_DIR}/local" \
    "${ROOT_DIR}/observability" \
    "${ROOT_DIR}/services" \
    "${ROOT_DIR}/terraform" \
    "${ROOT_DIR}/docs" \
    "${ROOT_DIR}/test-suites" \
    "${ROOT_DIR}/.github/workflows" \
    "${ROOT_DIR}/.github/CODEOWNERS" \
    "${ROOT_DIR}/.github/pull_request_template.md" \
    "${ROOT_DIR}/CONTRIBUTING.md" \
    "${ROOT_DIR}/CHANGELOG.md" \
    "${ROOT_DIR}/README.md" \
    "${ROOT_DIR}/mkdocs.yml" \
    \( -type d \( \
        -name node_modules -o \
        -name .yarn -o \
        -name dist -o \
        -name dist-types -o \
        -name .next -o \
        -name build -o \
        -name coverage -o \
        -name .terraform \
      \) -prune \) -o \
    \( -type f \
      ! -name '*.png' ! -name '*.jpg' ! -name '*.jpeg' ! -name '*.ico' \
      ! -name '*.gif' ! -name '*.svg' \
      ! -name '*.woff' ! -name '*.woff2' ! -name '*.ttf' ! -name '*.eot' \
      ! -name 'yarn.lock' ! -name 'package-lock.json' ! -name 'pnpm-lock.yaml' \
      ! -name 'go.sum' \
      ! -name '*.tsbuildinfo' ! -name '*.gz' ! -name '*.tgz' ! -name '*.zip' ! -name '*.tar' \
      -print \) \
    2>/dev/null) || true

  # GITHUB_TEAMS_ORG defaults to GITHUB_ORG when unresolved — belt-and-braces
  # alongside the same fallback in setup.sh's prompt loop, so an .idp-config.env
  # persisted before this variable existed (or a caller that exports GITHUB_ORG
  # without ever having prompted for GITHUB_TEAMS_ORG) still resolves it instead
  # of silently skipping the row and leaving the LITERAL unreplaced. See
  # scripts/placeholders.conf and docs/design/adr-0004-identity-and-access.md.
  if [[ -z "${GITHUB_TEAMS_ORG:-}" || "${GITHUB_TEAMS_ORG:-}" == "YOUR_GITHUB_TEAMS_ORG" ]]; then
    GITHUB_TEAMS_ORG="${GITHUB_ORG:-}"
    export GITHUB_TEAMS_ORG
  fi

  # Build sed -e args + grep needles from the manifest, reading resolved
  # values from already-exported shell variables named after MANIFEST_NAMES.
  local sed_args=() grep_patterns=()
  local i name placeholder literal value
  for i in "${!MANIFEST_NAMES[@]}"; do
    name="${MANIFEST_NAMES[$i]}"
    placeholder="${MANIFEST_PLACEHOLDERS[$i]}"
    literal="${MANIFEST_LITERALS[$i]}"
    value="${!name:-}"
    [[ -z "$value" || "$value" == "$placeholder" ]] && continue
    # Use | as sed delimiter so values containing / (e.g. DOCS_REPO_URL = https://...)
    # don't break the s/// expression.
    sed_args+=(-e "s|${placeholder}|${value}|g")
    sed_args+=(-e "s|\${{ ${placeholder} }}|${value}|g")
    grep_patterns+=("${placeholder}")
    if [[ -n "$literal" && "$value" != "$literal" ]]; then
      sed_args+=(-e "s|${literal}|${value}|g")
      grep_patterns+=("${literal}")
    fi
  done

  # Legacy YOUR_ORG alias — PACTFLOW_ORG if set, else GITHUB_ORG.
  local legacy_org=""
  if [[ -n "${PACTFLOW_ORG:-}" && "$PACTFLOW_ORG" != "YOUR_PACTFLOW_ORG" ]]; then
    legacy_org="$PACTFLOW_ORG"
  elif [[ -n "${GITHUB_ORG:-}" && "$GITHUB_ORG" != "YOUR_GITHUB_ORG" ]]; then
    legacy_org="$GITHUB_ORG"
  fi
  if [[ -n "$legacy_org" && "$legacy_org" != "YOUR_ORG" ]]; then
    sed_args+=(-e "s|YOUR_ORG|${legacy_org}|g")
    grep_patterns+=("YOUR_ORG")
  fi

  if [[ ${#sed_args[@]} -eq 0 ]]; then
    log "Personalisation: no resolved values — nothing to apply."
    return
  fi

  local grep_e_args=()
  for p in "${grep_patterns[@]}"; do
    grep_e_args+=(-e "$p")
  done

  # Pre-filter: only files containing at least one placeholder/literal token.
  local matching
  matching=$(printf '%s\n' "$PERSONALIZATION_TARGETS" \
    | grep -v '^$' \
    | tr '\n' '\0' \
    | xargs -0 grep -l -F ${grep_e_args[@]+"${grep_e_args[@]}"} 2>/dev/null || true)

  if [[ -z "$matching" ]]; then
    log "Personalisation: no remaining placeholders (GITHUB_ORG=${GITHUB_ORG:-}) — skipping."
    return
  fi

  local count scanned
  count=$(printf '%s\n' "$matching" | grep -c . || true)
  scanned=$(printf '%s\n' "$PERSONALIZATION_TARGETS" | grep -c . || true)
  log "Applying personalisation from manifest (GITHUB_ORG=${GITHUB_ORG:-})"

  # One sed invocation over every matching file (xargs may split it into a
  # handful of batches for ARG_MAX), instead of one sed process per file. On
  # this repo that is ~230 files: measured 5.9s per-file versus 0.2s batched.
  # sed is invoked directly rather than through _sed because xargs cannot call
  # a shell function — so resolve the in-place flag first.
  _sed_flavor_init
  if [[ "$_SED_FLAVOR" == gnu ]]; then
    printf '%s\n' "$matching" | grep -v '^$' | tr '\n' '\0' \
      | xargs -0 sed -i "${sed_args[@]}" 2>/dev/null || true
  else
    printf '%s\n' "$matching" | grep -v '^$' | tr '\n' '\0' \
      | xargs -0 sed -i '' "${sed_args[@]}" 2>/dev/null || true
  fi

  log "Substituted in ${count} of ${scanned} files (skipped $((scanned - count)) with no match)."
}

# Put Docker's credential helper on PATH when it is installed but not reachable.
#
# `~/.docker/config.json` can name a credential store — `"credsStore":
# "osxkeychain"` is the macOS default — and anything that authenticates to a
# registry then execs `docker-credential-<store>`. Helm's OCI support does this
# too, so a Helm pull from ghcr.io fails with:
#
#   exec: "docker-credential-osxkeychain": executable file not found in $PATH
#
# which names neither Docker nor the config key that asked for it.
#
# Rancher Desktop installs its helpers in ~/.rd/bin and only adds that directory
# to an interactive shell's PATH, so a script run from anywhere else does not see
# them. This is about Docker's configuration rather than which cluster is in use:
# it bites a Kind cluster on a machine with Rancher Desktop just as readily.
#
# Prepends the directory holding the helper if one is found, and otherwise says
# what is missing and which setting requires it, rather than letting the failure
# surface several minutes later inside a Helm command.
ensure_docker_cred_helper() {
  local config="${HOME}/.docker/config.json"
  [[ -f "$config" ]] || return 0

  local store
  store="$(sed -n 's/.*"credsStore"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$config" | head -1)"
  [[ -n "$store" ]] || return 0

  local helper="docker-credential-${store}"
  command -v "$helper" &>/dev/null && return 0

  local dir
  for dir in "${HOME}/.rd/bin" \
             "/Applications/Docker.app/Contents/Resources/bin" \
             "/usr/local/bin" \
             "/opt/homebrew/bin"; do
    if [[ -x "${dir}/${helper}" ]]; then
      export PATH="${dir}:${PATH}"
      log "Added ${dir} to PATH for ${helper} (required by credsStore in ~/.docker/config.json)."
      return 0
    fi
  done

  warn "${helper} is not on PATH and was not found in the usual locations."
  warn "  ~/.docker/config.json sets \"credsStore\": \"${store}\", so Helm and Docker will"
  warn "  exec it when authenticating to a registry — an OCI chart pull will fail."
  warn "  Install it, or remove credsStore from that file if you do not need it."
  return 0
}

_preflight_check_local() {
  ensure_docker_cred_helper
  local missing=()
  local required_cmds=(kubectl helm docker)
  [[ "${KUBERNETES_PROVIDER:-kind}" == "kind" ]] && required_cmds+=(kind)
  for cmd in "${required_cmds[@]}"; do
    command -v "$cmd" &>/dev/null || missing+=("$cmd")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    err "Missing required tools: ${missing[*]}
Install them and re-run, or run manually:
  ./scripts/bootstrap-local.sh"
  fi

  # Docker daemon must actually be running — `docker info` is the cheap check.
  if ! docker info >/dev/null 2>&1; then
    err "Docker daemon is not reachable. Start Docker Desktop / Rancher Desktop and re-run."
  fi

  # Free disk on the partition holding Docker storage.
  #
  # This used to warn below 10G and carry on. That was too generous and too
  # quiet: a cold bootstrap re-pulls every platform image (ingress-nginx,
  # kube-prometheus-stack, ArgoCD, Loki, Tempo, OpenCost, Gatekeeper, Kyverno),
  # builds eleven service images, and then builds Backstage — whose multi-stage
  # `yarn install` + `yarn build:backend` alone is ~5G. Measured end to end that
  # is 18-25G, so a run starting with 14G free dies on "no space left on device"
  # somewhere around step 5, tens of minutes in, with an error that points at
  # whichever helm release happened to be installing. Failing in two seconds is
  # strictly better. Observed 2026-08-18.
  #
  # On macOS also measure /System/Volumes/Data: `df /` reports the sealed
  # read-only system volume, which shares the APFS container but is not what
  # actually fills up.
  #
  # Set IDP_SKIP_DISK_CHECK=1 to bypass (e.g. a --skip-obs run that genuinely
  # needs less).
  local free_gb disk_target="/"
  if [[ "$(uname)" == "Darwin" ]]; then
    [[ -d /System/Volumes/Data ]] && disk_target="/System/Volumes/Data"
    free_gb=$(df -g "$disk_target" 2>/dev/null | awk 'NR==2{print $4}')
  else
    free_gb=$(df -BG "$disk_target" 2>/dev/null | awk 'NR==2{gsub("G","",$4); print $4}')
  fi
  if [[ -n "${free_gb:-}" && "${IDP_SKIP_DISK_CHECK:-0}" != "1" ]]; then
    if (( free_gb < 15 )); then
      err "Only ${free_gb}G free on ${disk_target}. A cold bootstrap needs 18-25G (platform images + eleven service builds + the Backstage image) and will fail partway through with 'no space left on device'.

Free up space and re-run, or set IDP_SKIP_DISK_CHECK=1 to override.

If you use Rancher Desktop or Docker Desktop, check the VM disk image first —
it is sparse and does not shrink while the VM is running, so it can hold tens of
gigabytes the guest already freed. A clean shutdown reclaims them:
  rdctl shutdown && rdctl start
  du -sh ~/Library/Application\\ Support/rancher-desktop/lima/0/disk"
    elif (( free_gb < 30 )); then
      warn "Free disk is ${free_gb}G on ${disk_target}. That is enough to start, but a full run including the Backstage image build wants ~30G of headroom."
    fi
  fi

  # Ports 80/443 must be free: kind maps them into the cluster via
  # extraPortMappings (local/kind-config.yaml) AND ingress-nginx binds them with
  # controller.hostPort.enabled=true. When something else holds them, cluster
  # creation or the ingress install fails much later with an opaque bind error.
  # The usual culprits are Traefik left enabled in Rancher Desktop, or a stray
  # local web server.
  #
  # BUT only when we are about to CREATE the cluster. If the kind cluster already
  # exists, it is holding 80/443 itself -- the control-plane container publishes
  # 0.0.0.0:80->80/tcp, which on this setup surfaces as a `limactl` listener --
  # and that is correct, not a conflict. Checking unconditionally broke the most
  # common operation there is: re-running bootstrap-local.sh against a live
  # cluster, which docs/scripts-reference.md calls the day-2 path. It aborted at
  # preflight telling the user to go and disable Traefik. Regression introduced
  # with this check; observed and fixed 2026-08-19.
  local _cluster_exists=false
  if [[ "${KUBERNETES_PROVIDER:-kind}" == "kind" ]] && command -v kind &>/dev/null; then
    kind get clusters 2>/dev/null | grep -qx "${CLUSTER_NAME:-idp-mvp}" && _cluster_exists=true
  fi

  local _busy_ports=()
  if ! $_cluster_exists && command -v lsof &>/dev/null; then
    local _p
    for _p in 80 443; do
      lsof -nP -iTCP:"$_p" -sTCP:LISTEN >/dev/null 2>&1 && _busy_ports+=("$_p")
    done
  fi
  if (( ${#_busy_ports[@]} > 0 )); then
    err "Port(s) ${_busy_ports[*]} are already in use, but kind maps them into the cluster and ingress-nginx binds them as hostPorts.

Find the holder with:  sudo lsof -nP -iTCP:${_busy_ports[0]} -sTCP:LISTEN

On Rancher Desktop, the usual cause is Traefik: Preferences -> Kubernetes -> disable Traefik."
  fi

  # CPU/memory allocated to the Docker daemon (on Docker Desktop this is the
  # VM's allocation, not the host's total). The full local stack — ArgoCD,
  # Kyverno, Gatekeeper, Prometheus/Grafana/Loki, kagent's ~15 agent pods,
  # and every MCP server — regularly saturates 4 CPUs / 8GB under normal
  # operation: control-plane components (kube-controller-manager,
  # argocd-repo-server, kyverno-admission-controller) lose their leader-
  # election lease or fail health probes under that contention and
  # crashloop, which surfaces as unrelated-looking deploy failures far later
  # in bootstrap (e.g. "deployments.apps ... NotFound", webhook "connection
  # refused"). This is a warning, not a hard stop — it's degraded, not
  # broken — but it's worth surfacing before 20 minutes of install rather
  # than during a confusing failure at step 12.
  local docker_ncpu docker_mem_bytes docker_mem_gb
  docker_ncpu=$(docker info --format '{{.NCPU}}' 2>/dev/null || echo "")
  docker_mem_bytes=$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo "")
  if [[ -n "$docker_ncpu" && -n "$docker_mem_bytes" ]]; then
    docker_mem_gb=$(( docker_mem_bytes / 1024 / 1024 / 1024 ))
    if (( docker_ncpu < 6 || docker_mem_gb < 12 )); then
      warn "Docker has ${docker_ncpu} CPU(s) / ${docker_mem_gb}GiB allocated — the full local stack (ArgoCD, Kyverno, Gatekeeper, observability, kagent, all MCP servers) tends to saturate anything below ~6 CPUs / 12GiB, causing control-plane components to crashloop under load and deploys to fail with confusing errors well after this point. If you're on Docker Desktop: Settings → Resources → raise CPUs to 6+ and Memory to 12GiB+, then Apply & Restart. Continuing anyway..."
    fi
  fi
}

# ── AWS pre-flight ───────────────────────────────────────────────────────────
# Used by bootstrap.sh before it touches the account, and by prereqs.sh --check
# --target aws. Needs AWS_REGION. Exits via err on a hard failure; the VPC
# quota is only ever a warning.
_preflight_check_aws() {
  local _vpc_used _vpc_limit cmd
  # python3, curl and git are used well into the run (secret generation, RDS CA
  # bundle download, the hello-service helm-values commit) but were not checked
  # here — so a missing one surfaced as a failure 15-40 minutes in, after the
  # cluster had already been created. Fail in the first second instead.
  for cmd in aws terraform kubectl helm docker python3 curl git; do
    command -v "$cmd" &>/dev/null || err "'$cmd' not found in PATH"
  done

  aws sts get-caller-identity &>/dev/null || err "AWS credentials not configured"

  # jq is used throughout (tf_output parses the outputs JSON with it, among others)
  # but was never checked.
  command -v jq &>/dev/null || err "'jq' not found in PATH"

  # VPC service-quota pre-flight. A fresh account is capped at 5 VPCs per region and
  # this stack creates one. Hitting the cap does not fail fast — Terraform creates
  # what it can and the node group dies ~20 minutes later with a NodeCreationFailure
  # that says nothing about quotas.
  #
  # A warning, never an error: the quota API is not available in every partition and
  # a failed lookup must not block a legitimate run.
  #
  # Deliberately only VPCs. An Elastic IP check was tried and removed: the count from
  # `ec2 describe-addresses` is not comparable to the EC2-VPC Elastic IP quota,
  # because EIPs allocated by ALB/NLB, and NAT gateways do not
  # count against it. Measured on a healthy account: 34 addresses against a reported
  # quota of 5, which would have warned on every single run.
  _vpc_used=$(aws ec2 describe-vpcs --region "$AWS_REGION" \
                --query 'length(Vpcs)' --output text 2>/dev/null || echo "")
  _vpc_limit=$(aws service-quotas get-service-quota --service-code vpc \
                --quota-code L-F678F1CE --region "$AWS_REGION" \
                --query 'Quota.Value' --output text 2>/dev/null || echo "")
  # Bash has no floats; the quota API returns e.g. "5.0".
  _vpc_limit="${_vpc_limit%%.*}"
  if [[ "$_vpc_used" =~ ^[0-9]+$ && "$_vpc_limit" =~ ^[0-9]+$ ]] && (( _vpc_used >= _vpc_limit )); then
    warn "  VPCs: ${_vpc_used}/${_vpc_limit} in ${AWS_REGION} — at quota. Request an increase first, or the node group fails ~20 min into the run."
  fi
}

# ── Backstage AI-layer overlay ────────────────────────────────────────────────
# Writes local/backstage/app-config.ai.yaml, the third --config layer that the
# Backstage container always loads (see local/backstage/docker-compose.yml).
#
# Is Langfuse actually deployed on the current cluster?
#
# Checks for a real Deployment rather than the namespace: ml-platform also holds
# MLflow, so the namespace exists whenever the AI layer is on, with or without
# Langfuse. Any failure to reach the cluster answers no, which is the safe
# direction — it hides a nav item rather than publishing a broken one.
#
# These capture kubectl's output and test it, rather than piping into
# `grep -q`. Callers run under `set -o pipefail`: `grep -q` exits on its first
# match, kubectl can then die of SIGPIPE while still writing, and pipefail
# turns that into "not installed". Measured at 5 in 40 calls for
# kagent_installed on a cluster with a dozen kagent Deployments, which hid the
# AI Assistant and KAgent pages after a successful bootstrap-ai.sh run.
langfuse_installed() {
  local out
  out=$(kubectl get deployment -n ml-platform -l app.kubernetes.io/name=langfuse -o name 2>/dev/null || true)
  [[ -n "$out" ]] && return 0
  out=$(kubectl get deployment -n ml-platform -o name 2>/dev/null || true)
  [[ "$out" == *langfuse* ]]
}

kagent_installed() {
  local out
  out=$(kubectl get deployment -n kagent -o name 2>/dev/null || true)
  [[ -n "$out" ]]
}

mlflow_installed() {
  local out
  out=$(kubectl get deployment -n ml-platform -o name 2>/dev/null || true)
  [[ "$out" == *mlflow* ]]
}

# LiteLLM is on by default but --skip-litellm can leave it out while the rest
# of the AI stack is up (ADR-0008), same asymmetry as Langfuse above — checks
# for the actual Deployment, not the namespace.
litellm_installed() {
  local out
  out=$(kubectl get deployment litellm -n ml-platform -o name 2>/dev/null || true)
  [[ -n "$out" ]]
}

# Usage: write_backstage_ai_overlay true|false [langfuse] [kagent] [mlflow] [litellm]
#   Each optional flag defaults to the first argument, so a bare `false` still
#   disables everything.
#
# One implementation on purpose: bootstrap-local.sh writes it with the AI layer
# off, bootstrap-ai.sh writes it on (and `--destroy` writes it off again). Two
# copies of this list would drift the moment an AI page is added.
#
# Backstage does NOT deep-merge arrays — this app.extensions list replaces the
# one in backstage/app-config.yaml wholesale, so it must repeat every entry
# that file declares, not just the ones being flipped.
#
# $2 gates the Langfuse page/nav-item separately, and defaults to $1 to keep
# every existing caller behaving as before. It exists because "the AI layer is
# on" does NOT imply "Langfuse is installed": Langfuse is always deployed on
# --aws but is OPT-IN locally behind --langfuse (the chart pulls Postgres,
# ClickHouse, Valkey and MinIO — 6 pods / ~2.4Gi — which a single-node Kind
# cluster does not have spare). Driving all thirteen entries off one boolean
# therefore published a Langfuse nav item pointing at a service that was never
# installed, on the documented local default. That is an AWS/local asymmetry
# baked into the writer, not a missing edit in a values file. Observed
# 2026-08-18.
write_backstage_ai_overlay() {
  local enabled="${1:?write_backstage_ai_overlay requires true|false}"
  local langfuse_enabled="${2:-$enabled}"
  local kagent_enabled="${3:-$enabled}"
  local mlflow_enabled="${4:-$enabled}"
  local litellm_enabled="${5:-$enabled}"
  local kagent_disabled mlflow_disabled lf_disabled litellm_disabled

  # Each page is gated on ITS OWN component, not on the AI layer as a whole.
  #
  # This used to be a single `disabled` flag driven by `enabled`, with Langfuse
  # the only separately-gated page. bootstrap-ai.sh's --skip-* flags mean any
  # subset can be installed, so `--langfuse --skip-kagent --skip-mlflow` lit up
  # AI Assistant, AI Search, Approvals, KAgent and MLflow in the sidebar — five
  # entries pointing at services that were never deployed.
  _off() { [[ "$enabled" == "true" && "$1" == "true" ]] && echo false || echo true; }
  kagent_disabled=$(_off "$kagent_enabled")
  mlflow_disabled=$(_off "$mlflow_enabled")
  lf_disabled=$(_off "$langfuse_enabled")
  litellm_disabled=$(_off "$litellm_enabled")

  # bootstrap-local.sh calls the repo root ROOT_DIR, bootstrap-ai.sh calls it
  # REPO_ROOT. Accept either so this helper works unchanged from both.
  local out="${ROOT_DIR:-${REPO_ROOT:-$(pwd)}}/local/backstage/app-config.ai.yaml"
  mkdir -p "$(dirname "$out")"
  cat > "$out" <<EOF
# GENERATED by scripts/lib.sh (write_backstage_ai_overlay) — do not edit.
# Rewritten by bootstrap-local.sh (AI off) and bootstrap-ai.sh (AI on/--destroy).
# Gitignored. Hand edits are lost on the next bootstrap run.
app:
  extensions:
    # NOT AI-related, and NOT optional. This list replaces the app.extensions
    # array from *every* earlier layer (base app-config.yaml AND
    # app-config.local.yaml), because Backstage replaces arrays rather than
    # merging them. app-config.local.yaml disables page:kubernetes — the
    # standalone Kubernetes route renders the entity Kubernetes tab outside any
    # entity context and dies with "Entity context is not available". Dropping
    # the entry here silently brings that crash back, so it is repeated.
    # Anything added to an earlier layer's app.extensions must be added here too.
    - page:kubernetes:
        disabled: true
    - page:custom-pages/ai-assistant:
        disabled: ${kagent_disabled}
    - page:custom-pages/ai-search:
        disabled: ${kagent_disabled}
    - page:custom-pages/approvals:
        disabled: ${kagent_disabled}
    - page:custom-pages/kagent-platform:
        disabled: ${kagent_disabled}
    - page:custom-pages/mlflow-platform:
        disabled: ${mlflow_disabled}
    - page:custom-pages/langfuse-platform:
        disabled: ${lf_disabled}
    - page:custom-pages/litellm-spend:
        disabled: ${litellm_disabled}

aiStack:
  enabled: ${enabled}
EOF
}

# ── Backstage ConfigMaps (AWS/EKS) ────────────────────────────────────────────
# Generates the two ConfigMaps the in-cluster Backstage mounts as its --config
# layers (see aws/backstage/deployment.yaml) directly from the source files.
#
# Usage: apply_backstage_configmaps [kubectl-context]
#
# These used to live as a hand-maintained second copy of both config files
# embedded in a committed kubernetes/backstage/configmap.yaml (now deleted).
# Since AWS reads *only* the
# ConfigMaps, editing backstage/app-config*.yaml had no effect there, and the
# copies silently rotted:
#
#   - the base copy still used the broken `custom-pages/page:ai-assistant`
#     extension ID format (correct is `page:custom-pages/ai-assistant`), so
#     every AI gating flag was inert, and it carried no `aiStack` key at all;
#   - the AWS copy declared a one-entry `catalog.locations`, which — because
#     Backstage replaces arrays rather than merging them — wiped all 17 file
#     locations from the base layer. hello-service, the APIs, groups, domains
#     and ML experiments were all missing from the catalog on EKS.
#
# Generating removes the whole class of bug. There is nothing to keep in sync.
apply_backstage_configmaps() {
  local ctx="${1:-}"
  local root="${ROOT_DIR:-${REPO_ROOT:-$(pwd)}}"
  local -a ctx_args=()
  [[ -n "$ctx" ]] && ctx_args=(--context "$ctx")

  local base="${root}/backstage/app-config.yaml"
  local aws="${root}/backstage/app-config.aws.yaml"
  [[ -f "$base" ]] || { err "missing ${base}"; return 1; }
  [[ -f "$aws"  ]] || { err "missing ${aws}";  return 1; }

  # --dry-run=client needs no cluster; the context applies to `kubectl apply`.
  #
  # ${ctx_args[@]+"${ctx_args[@]}"}, not "${ctx_args[@]}". macOS ships bash 3.2,
  # where expanding an EMPTY array under `set -u` is an "unbound variable" error:
  #   scripts/lib.sh: line 1060: ctx_args[@]: unbound variable
  # ctx_args is only populated when a kube-context argument is passed, and the AWS
  # path passes none — so bootstrap.sh aborted here on every Mac, right after
  # Backstage's configmaps and before Phases 5.7, 5.8, 6a, 6b and 6. The AI/ML
  # platform was simply never reached. The `+` form expands to nothing when the
  # array is empty and to the properly quoted elements otherwise, on both bash 3.2
  # and 5.x. Observed 2026-08-12.
  kubectl create configmap backstage-base-config -n backstage \
    --from-file=app-config.yaml="$base" \
    --dry-run=client -o yaml | kubectl apply ${ctx_args[@]+"${ctx_args[@]}"} -f -
  # Render the AWS config rather than applying it verbatim.
  #
  # Applying the repo file directly is correct on a cold bootstrap, because the
  # substitutions follow immediately. It is wrong on every warm re-run: three of
  # the six *_ALB_URL placeholders and the whole AI enabled-state are owned by
  # bootstrap-ai.sh, which only runs with --with-ai. So `bootstrap.sh` against a
  # cluster that already has the AI layer would reset the KAgent/MLflow/Langfuse
  # URLs to literal placeholders, flip aiStack.enabled back to false and
  # re-disable the AI pages — hiding features that are still installed and
  # running. Observed against a live cluster 2026-08-14.
  #
  # The renderer carries those values forward from the ConfigMap already in the
  # cluster. Whatever this run does re-derive still overwrites afterwards, and on
  # a cold bootstrap there is no live ConfigMap so it is a straight passthrough.
  local live_dump rendered
  live_dump="$(mktemp)"; rendered="$(mktemp)"
  kubectl get configmap backstage-config -n backstage ${ctx_args[@]+"${ctx_args[@]}"} \
    -o jsonpath='{.data.app-config\.aws\.yaml}' 2>/dev/null > "$live_dump" || true

  if python3 "${root}/scripts/render-backstage-config.py" \
       --repo-file "$aws" --live-file "$live_dump" > "$rendered"; then
    kubectl create configmap backstage-config -n backstage \
      --from-file=app-config.aws.yaml="$rendered" \
      --dry-run=client -o yaml | kubectl apply ${ctx_args[@]+"${ctx_args[@]}"} -f -
  else
    # Never fall back to the raw file — that is the clobber this exists to
    # prevent. Leaving the existing ConfigMap in place is the safe failure.
    rm -f "$live_dump" "$rendered"
    err "Could not render app-config.aws.yaml — leaving the existing ConfigMap untouched."
    return 1
  fi
  rm -f "$live_dump" "$rendered"
}
