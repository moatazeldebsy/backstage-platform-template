#!/usr/bin/env bash
# bootstrap-ai.sh — Install the AI/ML/MCP platform stack.
# Run after bootstrap-local.sh (local Kind) or bootstrap.sh (AWS/EKS).
#
# Usage: ./scripts/bootstrap-ai.sh [OPTIONS]
#
# Options:
#   --aws              Deploy to AWS/EKS instead of local Kind
#   --region <region>  AWS region (default: us-east-1, used with --aws)
#   --cluster <name>   EKS cluster name (default: idp-mvp, used with --aws)
#   --skip-mlflow      Skip MLflow tracking server
#   --langfuse         Deploy Langfuse (LLM observability) and export KAgent
#                       traces to it. ON BY DEFAULT on both local and --aws, so
#                       the local stack matches what you ship. The chart pulls
#                       Postgres, ClickHouse, Valkey and MinIO (6 pods / ~2.4Gi);
#                       budget for that on a single-node Kind cluster. The flag
#                       is kept for explicitness and for re-enabling after a
#                       --skip-langfuse run.
#   --skip-langfuse    Skip Langfuse on either target (lighter cluster)
#   --langfuse-keys-only
#                      Do nothing except (re)distribute the Langfuse project key
#                       pair into every namespace labelled idp.io/langfuse=enabled,
#                       then exit. Run this after labelling a namespace that was
#                       created since the last full bootstrap — it is what makes a
#                       scaffolded service's tracing start working.
#   --skip-kagent      Skip KAgent CRDs and Helm install
#   --skip-mcp         Skip IDP/QA/Contract MCP Server build and deploy
#   --skip-argo-workflows
#                      Skip Argo Workflows. Costs ~5m of the install. You lose
#                       the ml-training-pipeline and llm-eval-pipeline
#                       WorkflowTemplates. idp:run-training-job falls back to a plain Job
#                       automatically (without the accuracy gate or the human
#                       approval step). See docs/design/adr-0001-batch-orchestration.md
#   --agents <list>    Comma-separated KAgent agents to install. Default is the
#                       six historical agents: idp,qa,release,cost,platform,contract
#                       Also available (not installed by default):
#                       incident,security,onboarding
#                       Special values: "all" (every agent), "none" (KAgent
#                       runtime with no agents at all), "list" (print and exit).
#                       Each agent is one pod; narrow this on a small machine.
#                       Agents not selected are pruned, so re-running with a
#                       shorter list removes the ones you dropped.
#   --gateway          Deploy the AI Gateway (agentgateway, standalone) — one
#                       multiplexed MCP endpoint in front of the eight MCP
#                       servers, with tool names left unprefixed. ON BY DEFAULT:
#                       every agent's single RemoteMCPServer points at it, so
#                       skipping it leaves the agents with no tools. The flag is
#                       kept for explicitness and for re-enabling after a
#                       --skip-gateway run. ~9Mi. See docs/design/adr-0007-ai-gateway.md
#   --skip-gateway     Skip the AI Gateway. Only useful for debugging the MCP
#                       servers directly — the agents will not work without it.
#   --litellm          Deploy LiteLLM as the model backend behind the AI Gateway
#                       (Anthropic + Bedrock, virtual keys, spend tracking). ON BY
#                       DEFAULT on both local and --aws: every model the AI
#                       Gateway serves points at LiteLLM, so without it agents
#                       have tools but no working model. Costs ~768Mi requested
#                       locally. Needs LITELLM_MASTER_KEY; locally one is
#                       generated into local/.env if it is missing. See
#                       docs/design/adr-0008-litellm-multiprovider-gateway.md
#   --skip-litellm     Don't deploy LiteLLM. The AI Gateway still starts and
#                       serves MCP tools, but every model call fails.
#   --adp              Also deploy Agentic Development Platform (ADP) components
#                       (see docs/agentic-platform.md) on top of the base AI/ML stack
#   --destroy          Remove AI/ML components only (keeps core platform running)

set -euo pipefail

DEPLOY_MODE="local"
AWS_REGION="${AWS_REGION:-us-east-1}"
CLUSTER_NAME="${CLUSTER_NAME:-idp-mvp}"
SKIP_MLFLOW=false
SKIP_ARGO_WORKFLOWS=false
# Tri-state on purpose: "" means "not specified". A plain true/false default
# could not tell "user passed --skip-langfuse" apart from "user said nothing".
#
# It resolves to ON for BOTH targets — see the block above the `if [[ -z
# "$LANGFUSE" ]]` test further down, which is the only place that decides. This
# comment used to say "off for local", which was wrong and expensive to believe:
# Langfuse is six pods and ~2.4Gi, and someone budgeting a local cluster on that
# sentence would be short by that much.
LANGFUSE=""
SKIP_KAGENT=false
SKIP_MCP=false
ADP=false
# Self-hosted small model. Off by default: the image plus a resident model is
# ~4GB on top of the platform, and everything runs fine against hosted APIs
# without it. Exists so the agents can be tried with no API key at all.
OLLAMA=false
# On by default: every agent's single RemoteMCPServer points at it, so a
# cluster without the gateway is a cluster whose agents have no tools.
GATEWAY=true
# Tri-state, same reasoning as LANGFUSE above: "" means "not specified", so the
# default can differ by DEPLOY_MODE (resolved after arg parsing, below) without
# losing track of an explicit --litellm/--skip-litellm.
LITELLM=""
# Which KAgent agents to install. Empty means "not specified" -> the historical
# default set (see AGENTS_DEFAULT below). Each agent is one Deployment running a
# Python runtime, so this is the main lever for fitting the AI layer on a small
# machine: on an 8-CPU laptop the full default set can saturate the node and
# leave agents stuck un-ready. Toolservers are RemoteMCPServer CRs (zero pods),
# so they are always applied and never need selecting.
AGENTS=""
DESTROY=false
FORCE_BUILD=false
LANGFUSE_KEYS_ONLY=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --aws)          DEPLOY_MODE="aws"; shift ;;
    --region)       AWS_REGION="$2"; shift 2 ;;
    --cluster)      CLUSTER_NAME="$2"; shift 2 ;;
    --skip-mlflow)  SKIP_MLFLOW=true; shift ;;
    --skip-argo-workflows) SKIP_ARGO_WORKFLOWS=true; shift ;;
    --langfuse)     LANGFUSE=true; shift ;;
    --skip-langfuse) LANGFUSE=false; shift ;;
    --langfuse-keys-only) LANGFUSE_KEYS_ONLY=true; shift ;;
    --skip-kagent)  SKIP_KAGENT=true; shift ;;
    --skip-mcp)     SKIP_MCP=true; shift ;;
    --agents)
      # Guard the value: bare "--agents" would otherwise die with an opaque
      # "$2: unbound variable" under set -u.
      if [[ $# -lt 2 || "$2" == --* ]]; then
        echo "--agents requires a value, e.g. --agents idp,qa (or: all, none, list)" >&2
        exit 1
      fi
      AGENTS="$2"; shift 2 ;;
    --adp)          ADP=true; shift ;;
    --ollama)       OLLAMA=true; shift ;;
    --gateway)      GATEWAY=true; shift ;;
    --skip-gateway) GATEWAY=false; shift ;;
    --litellm)      LITELLM=true; shift ;;
    --skip-litellm) LITELLM=false; shift ;;
    --destroy)      DESTROY=true; shift ;;
    --force-build)  FORCE_BUILD=true; shift ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

# ── Agent selection: resolve and validate before doing any work ──────────────
# Every agent is one Deployment running a Python runtime, so this is the main
# lever for fitting the AI layer on a small machine. Toolservers are
# RemoteMCPServer CRs (zero pods) and are derived from the selection further
# down, so they never need selecting.
# Resolved here rather than at install time so that a typo fails in the first
# second instead of twenty minutes into MLflow and Langfuse.
AGENTS_DEFAULT="idp,qa,release,cost,platform,contract"
AGENTS_ALL="idp,qa,release,cost,platform,contract,incident,security,onboarding,provisioning"

if [[ "${AGENTS:-}" == "list" ]]; then
  echo "Available KAgent agents (one pod each):"
  for _a in ${AGENTS_ALL//,/ }; do
    case ",$AGENTS_DEFAULT," in
      *",$_a,"*) echo "  $_a  (installed by default)" ;;
      *)         echo "  $_a" ;;
    esac
  done
  echo
  echo "Usage: --agents idp,qa   |   --agents all   |   --agents none"
  exit 0
fi

case "${AGENTS:-}" in
  "")   AGENTS_SELECTED="$AGENTS_DEFAULT" ;;
  all)  AGENTS_SELECTED="$AGENTS_ALL" ;;
  none) AGENTS_SELECTED="" ;;
  *)    AGENTS_SELECTED="$AGENTS" ;;
esac

for _a in ${AGENTS_SELECTED//,/ }; do
  case ",$AGENTS_ALL," in
    *",$_a,"*) ;;
    *) echo "Unknown agent '$_a'. Valid: $AGENTS_ALL" >&2
       echo "Run './scripts/bootstrap-ai.sh --agents list' to see them." >&2
       exit 1 ;;
  esac
done

# Langfuse is part of the platform on BOTH targets. It used to default off
# locally, purely on resource grounds, but that made the local stack quietly
# different from AWS: the AI Observability page and every MCP server's tracing
# had a backend on EKS and nothing behind them on Kind, which is exactly the
# local/AWS asymmetry this repo keeps having to hunt down. A developer running
# the documented local path should get the same platform they ship to.
#
# It is not free -- the chart brings Postgres, ClickHouse, Valkey and MinIO
# (6 pods / ~2.4Gi) -- so --skip-langfuse still works on either target for a
# deliberately lighter cluster.
if [[ -z "$LANGFUSE" ]]; then
  LANGFUSE=true
fi

# On by default on both targets: every model entry in the AI Gateway config
# (kubernetes/ml-platform/ai-gateway.yaml) points at LiteLLM, so a cluster
# without it has agents that can call tools but never get a model reply. It
# used to be off locally to save memory, which left the default local install
# with a non-working AI Assistant. --skip-litellm still opts out.
if [[ -z "$LITELLM" ]]; then
  LITELLM=true
fi

# Pinned chart version. app 3.224.1. Bump deliberately: the chart carries four
# subcharts whose resource defaults are far too large for the local cluster, and
# kubernetes/ml-platform/langfuse-values.yaml tunes them by key name.
LANGFUSE_CHART_VERSION="1.5.41"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${REPO_ROOT}/local/.env"
ROOT_DIR="$REPO_ROOT"

# Source shared helpers (provides append_hosts_file). The loggers below
# intentionally override lib.sh's plain log/warn so AI output stays prefixed
# with [ai], which is used as a visual distinguisher throughout this script.
# shellcheck source=scripts/lib.sh
source "${REPO_ROOT}/scripts/lib.sh"

info()  { echo "  [ai] $*"; }
check() { echo "✓ $*"; }
warn()  { echo "  [ai] WARNING: $*" >&2; }
log()   { echo "  [ai] $*"; }
die()   { echo "✗ ERROR: $*" >&2; exit 1; }

# Per-step wall-clock timings, printed as a slowest-first table on exit
# (including on failure). Set IDP_TIMING=0 to silence.
timer_enable_summary

# Where skip-if-unchanged fingerprints for Helm releases and Docker images are
# recorded. Shared with bootstrap-local.sh, which uses the same directory for
# its ArgoCD release fingerprint.
CACHE_DIR="${REPO_ROOT}/.idp-cache"
# Bounded parallelism for MCP server image builds. Deliberately not "all at
# once": these are npm-install-heavy Node builds, and on a local setup they run
# on the *same* few CPUs as the Kind cluster they are being built for. A fixed
# default of 4 was too aggressive on a 6-CPU VM — the builds competed with the
# cluster for CPU, and on one --adp run that contention contributed to etcd
# timing out and the API server becoming unreachable mid-deploy.
#
# So scale with what the container runtime actually has, leaving roughly two
# thirds of it for the cluster: 6 CPUs -> 2 jobs, 12 -> 4 (the cap). An explicit
# IDP_BUILD_JOBS always wins, and the probe failing is not fatal — fall back to 2.
_default_build_jobs() {
  local ncpu jobs
  ncpu=$(docker info --format '{{.NCPU}}' 2>/dev/null || echo "")
  [[ "$ncpu" =~ ^[0-9]+$ ]] || { echo 2; return; }
  jobs=$(( ncpu / 3 ))
  (( jobs < 1 )) && jobs=1
  (( jobs > 4 )) && jobs=4
  echo "$jobs"
}
IDP_BUILD_JOBS="${IDP_BUILD_JOBS:-$(_default_build_jobs)}"

# ── Pre-flight ────────────────────────────────────────────────────────────────

command -v kubectl >/dev/null || die "kubectl not found"
command -v helm    >/dev/null || die "helm not found"
command -v docker  >/dev/null || die "docker not found"

# jq, curl and python3 are used by both modes (Langfuse key replication, the
# headless project init, the MCP readiness probes). The --aws path additionally
# shells out to the AWS CLI for ECR, Secrets Manager and RDS/S3 lookups. None of
# these were checked, so a missing tool surfaced as a confusing failure deep into
# a long run rather than immediately.
_missing=()
for _c in jq curl python3 openssl; do
  command -v "$_c" >/dev/null || _missing+=("$_c")
done
if [[ "$DEPLOY_MODE" == "aws" ]]; then
  command -v aws >/dev/null || _missing+=(aws)
fi
[[ ${#_missing[@]} -eq 0 ]] || die "Missing required tools: ${_missing[*]}"

# ── Langfuse key distribution ─────────────────────────────────────────────────
#
# The project key pair is minted in-cluster by the headless init into
# secret/langfuse-init (see "Headless project init" below) and is the only
# credential Langfuse's OTLP ingest accepts. Everything that exports traces —
# KAgent, the MCP servers, scaffolded services — needs it, and Kubernetes
# Secrets are namespace-scoped, so it has to be copied per namespace.
#
# Opt-in by label rather than by a hardcoded namespace list: a service scaffolded
# through enable-langfuse-tracing lands in a namespace this script has never
# heard of, and asking a developer to edit a bootstrap script to turn on their
# own tracing is not self-service.

# In-cluster OTLP ingest URL. A COMPLETE path, deliberately not a base for
# OTEL_EXPORTER_OTLP_ENDPOINT: exporters append /v1/traces to that variable,
# which would yield .../otel/v1/traces/v1/traces and a silent 404. The consumers
# read it as LANGFUSE_OTLP_ENDPOINT and pass it through verbatim (see the
# `url:` note in services/*-mcp-server/src/telemetry.ts).
LANGFUSE_OTLP_ENDPOINT="http://langfuse-web.ml-platform.svc.cluster.local:3000/api/public/otel/v1/traces"

# Namespaces carrying this label get a `langfuse-otel` Secret.
LANGFUSE_NS_LABEL="idp.io/langfuse=enabled"

# Reads the key pair into _LF_PK / _LF_SK / _LF_BASIC. Single source for every
# consumer below so the Basic-auth encoding cannot drift between them.
_langfuse_read_keys() {
  kubectl get secret langfuse-init -n ml-platform >/dev/null 2>&1 || return 1
  _LF_PK=$(kubectl get secret langfuse-init -n ml-platform \
    -o jsonpath='{.data.LANGFUSE_INIT_PROJECT_PUBLIC_KEY}' | base64 -d)
  _LF_SK=$(kubectl get secret langfuse-init -n ml-platform \
    -o jsonpath='{.data.LANGFUSE_INIT_PROJECT_SECRET_KEY}' | base64 -d)
  [[ -n "$_LF_PK" && -n "$_LF_SK" ]] || return 1
  # tr -d '\n' matters: `base64` wraps at 76 columns on GNU coreutils, and a
  # newline inside an HTTP header value makes every export fail with a 400.
  _LF_BASIC=$(printf '%s:%s' "$_LF_PK" "$_LF_SK" | base64 | tr -d '\n')
  return 0
}

# Copy the key pair into every labelled namespace as secret/langfuse-otel.
# Idempotent — apply-always rather than create-if-absent, because unlike
# langfuse-secrets (whose salt must never be regenerated) these are copies whose
# source of truth lives elsewhere.
#
# Sets _LANGFUSE_KEYS_CHANGED=true when the key pair differs from the last run
# recorded in CACHE_DIR (including "no prior record" — first time the keys
# exist at all). `envFrom.secretRef` only reads a Secret at pod creation, so a
# Deployment that was already running before this Secret existed/changed will
# never pick it up on its own (see rollout-restart note printed below); the
# caller uses this flag, after MCP servers are (re)deployed in step 6, to
# force a restart of anything that could otherwise be left with stale/missing
# Langfuse env vars. Without this, a namespace's first-ever Langfuse key
# distribution silently misses every pod that predates it.
_LANGFUSE_KEYS_CHANGED=false
_replicate_langfuse_keys() {
  local ns_list ns count=0
  _langfuse_read_keys || {
    warn "secret/langfuse-init not found in ml-platform — Langfuse is not deployed yet. Run ./scripts/bootstrap-ai.sh --langfuse first."
    return 1
  }

  local _lf_fp_file="${CACHE_DIR}/langfuse-keys.fingerprint"
  local _lf_fp
  _lf_fp=$(printf '%s:%s' "$_LF_PK" "$_LF_SK" | _sha256_stdin)
  if [[ "$(cat "$_lf_fp_file" 2>/dev/null || true)" != "$_lf_fp" ]]; then
    _LANGFUSE_KEYS_CHANGED=true
  fi

  ns_list=$(kubectl get namespaces -l "$LANGFUSE_NS_LABEL" \
    -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)

  if [[ -z "$ns_list" ]]; then
    info "  No namespaces labelled ${LANGFUSE_NS_LABEL} — nothing to distribute."
    info "  Label one with: kubectl label namespace <ns> ${LANGFUSE_NS_LABEL}"
    return 0
  fi

  while IFS= read -r ns; do
    [[ -n "$ns" ]] || continue
    kubectl create secret generic langfuse-otel -n "$ns" \
      --from-literal=LANGFUSE_OTLP_ENDPOINT="$LANGFUSE_OTLP_ENDPOINT" \
      --from-literal=LANGFUSE_PUBLIC_KEY="$_LF_PK" \
      --from-literal=LANGFUSE_SECRET_KEY="$_LF_SK" \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    info "  langfuse-otel → namespace ${ns}"
    count=$((count + 1))
  done <<< "$ns_list"

  mkdir -p "$CACHE_DIR"
  printf '%s' "$_lf_fp" > "$_lf_fp_file"

  check "Langfuse keys distributed to ${count} namespace(s)"
  if [[ "$_LANGFUSE_KEYS_CHANGED" == "true" ]]; then
    info "  Key pair changed since the last run — workloads already running in"
    info "  these namespaces will be rolled to pick it up (see step 6b below)."
  fi
  return 0
}

# Called after step 6 has (re)deployed the MCP servers. Deployments that step
# 6 skipped via its own unchanged-fingerprint fast path never got a fresh pod,
# so if the Langfuse key pair changed this run, force a rollout restart on
# every Deployment in each Langfuse-labelled namespace. Restarting a
# Deployment step 6 *did* just (re)create is a harmless no-op-ish extra
# rollout, not worth the complexity of tracking which ones to skip.
_restart_workloads_for_langfuse_keys() {
  [[ "$_LANGFUSE_KEYS_CHANGED" == "true" ]] || return 0
  local ns_list ns deploy
  ns_list=$(kubectl get namespaces -l "$LANGFUSE_NS_LABEL" \
    -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)
  [[ -n "$ns_list" ]] || return 0

  info "Restarting workloads to pick up the new Langfuse key pair..."
  while IFS= read -r ns; do
    [[ -n "$ns" ]] || continue
    while IFS= read -r deploy; do
      [[ -n "$deploy" ]] || continue
      kubectl rollout restart "$deploy" -n "$ns" >/dev/null 2>&1 || true
    done < <(kubectl get deployment -n "$ns" -o name 2>/dev/null)
  done <<< "$ns_list"
  check "Langfuse-dependent workloads restarted"
}

# AWS only. Mirrors the pair into Secrets Manager so teams who prefer pure
# GitOps can consume it through an ExternalSecret instead of this script.
# Locally there is no External Secrets install (bootstrap.sh, not
# bootstrap-local.sh, is what installs it), so the label path above is the only
# mechanism there.
# Langfuse ships a built-in model price table, but a pinned chart's table is
# frozen at its release date — this build stops at claude-opus-4-8. A trace on a
# newer model still records tokens and latency correctly, but Langfuse cannot
# price it, so `calculatedTotalCost` is 0 and every cost column reads $0.00.
# That looks exactly like broken instrumentation, so seed the missing entries.
#
# Prices are per TOKEN (list $/MTok ÷ 1e6).
#
# NOTE the schema asymmetry: Langfuse's built-in entries expose a rich `prices`
# map (cache-write and cache-read tiers), but the CREATE endpoint only accepts
# the older `unit` + `inputPrice`/`outputPrice` form — posting a `prices` map is
# a 400 complaining about a missing `unit`. Seeded models therefore price
# ordinary input/output only; cached tokens fall back to the input price rather
# than the discounted cache rate, so a cache-heavy workload reads slightly high.
# Add the tiers by hand in the Langfuse UI if that matters to you.
_seed_langfuse_model_prices() {
  local url="$1"
  command -v curl >/dev/null || return 0
  _langfuse_read_keys || return 0

  # modelName|inputPricePerToken|outputPricePerToken
  local specs=(
    "claude-opus-5|0.000005|0.000025"
    "claude-sonnet-5|0.000003|0.000015"
    "claude-fable-5|0.00001|0.00005"
  )

  # The models endpoint caps `limit` at 100 (a larger value is a 400) and this
  # build ships ~170 definitions, so the existence check MUST paginate — a
  # single page silently misses entries and re-seeds duplicates on every run.
  local existing="" page=1 body pages
  while :; do
    body=$(curl -fsS -u "${_LF_PK}:${_LF_SK}" "${url}/api/public/models?limit=100&page=${page}" 2>/dev/null) || {
      warn "  Could not read Langfuse model prices — skipping price seeding."
      return 0
    }
    existing+="$body"
    pages=$(printf '%s' "$body" | python3 -c \
      'import json,sys; print(json.load(sys.stdin).get("meta",{}).get("totalPages",1))' 2>/dev/null || echo 1)
    (( page >= pages )) && break
    page=$((page + 1))
  done

  local seeded=0

  for spec in "${specs[@]}"; do
    IFS='|' read -r _m _in _out <<< "$spec"
    # Already known (built-in, or seeded by a previous run) — leave it alone.
    # Langfuse allows duplicate definitions, so without this every run would add
    # another copy of the same model.
    if printf '%s' "$existing" | grep -q "\"modelName\":\"${_m}\""; then continue; fi

    # matchPattern mirrors Langfuse's own convention so Bedrock/Vertex-prefixed
    # ids for the same model resolve to this entry too.
    curl -fsS -u "${_LF_PK}:${_LF_SK}" -X POST "${url}/api/public/models" \
      -H 'content-type: application/json' \
      -d "{
        \"modelName\": \"${_m}\",
        \"matchPattern\": \"(?i)^((anthropic/)?${_m}|(eu\\\\.|us\\\\.|apac\\\\.|global\\\\.)?anthropic\\\\.${_m}(-v1(:0)?)?)$\",
        \"tokenizerId\": \"claude\",
        \"unit\": \"TOKENS\",
        \"inputPrice\": ${_in},
        \"outputPrice\": ${_out}
      }" >/dev/null 2>&1 && { info "  priced ${_m}"; seeded=$((seeded + 1)); } \
        || warn "  Could not seed a price for ${_m} — cost will show \$0.00 for it."
  done

  if (( seeded > 0 )); then
    check "Seeded ${seeded} model price definition(s) in Langfuse"
    info "  Note: pricing is applied at ingest, so traces recorded BEFORE this still show \$0.00."
  fi
}

_mirror_langfuse_keys_to_secrets_manager() {
  [[ "$DEPLOY_MODE" == "aws" ]] || return 0
  command -v aws >/dev/null || { warn "aws CLI not found — skipping the Secrets Manager mirror."; return 0; }

  local payload
  payload=$(printf '{"LANGFUSE_OTLP_ENDPOINT":"%s","LANGFUSE_PUBLIC_KEY":"%s","LANGFUSE_SECRET_KEY":"%s"}' \
    "$LANGFUSE_OTLP_ENDPOINT" "$_LF_PK" "$_LF_SK")

  if aws secretsmanager describe-secret --secret-id "idp-mvp/langfuse/project-keys" \
       --region "$AWS_REGION" >/dev/null 2>&1; then
    aws secretsmanager put-secret-value --secret-id "idp-mvp/langfuse/project-keys" \
      --region "$AWS_REGION" --secret-string "$payload" >/dev/null
  else
    aws secretsmanager create-secret --name "idp-mvp/langfuse/project-keys" \
      --region "$AWS_REGION" --secret-string "$payload" \
      --description "Langfuse project API keys — mirrored by bootstrap-ai.sh for ExternalSecret consumers" >/dev/null
  fi
  check "Langfuse keys mirrored to Secrets Manager (idp-mvp/langfuse/project-keys)"
}

# ── AI Gateway auth ───────────────────────────────────────────────────────────
# Each agent shows the gateway its own signed token (agent-token.sh), and the
# gateway shows the MCP servers a shared secret. All of it is created once and
# kept: a re-run only changes what is missing or stale.
#
# Every function returns non-zero on any failure, and a failed lookup is never
# read as "missing". Call them with `|| die`. Nothing here prints a key or a
# token, or passes one as an argument.
# shellcheck source=scripts/agent-token.sh
source "${REPO_ROOT}/scripts/agent-token.sh"

_GATEWAY_TARGETS="idp qa contract github argocd cost incident security"
# Set by _ensure_agent_signing_key. The key file is removed on exit.
_AGENT_KEY_FILE=""

# Prints one value of a Secret, or nothing if it doesn't exist.
_secret_value() { # namespace secret key
  local encoded
  encoded="$(kubectl get secret "$2" -n "$1" --ignore-not-found \
    -o go-template="{{with .data}}{{with index . \"$3\"}}{{.}}{{end}}{{end}}")" || return 1
  printf '%s' "$encoded" | base64 -d
}

# Writes stdin to a Secret. --destroy finds these Secrets by the label.
# When a patch fails, kubectl prints it, value included: those lines are dropped.
_put_secret() { # namespace secret key
  local err
  err="$(kubectl create secret generic "$2" -n "$1" --from-file="$3=/dev/stdin" --dry-run=client -o yaml \
    | kubectl label --local -f - idp.io/gateway-auth=true -o yaml \
    | kubectl apply -f - 2>&1 >/dev/null)" && return 0
  printf '%s\n' "$err" | grep -v '{' >&2 || true
  if [[ "$err" == *"field is immutable"* ]]; then
    echo "Secret ${1}/${2} can't be changed. Delete it, then re-run: kubectl delete secret ${2} -n ${1}" >&2
  fi
  return 1
}

# A pod reads a Secret only when it starts, and kagent-controller doesn't notice
# a changed token. So a Deployment is marked before its credentials change, and
# the mark goes once it has restarted: a run that stops in between leaves the
# restart to the next one. One that doesn't exist yet needs no restart.
_mark_restart() { # namespace deployment
  local found
  found="$(kubectl get deployment "$2" -n "$1" --ignore-not-found -o name)" || return 1
  [[ -z "$found" ]] || kubectl annotate deployment "$2" -n "$1" idp.io/restart-pending=true --overwrite >/dev/null
}

_restart_mark() { # namespace deployment; prints the mark, if any
  kubectl get deployment "$2" -n "$1" --ignore-not-found \
    -o 'jsonpath={.metadata.annotations.idp\.io/restart-pending}'
}

_restart_if_marked() { # namespace deployment
  local mark
  mark="$(_restart_mark "$1" "$2")" || return 1
  [[ -n "$mark" ]] || return 0
  kubectl rollout restart "deployment/$2" -n "$1" >/dev/null || return 1
  kubectl annotate deployment "$2" -n "$1" idp.io/restart-pending- >/dev/null || return 1
  info "  Restarted ${2} to pick up its new credentials or image"
}

# The key that signs agent tokens, and the public half the gateway checks with.
_ensure_agent_signing_key() {
  local jwks current
  _AGENT_KEY_FILE="$(mktemp "${TMPDIR:-/tmp}/agent-key.XXXXXX")" || return 1
  _secret_value kagent agent-token-signing-key private.pem > "$_AGENT_KEY_FILE" || return 1
  if [[ ! -s "$_AGENT_KEY_FILE" ]]; then
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 > "$_AGENT_KEY_FILE" 2>/dev/null || return 1
    [[ -s "$_AGENT_KEY_FILE" ]] || return 1
    _put_secret kagent agent-token-signing-key private.pem < "$_AGENT_KEY_FILE" || return 1
    check "Secret agent-token-signing-key created"
  fi
  jwks="$(agent_token_jwks "$_AGENT_KEY_FILE")" || return 1

  current="$(kubectl get configmap ai-gateway-jwks -n ml-platform --ignore-not-found \
    -o 'jsonpath={.data.jwks\.json}')" || return 1
  [[ "$current" != "$jwks" ]] || return 0
  # The gateway reloads the file itself, but only once the kubelet has synced it.
  _mark_restart ml-platform ai-gateway || return 1
  kubectl create configmap ai-gateway-jwks -n ml-platform --from-literal=jwks.json="$jwks" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null || return 1
  check "ConfigMap ai-gateway-jwks ready"
}

# The secret the gateway sends and the MCP servers require, same in both
# namespaces. Backstage may create Secrets in services-dev, so a value found only
# there is replaced, never adopted. Marks the servers that run without it, for
# _restart_mcp_servers.
_ensure_gateway_secret() {
  local secret current ns target
  secret="$(_secret_value ml-platform mcp-gateway-auth MCP_GATEWAY_TOKEN)" || return 1
  if [[ -z "$secret" ]]; then
    secret="$(openssl rand -hex 32)" || return 1
    [[ -n "$secret" ]] || return 1
  fi
  for ns in ml-platform services-dev; do
    current="$(_secret_value "$ns" mcp-gateway-auth MCP_GATEWAY_TOKEN)" || return 1
    [[ "$current" != "$secret" ]] || continue
    if [[ "$ns" == "ml-platform" ]]; then
      _mark_restart "$ns" ai-gateway || return 1
    else
      for target in $_GATEWAY_TARGETS; do
        _mark_restart "$ns" "${target}-mcp-server" || return 1
      done
    fi
    printf '%s' "$secret" | _put_secret "$ns" mcp-gateway-auth MCP_GATEWAY_TOKEN || return 1
    check "Secret mcp-gateway-auth ready in ${ns}"
  done
}

# Prints what an image in the local registry consists of, for comparing two.
# The digests themselves don't compare: a rebuild without changes gives the tag
# a new one (the build attestation differs), and a pod reports any digest its
# image was ever pulled under. The platform manifests stay the same.
_image_content() { # host/repo:tag or host/repo@digest
  local ref="${1#*://}" repo
  repo="${ref#*/}"
  case "$repo" in
    *@*) ref="${ref%%/*}/v2/${repo%%@*}/manifests/${repo#*@}" ;;
    *)   ref="${ref%%/*}/v2/${repo%:*}/manifests/${repo##*:}" ;;
  esac
  curl -sf -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://${ref}" | python3 -c '
import hashlib, json, sys
body = sys.stdin.buffer.read()
if not body:
    sys.exit(1)
print(*sorted(m["digest"] for m in json.loads(body).get("manifests", [])
              if m.get("platform", {}).get("os") != "unknown")
      or ["sha256:" + hashlib.sha256(body).hexdigest()])'
}

# Marks a server that doesn't run the image its tag now names. Builds are pushed
# under the same tag, so nothing else makes its pods pull the new one.
_mark_stale_image() { # deployment
  local image running id want have
  image="$(kubectl get deployment "$1" -n services-dev --ignore-not-found \
    -o 'jsonpath={.spec.template.spec.containers[0].image}')" || return 1
  [[ -n "$image" ]] || return 0
  running="$(kubectl get pods -n services-dev -l "backstage.io/kubernetes-id=$1" \
    -o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{range .status.containerStatuses}}{{if eq .name "service-template"}}{{.imageID}}{{"\n"}}{{end}}{{end}}{{end}}{{end}}')" || return 1
  if [[ -z "$running" ]]; then
    warn "${1}: no running pod, so its image was not compared with the registry."
    return 0
  fi
  if ! want="$(_image_content "$image")"; then
    warn "${1}: could not read ${image} from the registry, so it may run an old image."
    return 0
  fi
  while IFS= read -r id; do
    if ! have="$(_image_content "$id")"; then
      warn "${1}: its running image is not in the registry, so it may be old. To update it: kubectl rollout restart deployment/${1} -n services-dev"
    elif [[ "$have" != "$want" ]]; then
      _mark_restart services-dev "$1"
      return
    fi
  done <<< "$running"
}

# One restart for both reasons: new credentials and a new image. On AWS the pods
# run commit tags that only CI pushes, so there is no image to compare.
_restart_mcp_servers() {
  local dep target
  if [[ "$DEPLOY_MODE" != "aws" && "$SKIP_MCP" != "true" ]]; then
    for dep in "${MCP_SERVICES[@]}"; do
      _mark_stale_image "$dep" || return 1
    done
  fi
  for dep in "${MCP_SERVICES[@]}"; do
    _restart_if_marked services-dev "$dep" || return 1
  done
  # incident and security are in MCP_SERVICES only with --adp.
  for target in $_GATEWAY_TARGETS; do
    _restart_if_marked services-dev "${target}-mcp-server" || return 1
  done
}

# Calls each server's /mcp without the secret, which must give 401. From inside
# its own pod, where no NetworkPolicy is in the way. Adds a line to
# _MCP_AUTH_PROBLEMS for every other outcome.
_MCP_AUTH_PROBLEMS=()
_check_mcp_auth() {
  local target dep found code hint="" js
  js='fetch(`http://127.0.0.1:${process.argv[1]}/mcp`, {method: "POST",
    headers: {"content-type": "application/json", accept: "application/json, text/event-stream"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list"}),
    signal: AbortSignal.timeout(10000)})
    .then(r => { console.log(r.status); process.exit(0); },
          e => { console.error(String(e.cause || e)); process.exit(1); })'
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    hint=" On AWS the image changes when CI has built main and updated the tag in helm-values-aws.yaml."
  fi
  _MCP_AUTH_PROBLEMS=()
  for target in $_GATEWAY_TARGETS; do
    dep="${target}-mcp-server"
    if ! found="$(kubectl get deployment "$dep" -n services-dev --ignore-not-found \
        -o 'jsonpath={.spec.template.spec.containers[0].image} {.spec.template.spec.containers[0].ports[0].containerPort}')"; then
      _MCP_AUTH_PROBLEMS+=("${dep}: could not check it, because kubectl failed.")
      continue
    fi
    if [[ -z "$found" ]]; then
      if [[ " ${MCP_SERVICES[*]} " == *" ${dep} "* ]]; then
        _MCP_AUTH_PROBLEMS+=("${dep}: not deployed, so agents don't get its tools.")
      else
        info "${dep} is not installed (--adp installs it)."
      fi
      continue
    fi
    if ! kubectl rollout status "deployment/${dep}" -n services-dev --timeout 90s >/dev/null; then
      _MCP_AUTH_PROBLEMS+=("${dep}: its rollout did not finish, so old pods may still answer. See: kubectl get po -n services-dev")
    fi
    code="$(kubectl exec "deployment/${dep}" -n services-dev -c service-template -- \
      node -e "$js" "${found##* }" 2>&1)" || code="no answer: ${code##*$'\n'}"
    case "$code" in
      401) ;;
      503) _MCP_AUTH_PROBLEMS+=("${dep}: 503, it has no MCP_GATEWAY_TOKEN, so agents don't get its tools. Most likely ArgoCD still deploys the values on main, from before this change.") ;;
      [0-9][0-9][0-9]) _MCP_AUTH_PROBLEMS+=("${dep}: OPEN. /mcp answers ${code} without the secret. It runs ${found% *}, most likely an image from before the check: ArgoCD deploys the tag on main, or the image was not rebuilt (incident and security are built only with --adp).${hint}") ;;
      *) _MCP_AUTH_PROBLEMS+=("${dep}: could not call /mcp, so it is not known whether it is protected (${code}).") ;;
    esac
  done
  if (( ${#_MCP_AUTH_PROBLEMS[@]} == 0 )); then
    check "MCP servers refuse calls without the gateway's secret"
  else
    _warn_mcp_auth
  fi
}

_warn_mcp_auth() {
  local problem
  (( ${#_MCP_AUTH_PROBLEMS[@]} > 0 )) || return 0
  warn "MCP servers that did not refuse a call without the gateway's secret (expected 401):"
  for problem in "${_MCP_AUTH_PROBLEMS[@]}"; do
    warn "  ${problem}"
  done
}

# Secret <name>-gateway-token in kagent, reissued only when stale
# (agent_token_stale).
_ensure_agent_token() { # name tools-json
  local current token
  current="$(_secret_value kagent "${1}-gateway-token" authorization)" || return 1
  if [[ "$current" == "Bearer "* ]] && ! agent_token_stale "${current#Bearer }" "$1" "$2" "$_AGENT_KEY_FILE"; then
    return 0
  fi
  token="$(agent_token_sign "$_AGENT_KEY_FILE" "$1" "$2")" || return 1
  [[ -n "$token" ]] || return 1
  _mark_restart kagent kagent-controller || return 1
  printf 'Bearer %s' "$token" | _put_secret kagent "${1}-gateway-token" authorization || return 1
  info "  Issued a gateway token for ${1}"
}

# Reads an Agent, or a list of them, as JSON. Prints one line for each that uses
# the ai-gateway RemoteMCPServer: namespace, name, its toolNames as JSON, and the
# JSON patch that makes it send its token (empty if it already does).
_gateway_agents() {
  python3 -c '
import json, sys
doc = json.load(sys.stdin)
for agent in doc["items"] if "items" in doc else [doc]:
    meta = agent["metadata"]
    if meta.get("deletionTimestamp"):
        continue
    want = {"name": "Authorization", "valueFrom": {
        "type": "Secret", "name": meta["name"] + "-gateway-token", "key": "authorization"}}
    names, patch, uses = set(), [], False
    for i, tool in enumerate((agent["spec"].get("declarative") or {}).get("tools") or []):
        server = tool.get("mcpServer") or {}
        if (tool.get("type") != "McpServer" or server.get("name") != "ai-gateway"
                or server.get("kind") != "RemoteMCPServer"):
            continue
        uses = True
        names.update(server.get("toolNames") or [])
        path = "/spec/declarative/tools/%d" % i
        headers = tool.get("headersFrom") or []
        found = [j for j, h in enumerate(headers) if h["name"].lower() == "authorization"]
        if not headers:
            op = {"op": "add", "path": path + "/headersFrom", "value": [want]}
        elif not found:
            op = {"op": "add", "path": path + "/headersFrom/-", "value": want}
        elif headers[found[0]] != want:
            op = {"op": "replace", "path": path + "/headersFrom/%d" % found[0], "value": want}
        else:
            continue
        # Fails if the list changed since it was read.
        patch += [{"op": "test", "path": path + "/mcpServer/name", "value": "ai-gateway"}, op]
    if uses:
        print(meta["namespace"], meta["name"], json.dumps(sorted(names)),
              json.dumps(patch) if patch else "", sep="\t")
'
}

# Issues the tokens of the agents in these manifests, before they are applied.
_ensure_manifest_tokens() { # manifest...
  local file json line ns name tools patch
  for file in "$@"; do
    # --local reads the file without asking the cluster. The label is discarded.
    json="$(kubectl label --local -f "$file" idp.io/parsed=true -o json)" || return 1
    line="$(printf '%s' "$json" | _gateway_agents)" || return 1
    [[ -n "$line" ]] || continue
    IFS=$'\t' read -r ns name tools patch <<< "$line"
    _ensure_agent_token "$name" "$tools" || return 1
  done
}

# The same for every other Agent in kagent, such as scaffolded ones, and makes
# those that don't send their token yet do so. A token only carries the agent's
# name, so an Agent in another namespace could pass for a platform agent: it
# gets none.
_ensure_cluster_agent_tokens() {
  local json agents ns name tools patch elsewhere=""
  json="$(kubectl get agents.kagent.dev -A -o json)" || return 1
  agents="$(printf '%s' "$json" | _gateway_agents)" || return 1
  while IFS=$'\t' read -r ns name tools patch; do
    [[ -n "$ns" ]] || continue
    if [[ "$ns" != "kagent" ]]; then
      elsewhere="${elsewhere} ${ns}/${name}"
      continue
    fi
    # That name and its Secret belong to the controller, which may list every tool.
    if [[ "$name" == "kagent-controller" ]]; then
      warn "Agent ${ns}/${name} uses a reserved name, so it gets no gateway token and no tools. Rename it."
      continue
    fi
    _ensure_agent_token "$name" "$tools" || return 1
    [[ -n "$patch" ]] || continue
    kubectl patch agents.kagent.dev "$name" -n "$ns" --type=json -p "$patch" >/dev/null || return 1
    info "  Agent ${ns}/${name} now sends its gateway token"
  done <<< "$agents"
  [[ -z "$elsewhere" ]] || warn "Agents outside the kagent namespace get no AI Gateway tools:${elsewhere}"
}

# Backstage signs tokens for the agents it scaffolds. Same delivery as
# APPROVAL_SERVICE_DECIDER_TOKEN below: local/backstage/.env, or a Secret on AWS.
# Locally, a file marks a restart that is still due, like _mark_restart.
_sync_backstage_signing_key() {
  local key current env_file compose containers
  local pending="${CACHE_DIR}/backstage-agent-key.pending"
  key="$(base64 < "$_AGENT_KEY_FILE" | tr -d '\n')" || return 1
  [[ -n "$key" ]] || return 1

  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    current="$(_secret_value backstage backstage-agent-token AGENT_TOKEN_SIGNING_KEY)" || return 1
    if [[ "$current" != "$key" ]]; then
      _mark_restart backstage backstage || return 1
      printf '%s' "$key" | _put_secret backstage backstage-agent-token AGENT_TOKEN_SIGNING_KEY || return 1
      check "Secret backstage-agent-token ready"
    fi
    _restart_if_marked backstage backstage
    return
  fi

  env_file="${REPO_ROOT}/local/backstage/.env"
  touch "$env_file" || return 1
  current="$(sed -n 's/^AGENT_TOKEN_SIGNING_KEY=//p' "$env_file")" || return 1
  if [[ "$current" != "$key" ]]; then
    mkdir -p "$CACHE_DIR" && touch "$pending" || return 1
    sed -i.bak '/^AGENT_TOKEN_SIGNING_KEY=/d' "$env_file" || return 1
    rm -f "${env_file}.bak"
    [[ -z "$(tail -c 1 "$env_file")" ]] || echo >> "$env_file"
    echo "AGENT_TOKEN_SIGNING_KEY=${key}" >> "$env_file" || return 1
    check "AGENT_TOKEN_SIGNING_KEY written to local/backstage/.env"
  fi
  [[ -f "$pending" ]] || return 0

  # Compose reads .env only when it creates the container.
  compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
  [[ "${_provider:-kind}" == "rancher-desktop" ]] && \
    compose="${compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
  if containers="$(docker ps -a --format '{{.Names}}' 2>/dev/null)"; then
    if ! grep -qx "backstage-backstage-1" <<< "$containers"; then
      rm -f "$pending"
      return
    elif $compose up -d --no-build backstage >/dev/null 2>&1; then
      rm -f "$pending" || return 1
      check "Backstage restarted with AGENT_TOKEN_SIGNING_KEY"
      return 0
    fi
  fi
  warn "  Could not recreate Backstage automatically. Re-run this script, or run:"
  warn "    ${compose} up -d --no-build backstage"
}

# ── Keys-only mode ────────────────────────────────────────────────────────────
# Deliberately before the destroy block and everything else: this mode must not
# deploy, build or tear down anything.

if $LANGFUSE_KEYS_ONLY; then
  info "Distributing Langfuse project keys (no deploy)..."
  _replicate_langfuse_keys || exit 1
  _mirror_langfuse_keys_to_secrets_manager
  exit 0
fi

# ── Destroy mode ──────────────────────────────────────────────────────────────

if $DESTROY; then
  info "Tearing down AI/ML platform components (core platform untouched)..."

  # Ingresses first — deleting the namespace races with finalizer cleanup.
  # Only delete ingresses for the active DEPLOY_MODE so a local destroy never
  # touches aws/ manifests (and vice versa).
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    kubectl delete -f "${REPO_ROOT}/aws/kagent/ingress.yaml"                2>/dev/null || true
    kubectl delete -f "${REPO_ROOT}/aws/kagent/ingress-idp-assistant.yaml"  2>/dev/null || true
  else
    kubectl delete -f "${REPO_ROOT}/local/kagent/ingress.yaml"              2>/dev/null || true
    kubectl delete -f "${REPO_ROOT}/local/kagent/ingress-idp-assistant.yaml" 2>/dev/null || true
    kubectl delete -f "${REPO_ROOT}/local/kagent/ingress-agents.yaml"        2>/dev/null || true
  fi

  # KAgent Helm releases + resources
  helm uninstall kagent      --namespace kagent 2>/dev/null || true
  helm uninstall kagent-crds --namespace kagent 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/platform-agent.yaml"  2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/idp-agent.yaml"       2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/qa-agent.yaml"        2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/idp-mcp-server-rbac.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/ai-gateway-toolserver.yaml" 2>/dev/null || true
  # The eight per-server RemoteMCPServer CRs the gateway replaced. Deleted by
  # name, not by -f: their manifests no longer exist in the repo, so a
  # file-based delete silently no-ops and leaves them behind on any cluster
  # bootstrapped before the consolidation.
  kubectl delete remotemcpservers.kagent.dev -n kagent \
    idp-mcp-server qa-mcp-server contract-mcp-server github-mcp-server \
    argocd-mcp-server cost-mcp-server incident-mcp-server security-mcp-server \
    2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/release-agent.yaml"     2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/cost-agent.yaml"        2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/provisioning-agent.yaml" 2>/dev/null || true
  # ADP components (docs/agentic-platform.md) — torn down unconditionally so a
  # destroy always fully cleans up regardless of which --adp phases were applied.
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/incident-agent.yaml"      2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/security-agent.yaml"      2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/security-mcp-server-rbac.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/onboarding-agent.yaml"    2>/dev/null || true
  helm uninstall incident-mcp-server --namespace services-dev 2>/dev/null || true
  helm uninstall security-mcp-server --namespace services-dev 2>/dev/null || true
  helm uninstall approval-service    --namespace services-dev 2>/dev/null || true
  kubectl delete secret incident-mcp-server-secrets -n services-dev 2>/dev/null || true
  kubectl delete secret approval-service-db          -n services-dev 2>/dev/null || true
  kubectl delete secret approval-service-auth        -n services-dev 2>/dev/null || true
  kubectl delete secret backstage-approval-service   -n backstage    2>/dev/null || true
  kubectl delete configmap approval-service-policy   -n services-dev 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig.yaml"         2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-haiku.yaml"   2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-openai.yaml"  2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-sonnet.yaml"  2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-opus.yaml"    2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-bedrock.yaml" 2>/dev/null || true
  helm uninstall agent-event-router --namespace services-dev 2>/dev/null || true
  kubectl delete secret kagent-anthropic -n kagent 2>/dev/null || true
  kubectl delete secret kagent-litellm -n kagent 2>/dev/null || true
  kubectl delete secret llm-eval-litellm -n ml-platform 2>/dev/null || true
  kubectl delete cronworkflow llm-eval-weekly -n ml-platform 2>/dev/null || true
  kubectl delete secret kagent-openai -n kagent 2>/dev/null || true
  # LiteLLM (ADR-0008) — torn down unconditionally, same reasoning as Ollama
  # above: it's opt-in on local but must not be left behind after --destroy.
  kubectl delete -f "${REPO_ROOT}/aws/ml-platform/litellm-external-secret.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/aws/ml-platform/litellm-serviceaccount.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/aws/ml-platform/litellm-pdb.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/local/ml-platform/litellm-ingress.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/ml-platform/litellm.yaml" 2>/dev/null || true
  # Its dedicated Postgres (local only — AWS's RDS instance goes with
  # `terraform destroy`, not this script) and PVC, so a re-run starts clean.
  kubectl delete -f "${REPO_ROOT}/local/ml-platform/litellm-postgres.yaml" 2>/dev/null || true
  kubectl delete pvc litellm-postgres-data -n ml-platform 2>/dev/null || true
  kubectl delete secret litellm-keys -n ml-platform 2>/dev/null || true
  # Residue from the pre-fe4fce2 HTTPS-with-mkcert install. Harmless once the
  # new HTTP-only ingress is applied, but its presence on second machines is a
  # reliable fingerprint of "you upgraded across the TLS removal" — purge it
  # so future debugging sessions don't chase a red herring.
  kubectl delete secret kagent-tls -n kagent 2>/dev/null || true

  # MLflow — shared manifest + env-specific overlay
  kubectl delete -f "${REPO_ROOT}/kubernetes/ml-platform/mlflow.yaml" 2>/dev/null || true
  # Ollama is opt-in but must still be torn down; leaving a 6Gi-limit pod and a
  # 10Gi PVC behind after --destroy is the sort of thing found on a bill later.
  kubectl delete -f "${REPO_ROOT}/kubernetes/ml-platform/ollama.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-ollama.yaml" 2>/dev/null || true
  # AI Gateway — default-on rather than opt-in, but torn down for the same
  # reason as the opt-in components above. Small, but a leftover gateway
  # still holding sessions open against MCP servers that are being torn down is
  # a confusing set of errors to inherit on the next install.
  kubectl delete -f "${REPO_ROOT}/local/ml-platform/ai-gateway-ingress.yaml" 2>/dev/null || true
  kubectl delete -f "${REPO_ROOT}/kubernetes/ml-platform/ai-gateway.yaml" 2>/dev/null || true
  kubectl delete secret ai-gateway-console -n ml-platform 2>/dev/null || true
  # Gateway auth: the signing key, every agent token, and the secret the MCP
  # servers require, in every namespace.
  kubectl delete secret -A -l idp.io/gateway-auth=true 2>/dev/null || true
  kubectl delete configmap ai-gateway-jwks -n ml-platform 2>/dev/null || true
  if [[ "$DEPLOY_MODE" == "local" && -f "${REPO_ROOT}/local/backstage/.env" ]]; then
    sed -i.bak '/^AGENT_TOKEN_SIGNING_KEY=/d' "${REPO_ROOT}/local/backstage/.env" \
      && rm -f "${REPO_ROOT}/local/backstage/.env.bak"
  fi
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    kubectl delete -f "${REPO_ROOT}/aws/ml-platform/mlflow.yaml" 2>/dev/null || true
  fi

  # Langfuse — Helm release. The PVCs behind Postgres/ClickHouse/Valkey/MinIO
  # are NOT reclaimed by `helm uninstall`; they go with the ml-platform
  # namespace delete below. The langfuse-secrets Secret is deleted explicitly
  # because a stale salt/encryption key would make a later reinstall unable to
  # read anything it wrote before.
  helm uninstall langfuse --namespace ml-platform 2>/dev/null || true
  kubectl delete secret langfuse-secrets    -n ml-platform 2>/dev/null || true
  kubectl delete secret langfuse-kagent-otel -n kagent      2>/dev/null || true
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    kubectl delete -f "${REPO_ROOT}/aws/backstage/langfuse-external-secret.yaml" 2>/dev/null || true
  fi

  # KAgent contract resources
  kubectl delete -f "${REPO_ROOT}/kubernetes/kagent/contract-agent.yaml"      2>/dev/null || true

  # MCP servers (services-dev namespace)
  helm uninstall idp-mcp-server      --namespace services-dev 2>/dev/null || true
  helm uninstall qa-mcp-server       --namespace services-dev 2>/dev/null || true
  helm uninstall contract-mcp-server --namespace services-dev 2>/dev/null || true
  helm uninstall github-mcp-server   --namespace services-dev 2>/dev/null || true
  helm uninstall argocd-mcp-server   --namespace services-dev 2>/dev/null || true
  helm uninstall cost-mcp-server     --namespace services-dev 2>/dev/null || true
  # AI-stack service secrets
  kubectl delete secret github-mcp-server-token     -n services-dev 2>/dev/null || true
  kubectl delete secret argocd-mcp-server-token     -n services-dev 2>/dev/null || true
  kubectl delete secret agent-event-router-secrets  -n services-dev 2>/dev/null || true
  # Remove services-dev only if it is now empty
  if [[ -z "$(kubectl get all -n services-dev --ignore-not-found -o name 2>/dev/null)" ]]; then
    kubectl delete namespace services-dev 2>/dev/null || true
  else
    warn "services-dev still has resources — namespace left in place."
  fi

  # Delete namespaces (waits for all pods to terminate).
  # Issue the deletes in background so we can also unblock the namespace
  # controller — a stale APIService anywhere in the cluster (e.g. metrics-server
  # marked False/FailedDiscoveryCheck) freezes every namespace finalizer.
  kubectl delete namespace kagent ml-platform --wait=false 2>/dev/null || true

  # Prune any non-Available APIServices that would stall NamespaceDeletionDiscoveryFailure.
  for svc in $(kubectl get apiservice -o json 2>/dev/null \
      | python3 -c "import json,sys
for i in json.load(sys.stdin).get('items',[]):
  for c in i.get('status',{}).get('conditions',[]):
    if c.get('type')=='Available' and c.get('status')!='True':
      print(i['metadata']['name']); break" 2>/dev/null); do
    warn "Pruning stale APIService $svc (would block namespace deletion)."
    kubectl delete apiservice "$svc" --ignore-not-found 2>/dev/null || true
  done

  # Wait up to 3m for the namespaces to actually disappear.
  #
  # `kubectl get ns kagent ml-platform` exits non-zero (NotFound) the moment
  # either namespace is already gone — which is the common case here, since
  # this destroy already ran once, or the AI stack was only partially
  # installed. Under `set -euo pipefail` that non-zero status survives into
  # `remaining=$(...)` (pipefail keeps the worst exit code even though
  # `wc -l`/`tr` downstream succeed), and a failing command substitution used
  # as a plain assignment DOES trigger errexit — so the whole script died
  # here silently (stderr redirected to /dev/null) before ever reaching the
  # Backstage-restart step below. `|| true` on the assignment neutralizes it;
  # `wc -l` still reports 0 lines correctly either way.
  for _ in $(seq 1 90); do
    remaining=$(kubectl get ns kagent ml-platform --no-headers 2>/dev/null | wc -l | tr -d ' ') || true
    [[ "$remaining" == "0" ]] && break
    sleep 2
  done

  # Hide the AI surfaces again: nothing serves kagent.idp.local or /ai-assistant
  # once this teardown finishes, and a visible-but-dead nav item is worse than
  # an absent one. Backstage reads config only at startup, hence the restart
  # below — writing the overlay alone was not enough (it took a manual
  # `bootstrap-local.sh --start-backstage` to actually apply). Mirrors the
  # restart the "enable" path already does at the bottom of this script.
  write_backstage_ai_overlay false

  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    if kubectl get configmap backstage-config -n backstage &>/dev/null; then
      kubectl get configmap backstage-config -n backstage -o json \
        | python3 -c '
import json, re, sys
cm = json.load(sys.stdin)
key = "app-config.aws.yaml"
body = cm["data"][key]
body = re.sub(
    r"(- (?:page|nav-item|entity-content):custom-pages/[\w-]+:\n\s+disabled: )false",
    r"\1true",
    body,
)
body = re.sub(r"(aiStack:\n\s+enabled: )true", r"\1false", body)
cm["data"][key] = body
json.dump(cm, sys.stdout)
' | kubectl apply -f - >/dev/null \
        && kubectl rollout restart deployment/backstage -n backstage >/dev/null 2>&1 \
        && check "AI surfaces hidden in Backstage (rolling restart triggered)" \
        || warn "Could not hide the Backstage AI surfaces automatically — patch backstage-config manually."
    else
      info "ConfigMap backstage/backstage-config not found — nothing to restart."
    fi
  else
    if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "backstage-backstage-1"; then
      _destroy_provider="${KUBERNETES_PROVIDER:-}"
      if [[ -z "$_destroy_provider" && -f "${ENV_FILE:-}" ]]; then
        _destroy_provider="$(grep '^KUBERNETES_PROVIDER=' "${ENV_FILE}" 2>/dev/null | cut -d= -f2- | tr -d '"')"
      fi
      _destroy_compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
      [[ "${_destroy_provider:-kind}" == "rancher-desktop" ]] && \
        _destroy_compose="${_destroy_compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
      info "Restarting Backstage so it picks up the AI overlay..."
      if $_destroy_compose restart backstage >/dev/null 2>&1; then
        check "AI surfaces hidden in Backstage (AI Assistant, AI Search, Agent Approvals)"
      else
        warn "Could not restart Backstage automatically. The AI pages stay visible until you run:"
        warn "  ${_destroy_compose} restart backstage"
      fi
    else
      info "Backstage is not running — nothing to restart. It will read the hidden"
      info "  overlay next time it starts (./scripts/bootstrap-local.sh --start-backstage)."
    fi
  fi

  info "Done. Re-run ./scripts/bootstrap-ai.sh to reinstall."
  exit 0
fi

if [[ "$DEPLOY_MODE" == "aws" ]]; then
  command -v aws >/dev/null || die "aws CLI not found"
  aws sts get-caller-identity &>/dev/null || die "AWS credentials not configured"
  ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
  REGISTRY="${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${CLUSTER_NAME}"

  # The AI layer's infrastructure — MLflow and Langfuse S3 buckets, their IRSA
  # roles, and the Langfuse RDS instance — is gated behind enable_ai /
  # enable_langfuse and defaults to off, so that a core-only `bootstrap.sh` does
  # not pay for it. This script is the thing that wants it, so it turns it on and
  # applies before reading any of the outputs below.
  #
  # Idempotent: on a cluster that already has them this is a no-op plan.
  if [[ -f "${REPO_ROOT}/terraform/backend.hcl" ]]; then
    info "Enabling AI/ML infrastructure in Terraform (enable_ai, enable_langfuse, enable_litellm)..."
    (
      cd "${REPO_ROOT}/terraform"
      terraform init -input=false -backend-config=backend.hcl >/dev/null
      terraform apply -auto-approve -input=false \
        -var "aws_region=${AWS_REGION}" \
        -var "cluster_name=${CLUSTER_NAME}" \
        -var "enable_ai=true" \
        -var "enable_langfuse=${LANGFUSE}" \
        -var "enable_litellm=${LITELLM}"
    ) || die "terraform apply failed while enabling the AI/ML infrastructure."
  else
    warn "terraform/backend.hcl not found — skipping the AI infrastructure apply."
    warn "If the MLflow/Langfuse outputs below are empty, run ./scripts/setup.sh first."
  fi

  tf_outputs_load "${REPO_ROOT}/terraform"
  # Ensure ECR repos exist for all MCP server images (idempotent).
  # Repo names must match the Terraform convention: ${CLUSTER_NAME}/${repo}
  # so that the REGISTRY path (…/${CLUSTER_NAME}/${repo}) resolves correctly.
  # None of these have a Terraform-managed ECR repo (unlike idp/qa/contract, which
  # predate this loop) — without creating them here, docker push fails outright.
  _ecr_repos=(idp-mcp-server qa-mcp-server contract-mcp-server agent-event-router \
              github-mcp-server argocd-mcp-server cost-mcp-server)
  if $ADP; then
    for _adp_svc in incident-mcp-server security-mcp-server approval-service; do
      [[ -d "${REPO_ROOT}/services/${_adp_svc}" ]] && _ecr_repos+=("${_adp_svc}")
    done
  fi
  # One describe call for the whole registry, filtered locally, instead of one
  # describe round trip per repo (up to 10 serial API calls). Listing without
  # --repository-names is deliberate: passing names for a repo that doesn't
  # exist yet fails the *entire* call with RepositoryNotFoundException.
  _existing_ecr=$(aws ecr describe-repositories --region "${AWS_REGION}" \
    --query 'repositories[].repositoryName' --output text 2>/dev/null | tr '\t' '\n')
  for _repo in "${_ecr_repos[@]}"; do
    _full_repo="${CLUSTER_NAME}/${_repo}"
    if printf '%s\n' "$_existing_ecr" | grep -qx "${_full_repo}"; then
      continue
    fi
    # Note: this used to be `describe || create && info`, which — because || and
    # && are left-associative — printed "Created" on the already-exists path too.
    if aws ecr create-repository \
        --repository-name "${_full_repo}" \
        --region "${AWS_REGION}" \
        --image-scanning-configuration scanOnPush=true \
        --image-tag-mutability MUTABLE \
        --query 'repository.repositoryUri' --output text >/dev/null; then
      info "Created ECR repository: ${_full_repo}"
    else
      warn "Could not create ECR repository ${_full_repo} — docker push for ${_repo} will fail."
    fi
  done

  # Login to ECR once; subsequent docker push calls reuse the session
  aws ecr get-login-password --region "${AWS_REGION}" | \
    docker login --username AWS --password-stdin \
      "${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
  # Fetch ANTHROPIC_API_KEY and OPENAI_API_KEY from Secrets Manager (if not already
  # in env) — one round trip, both keys parsed from the same JSON blob.
  if [[ -z "${ANTHROPIC_API_KEY:-}" || -z "${OPENAI_API_KEY:-}" ]]; then
    _kagent_secret_json=$(aws secretsmanager get-secret-value \
      --secret-id "idp-mvp/kagent" \
      --region "${AWS_REGION}" \
      --query 'SecretString' --output text 2>/dev/null || echo "{}")
    if [[ -z "${ANTHROPIC_API_KEY:-}" ]]; then
      ANTHROPIC_API_KEY=$(python3 -c "import json,sys; print(json.loads(sys.argv[1] or '{}').get('ANTHROPIC_API_KEY',''))" "$_kagent_secret_json" 2>/dev/null || echo "")
    fi
    if [[ -z "${OPENAI_API_KEY:-}" ]]; then
      OPENAI_API_KEY=$(python3 -c "import json,sys; print(json.loads(sys.argv[1] or '{}').get('OPENAI_API_KEY',''))" "$_kagent_secret_json" 2>/dev/null || echo "")
    fi
    if [[ -z "${LITELLM_MASTER_KEY:-}" ]]; then
      LITELLM_MASTER_KEY=$(python3 -c "import json,sys; print(json.loads(sys.argv[1] or '{}').get('LITELLM_MASTER_KEY',''))" "$_kagent_secret_json" 2>/dev/null || echo "")
    fi
  fi
  # DATABASE_URL lives in a SEPARATE Secrets Manager entry (idp-mvp/litellm,
  # not idp-mvp/kagent) — terraform/rds.tf composes the full connection string
  # there once enable_litellm's RDS instance exists. Fetched here, not left to
  # the ExternalSecret alone, so a fresh install's imperative litellm-keys
  # Secret (below) already has it — otherwise LiteLLM starts once with no DB
  # ("Not connected to DB!") and needs a manual restart once ESO catches up.
  if [[ "$LITELLM" == "true" && -z "${DATABASE_URL:-}" ]]; then
    _litellm_db_json=$(aws secretsmanager get-secret-value \
      --secret-id "idp-mvp/litellm" \
      --region "${AWS_REGION}" \
      --query 'SecretString' --output text 2>/dev/null || echo "{}")
    DATABASE_URL=$(python3 -c "import json,sys; print(json.loads(sys.argv[1] or '{}').get('DATABASE_URL',''))" "$_litellm_db_json" 2>/dev/null || echo "")
  fi
else
  REGISTRY="localhost:5003"
  # Read provider from local/.env (set by setup.sh / user)
  _provider="${KUBERNETES_PROVIDER:-kind}"
  if [[ -f "${ENV_FILE}" ]]; then
    _provider="${_provider:-$(grep '^KUBERNETES_PROVIDER=' "${ENV_FILE}" | cut -d= -f2- | tr -d '"' || echo 'kind')}"
  fi
  if [[ "$_provider" == "kind" ]]; then
    kind get clusters 2>/dev/null | grep -q "." || die "No Kind cluster found. Run ./scripts/bootstrap-local.sh first."
  else
    kubectl cluster-info --context rancher-desktop &>/dev/null || \
      die "Rancher Desktop cluster not reachable. Start Rancher Desktop and run ./scripts/bootstrap-local.sh --provider rancher-desktop first."
  fi
  # Load all AI-stack env vars from local/.env if not already set in environment
  if [[ -f "${ENV_FILE}" ]]; then
    ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-$(grep '^ANTHROPIC_API_KEY=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    OPENAI_API_KEY="${OPENAI_API_KEY:-$(grep '^OPENAI_API_KEY=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    LITELLM_MASTER_KEY="${LITELLM_MASTER_KEY:-$(grep '^LITELLM_MASTER_KEY=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    GITHUB_TOKEN="${GITHUB_TOKEN:-$(grep '^GITHUB_TOKEN=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    ARGOCD_TOKEN="${ARGOCD_TOKEN:-$(grep '^ARGOCD_TOKEN=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    GITHUB_WEBHOOK_SECRET="${GITHUB_WEBHOOK_SECRET:-$(grep '^GITHUB_WEBHOOK_SECRET=' "${ENV_FILE}" | cut -d= -f2- || true)}"
    WEBHOOK_TOKEN="${WEBHOOK_TOKEN:-$(grep '^WEBHOOK_TOKEN=' "${ENV_FILE}" | cut -d= -f2- || true)}"
  fi
  # Local DATABASE_URL: a fixed, non-secret DSN pointing at the dedicated
  # litellm-postgres pod (local/ml-platform/litellm-postgres.yaml) — not read
  # from local/.env, since there is nothing to configure. The password is a
  # literal in that pod's own manifest, same pragmatism as backstage-postgres's
  # plaintext creds in local/backstage/docker-compose.yml: local-only,
  # ephemeral, torn down with the cluster.
  if [[ "$LITELLM" == "true" ]]; then
    DATABASE_URL="postgresql://litellm:litellm-local-dev@litellm-postgres.ml-platform.svc.cluster.local:5432/litellm"
  fi

  # Authenticate the `argocd` CLI for the "is <svc>-local already an ArgoCD
  # app?" check below (MCP server deploy loop). This is intentionally NOT
  # ARGOCD_TOKEN (the user-configured token above, used only for the
  # argocd-mcp-server's own runtime secret) — it's the admin session JWT
  # bootstrap-local.sh's Step 8 mints fresh on every run and writes to
  # local/backstage/.env. Without ARGOCD_SERVER/ARGOCD_AUTH_TOKEN set, every
  # `argocd app get` call below fails with "server address unspecified" and
  # is silently swallowed by `&>/dev/null`, so the script always concluded
  # "app not found" and fell back to a direct `helm install` — even when
  # ArgoCD already owned the resource, which then fails to adopt existing
  # ArgoCD-managed objects (e.g. a PodDisruptionBudget missing Helm's
  # meta.helm.sh/* ownership annotations).
  _argocd_cli_token_file="${REPO_ROOT}/local/backstage/.env"
  if [[ -f "$_argocd_cli_token_file" ]]; then
    ARGOCD_SERVER="${ARGOCD_SERVER:-argocd.idp.local}"
    ARGOCD_AUTH_TOKEN="${ARGOCD_AUTH_TOKEN:-$(grep '^ARGOCD_AUTH_TOKEN=' "$_argocd_cli_token_file" | cut -d= -f2- || true)}"
    export ARGOCD_SERVER ARGOCD_AUTH_TOKEN
  fi
fi

# REPLACE_ME must fail as loudly as an empty value. terraform/secrets.tf seeds
# idp-mvp/kagent with the literal string "REPLACE_ME", which is non-empty — so an
# emptiness-only check passes, KAgent installs, and every agent call then fails at
# runtime with `invalid_x-api-key`. That presents as a broken AI stack rather than
# a missing credential, which is a much harder thing to diagnose.
if [[ -z "${ANTHROPIC_API_KEY:-}" || "${ANTHROPIC_API_KEY:-}" == "REPLACE_ME" ]]; then
  die "ANTHROPIC_API_KEY is not set (or is still the REPLACE_ME placeholder). Add it to local/.env (local) or to AWS Secrets Manager at idp-mvp/kagent (AWS)."
fi
# Required only when LiteLLM is actually being deployed — a masterkey-free
# LiteLLM proxy has no inbound auth at all, which is a real misconfiguration,
# not a gracefully-degrading one (see the envFrom comment in
# kubernetes/ml-platform/litellm.yaml). Locally the key is only LiteLLM's own
# admin auth (it mints virtual keys, including the agents' key), with no
# external service behind it, so a missing one is generated and
# saved to local/.env rather than failing a default install. AWS still requires
# it to be set in Secrets Manager.
if [[ "$LITELLM" == "true" && "$DEPLOY_MODE" == "local" && \
      ( -z "${LITELLM_MASTER_KEY:-}" || "${LITELLM_MASTER_KEY:-}" == "REPLACE_ME" || "${LITELLM_MASTER_KEY:-}" == "sk-litellm-YOUR_MASTER_KEY" ) ]]; then
  LITELLM_MASTER_KEY="sk-litellm-$(openssl rand -hex 24 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(24))')"
  _upsert_env "${ENV_FILE}" LITELLM_MASTER_KEY "${LITELLM_MASTER_KEY}"
  info "Generated LITELLM_MASTER_KEY and saved it to local/.env"
fi
if [[ "$LITELLM" == "true" && ( -z "${LITELLM_MASTER_KEY:-}" || "${LITELLM_MASTER_KEY:-}" == "REPLACE_ME" ) ]]; then
  die "LITELLM_MASTER_KEY is not set (required with --litellm). Add it to local/.env (local) or to AWS Secrets Manager at idp-mvp/kagent (AWS)."
fi
# OPENAI_API_KEY is optional; warn if not set but allow bootstrap to continue
if [[ -z "${OPENAI_API_KEY:-}" ]]; then
  warn "OPENAI_API_KEY is not set. OpenAI ModelConfig will not be functional. Add it to local/.env (local) or to AWS Secrets Manager at idp-mvp/kagent (AWS) to enable OpenAI agents."
fi

# KAgent's CRDs come from an OCI registry, so a Helm pull authenticates against
# ghcr.io and execs Docker's credential helper. Do this before anything long
# runs: the failure is otherwise several minutes in, at the CRD install.
ensure_docker_cred_helper

# kubectl with no current-context silently falls back to localhost:8080, so the
# first `kubectl apply` fails with a confusing "failed to download openapi ...
# connection refused" error after the background image builds already started.
# Locally, select the cluster's context the same way bootstrap-local.sh does.
# On AWS, never switch automatically — only fail with the fix.
if [[ "$DEPLOY_MODE" == "aws" ]]; then
  _ctx_hint="aws eks update-kubeconfig --name ${CLUSTER_NAME} --region ${AWS_REGION:-us-east-1}"
else
  if [[ "${_provider:-kind}" == "kind" ]]; then
    _want_ctx="kind-${CLUSTER_NAME}"
    _ctx_hint="kind export kubeconfig --name ${CLUSTER_NAME}"
  else
    _want_ctx="rancher-desktop"
    _ctx_hint="start Rancher Desktop, then kubectl config use-context rancher-desktop"
  fi
  if [[ "$(kubectl config current-context 2>/dev/null)" != "$_want_ctx" ]]; then
    kubectl config use-context "$_want_ctx" &>/dev/null || \
      die "kubectl context '${_want_ctx}' not found in your kubeconfig. Fix with: ${_ctx_hint}"
    info "Switched kubectl context to ${_want_ctx}"
  fi
fi
if ! _current_ctx=$(kubectl config current-context 2>/dev/null); then
  die "kubectl has no current context set, so it cannot reach any cluster. Fix with: ${_ctx_hint}"
fi
kubectl cluster-info --request-timeout=10s &>/dev/null || \
  die "kubectl context '${_current_ctx}' is not reachable. If that is the wrong cluster, fix with: ${_ctx_hint}"

info "Starting AI platform bootstrap (Claude API, mode=${DEPLOY_MODE})..."
echo ""

# ── 0. /etc/hosts — AI platform entries ──────────────────────────────────────
# First, not last: this is the only step needing `sudo`, and running it at the
# end meant a long install finished by silently waiting on a password prompt.
# The entries are static 127.0.0.1 mappings independent of anything installed
# below. An already-correct /etc/hosts needs no sudo and stays silent.
if [[ "$DEPLOY_MODE" == "local" ]]; then
  timer_start "0. /etc/hosts"
  info "Checking /etc/hosts entries (may prompt for your password)..."
  append_hosts_file "${REPO_ROOT}/local/hosts-append.txt" \
    "ai-gateway|mlflow|langfuse|kagent|idp-assistant|idp-mcp-server|qa-mcp-server|contract-mcp-server|agent-event-router|github-mcp-server|argocd-mcp-server|cost-mcp-server"
  timer_end "0. /etc/hosts"
fi

# ── 0. MCP server images (built in the background) ───────────────────────────
# Building these images needs only Docker and a reachable registry — not the
# cluster, not KAgent, not MLflow. They used to be built one at a time at the
# very end of the run, so the whole KAgent chain (CRD --wait, controller and
# postgres rollouts, the controller API health poll) ran to completion first
# with the Docker daemon sitting idle. Start them here instead and join just
# before the deploy pass in section 6.

MCP_SERVICES=(idp-mcp-server qa-mcp-server contract-mcp-server agent-event-router github-mcp-server argocd-mcp-server cost-mcp-server)
if $ADP; then
  # ADP MCP servers land incrementally (see docs/agentic-platform.md) — only
  # build ones whose source directory actually exists yet.
  for _adp_svc in incident-mcp-server security-mcp-server approval-service; do
    [[ -d "${REPO_ROOT}/services/${_adp_svc}" ]] && MCP_SERVICES+=("${_adp_svc}")
  done
fi

# Does :0.1.0 for this service actually exist in the target registry? Used by
# image_unchanged so a wiped local registry (the normal state after
# `bootstrap-local.sh --destroy`) or a deleted ECR tag always forces a real
# rebuild, no matter what the recorded fingerprint says.
_mcp_tag_exists_cmd() {
  local svc="$1"
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    printf 'aws ecr describe-images --region %q --repository-name %q --image-ids imageTag=0.1.0' \
      "$AWS_REGION" "${CLUSTER_NAME}/${svc}"
  else
    printf 'curl -sf %q | grep -q %q' \
      "http://${REGISTRY}/v2/${svc}/tags/list" '"0.1.0"'
  fi
}

# Build + push one MCP server image, skipping both when the service source is
# byte-identical to the last successful build and the tag is still in the
# registry. This is what makes a no-change re-run cheap: previously every run
# rebuilt all 7-10 Node images from scratch.
_build_push_mcp_image() {
  local svc="$1"
  local fp_file="${CACHE_DIR}/image-${svc}.fingerprint"
  local src_hash; src_hash=$(dir_content_hash "${REPO_ROOT}/services/${svc}")

  if [[ "$FORCE_BUILD" != "true" ]] && \
     image_unchanged "$fp_file" "$src_hash" "$(_mcp_tag_exists_cmd "$svc")"; then
    info "${svc}: source unchanged and image present in registry — skipping build."
    return 0
  fi

  info "Building ${svc}..."
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    # --platform linux/amd64 runs under emulation on an Apple-Silicon host,
    # which is why the registry layer cache matters so much here: a repeat
    # build reuses layers instead of re-emulating every npm install step.
    # Falls back to plain `docker build` where buildx isn't available.
    if docker buildx version &>/dev/null; then
      docker buildx build \
        --platform linux/amd64 --provenance=false \
        --cache-from "type=registry,ref=${REGISTRY}/${svc}:buildcache" \
        --cache-to "type=registry,ref=${REGISTRY}/${svc}:buildcache,mode=max,image-manifest=true" \
        -t "${REGISTRY}/${svc}:0.1.0" \
        -t "${REGISTRY}/${svc}:latest" \
        --push \
        "${REPO_ROOT}/services/${svc}/"
    else
      docker build \
        --platform linux/amd64 --provenance=false \
        -t "${REGISTRY}/${svc}:0.1.0" \
        -t "${REGISTRY}/${svc}:latest" \
        "${REPO_ROOT}/services/${svc}/"
      docker push "${REGISTRY}/${svc}:0.1.0"
      docker push "${REGISTRY}/${svc}:latest"
    fi
  else
    docker build \
      -t "${REGISTRY}/${svc}:0.1.0" \
      -t "${REGISTRY}/${svc}:latest" \
      "${REPO_ROOT}/services/${svc}/"
    docker push "${REGISTRY}/${svc}:0.1.0"
    docker push "${REGISTRY}/${svc}:latest"
  fi

  # Only record the fingerprint once build AND push both succeeded, so a
  # failed push can never leave a fingerprint claiming the image is in the
  # registry when it isn't.
  helm_record_fingerprint "$fp_file" "$src_hash"
}

# Build every MCP image, at most IDP_BUILD_JOBS at a time. Bash 3.2 has no
# `wait -n`, so this drains a full batch before starting the next one rather
# than keeping a sliding window full — with a handful of similarly-sized Node
# builds the difference is small, and it keeps the bookkeeping simple.
# Returns non-zero if ANY build failed, after every build has been waited on.
_run_mcp_builds() {
  local rc=0 svc log
  local pids=() logs=() names=()

  # Nested so it can see this function's arrays (bash uses dynamic scoping).
  # Per _bg_join's contract: join every job first, aggregate, then decide —
  # never short-circuit mid-loop, which would leave siblings running detached.
  _drain_builds() {
    local j jrc
    for (( j = 0; j < ${#pids[@]}; j++ )); do
      jrc=0
      _bg_join "${pids[$j]}" "${logs[$j]}" || jrc=$?
      if (( jrc != 0 )); then
        warn "${names[$j]}: image build/push failed (exit ${jrc})."
        rc=1
      fi
    done
    pids=(); logs=(); names=()
  }

  for svc in "${MCP_SERVICES[@]}"; do
    log=$(mktemp)
    ( _build_push_mcp_image "$svc" ) >"$log" 2>&1 &
    pids+=("$!"); logs+=("$log"); names+=("$svc")
    if (( ${#pids[@]} >= IDP_BUILD_JOBS )); then
      _drain_builds
    fi
  done
  _drain_builds

  unset -f _drain_builds
  return "$rc"
}

_MCP_BUILD_PID=""
_MCP_BUILD_LOG=""
if [[ "$SKIP_MCP" != "true" ]]; then
  _MCP_BUILD_LOG=$(mktemp)
  _run_mcp_builds >"$_MCP_BUILD_LOG" 2>&1 &
  _MCP_BUILD_PID=$!
  info "Building ${#MCP_SERVICES[@]} MCP server images in the background (up to ${IDP_BUILD_JOBS} at a time); output is shown when they're joined in step 6."
fi

# Don't leave build shells running detached if the script dies before section 6
# joins them. (An in-flight `docker build` still finishes daemon-side; this is
# about not orphaning the shells that were waiting on it.) No-op on the normal
# path, where section 6 clears _MCP_BUILD_PID after joining.
# This supersedes the EXIT trap installed by timer_enable_summary above, so it
# has to re-invoke timer_summary itself.
_kill_background_jobs() {
  if [[ -n "$_AGENT_KEY_FILE" ]]; then
    rm -f "$_AGENT_KEY_FILE"
  fi
  if [[ -n "${_MCP_BUILD_PID:-}" ]]; then
    pkill -P "$_MCP_BUILD_PID" 2>/dev/null || true
    kill "$_MCP_BUILD_PID" 2>/dev/null || true
    rm -f "${_MCP_BUILD_LOG:-}" 2>/dev/null || true
  fi
  # Set in section 3, joined in 5e.
  if [[ -n "${_MLFLOW_PID:-}" ]]; then
    kill "$_MLFLOW_PID" 2>/dev/null || true
    rm -f "${_MLFLOW_LOG:-}" 2>/dev/null || true
  fi
  # Set in section 3b, joined in 5e.
  if [[ -n "${_LANGFUSE_PID:-}" ]]; then
    kill "$_LANGFUSE_PID" 2>/dev/null || true
    rm -f "${_LANGFUSE_LOG:-}" 2>/dev/null || true
  fi
}
trap '_kill_background_jobs; timer_summary' EXIT

# ── 1. Namespaces ─────────────────────────────────────────────────────────────
timer_start "1. Namespaces"

# Wait for any of our target namespaces to finish terminating before re-applying.
# Uses the shared helper from lib.sh.
wait_namespace_clear kagent
wait_namespace_clear ml-platform

info "Applying namespaces (ml-platform, kagent)..."
# Retry on transient admission-webhook timeouts (gatekeeper or other validators
# may be briefly unresponsive while their pods restart). With failurePolicy=Fail
# a single 3s timeout would otherwise bomb the whole bootstrap.
ns_apply_attempts=0
until kubectl apply -f "${REPO_ROOT}/kubernetes/namespaces/namespaces.yaml" 2> /tmp/ns_apply_err.$$; do
  ns_apply_attempts=$((ns_apply_attempts + 1))
  if grep -qE "failed calling webhook|context deadline exceeded" /tmp/ns_apply_err.$$ && [[ $ns_apply_attempts -lt 6 ]]; then
    warn "Namespace apply hit a webhook timeout (attempt $ns_apply_attempts/5) — retrying in 10s."
    cat /tmp/ns_apply_err.$$ | tail -3
    sleep 10
    continue
  fi
  cat /tmp/ns_apply_err.$$
  rm -f /tmp/ns_apply_err.$$
  die "Failed to apply namespaces after $ns_apply_attempts attempts."
done
rm -f /tmp/ns_apply_err.$$
check "Namespaces ready"

# Backstage's base ClusterRole is read-only; the mlflow-experiment and
# model-serving scaffolder actions apply Jobs/Deployments into ml-platform and
# need namespaced write access. Same manifest for local and AWS — it binds both
# SA identities (backstage/backstage in-cluster, default/backstage on Kind).
info "Granting Backstage write access in ml-platform..."
kubectl apply -f "${REPO_ROOT}/kubernetes/backstage/rbac-mlplatform.yaml"
check "Backstage ml-platform RBAC applied"

# Before Backstage may create Secrets in kagent: this adopts a key it finds there,
# so nobody else may be able to put one in place first.
_ensure_agent_signing_key || die "Could not prepare the agent token signing key. See the error above, then re-run."

# Same problem one namespace over: the ai-agent-kagent and mcp-server templates
# apply Agent/MCPServer CRs into kagent, which the read-only base ClusterRole
# does not allow. Applied here rather than with the KAgent install because it
# binds Backstage's SAs, not KAgent's.
info "Granting Backstage write access in kagent..."
kubectl apply -f "${REPO_ROOT}/kubernetes/backstage/rbac-kagent.yaml"
check "Backstage kagent RBAC applied"

# Locally, idp:provision-litellm-key stores each minted key as a Secret in
# services-dev, which the base ClusterRole cannot write. On AWS the key goes to
# Secrets Manager, so there Backstage may only create Secrets, for the gateway
# tokens of idp:provision-agent-token.
info "Granting Backstage Secret write access in services-dev..."
if [[ "$DEPLOY_MODE" == "aws" ]]; then
  kubectl apply -f "${REPO_ROOT}/aws/backstage/rbac-gateway-tokens.yaml"
else
  kubectl apply -f "${REPO_ROOT}/local/backstage/rbac-litellm-keys.yaml"
fi
check "Backstage services-dev Secret RBAC applied"

# Repair any helm releases stuck in `pending-*` state from a prior interrupted
# run. Helm refuses subsequent upgrades with "another operation in progress"
# until the orphan revision secret is removed.
repair_stuck_helm_release() {
  local rel="$1" ns="$2"
  local status
  status=$(helm status "$rel" -n "$ns" -o json 2>/dev/null | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
  if [[ "$status" == pending-* ]]; then
    warn "Helm release $rel/$ns is stuck in $status — removing orphan revision secret(s)."
    # Delete every secret whose revision is in pending-* state.
    local secret latest_good
    latest_good=$(helm history "$rel" -n "$ns" --max 20 -o json 2>/dev/null \
      | grep -oE '"revision":[0-9]+,"updated":"[^"]+","status":"(deployed|superseded)"' \
      | grep -oE '"revision":[0-9]+' | tail -1 | cut -d: -f2 || true)
    for secret in $(kubectl get secrets -n "$ns" -l "owner=helm,name=$rel" -o name 2>/dev/null); do
      local rev
      rev=$(echo "$secret" | grep -oE 'v[0-9]+$' | tr -d v)
      if [[ -n "$latest_good" && "$rev" -gt "$latest_good" ]]; then
        kubectl delete -n "$ns" "$secret" 2>/dev/null || true
      fi
    done
  fi
}
# Is ARGOCD_TOKEN still valid for this cluster?
#
# An emptiness check is not enough. ArgoCD apiKey tokens carry no expiry by
# default, so a token minted against a previous cluster stays syntactically
# perfect forever — it decodes, it names the right account, and nothing about it
# looks wrong. But a rebuild regenerates `server.secretkey` (invalidating the
# signature) and drops `accounts.<name>.tokens` from argocd-secret (invalidating
# the registration), so the API answers 401. The MCP server starts healthy and
# the failure only surfaces later, inside the AI assistant, as "ArgoCD is not
# authenticated" — which reads as a broken integration rather than a stale
# credential. This is the same shape as the REPLACE_ME check above.
#
# ArgoCD records each live token's id in argocd-secret under
# `accounts.<account>.tokens`; the JWT's `jti` is that id. Comparing the two is
# offline, exact, and works the same in local and AWS mode.
#
# Echoes: valid | invalid | unknown. "unknown" means the check itself could not
# run (unreadable secret, undecodable token) and the caller must proceed with
# the token it has rather than discard a credential on a failed check.
_argocd_token_state() {
  local token="$1" account="${2:-argocd-mcp}"
  local jti registered

  jti=$(python3 -c '
import base64, json, sys
try:
    p = sys.argv[1].split(".")[1]
    print(json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))).get("jti", ""))
except Exception:
    pass
' "$token" 2>/dev/null || true)
  [[ -z "$jti" ]] && { echo unknown; return; }

  registered=$(kubectl get secret argocd-secret -n argocd \
    -o jsonpath="{.data.accounts\.${account}\.tokens}" 2>/dev/null || true)
  # No key at all is the rebuilt-cluster case: the account exists in argocd-cm
  # but has no live tokens. Distinguishable from an unreachable API server,
  # which fails the kubectl calls this script has already made by this point.
  [[ -z "$registered" ]] && { echo invalid; return; }

  if echo "$registered" | base64 -d 2>/dev/null | grep -q "\"$jti\""; then
    echo valid
  else
    echo invalid
  fi
}

# Mint a replacement argocd-mcp token and persist it to local/.env.
#
# bootstrap-local.sh does the same for the Backstage proxy's ARGOCD_AUTH_TOKEN
# (ensure_backstage_argocd_token, for the `backstage` account); both mint
# through mint_argocd_account_token in lib.sh. Echoes the new token on success,
# nothing on failure.
_mint_argocd_mcp_token() {
  local account="${1:-argocd-mcp}" server="${2:-argocd.idp.local}" attempts="${3:-1}"
  local new

  # One attempt by default: the invalid-token caller has just confirmed ArgoCD
  # is answering. The missing-token caller passes more.
  new=$(mint_argocd_account_token "$account" "http://${server}" "$attempts") || return 1

  # Persist so the next run starts from a good token instead of re-minting one
  # on every bootstrap.
  if [[ -f "${ENV_FILE}" ]]; then
    if grep -q '^ARGOCD_TOKEN=' "${ENV_FILE}"; then
      # The token is a JWT: dots and dashes, but the value can contain any
      # base64url character, so use a delimiter that cannot appear in it.
      python3 -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1])
lines = p.read_text().splitlines()
p.write_text("\n".join(
    "ARGOCD_TOKEN=" + sys.argv[2] if l.startswith("ARGOCD_TOKEN=") else l
    for l in lines) + "\n")
' "${ENV_FILE}" "$new" 2>/dev/null || true
    else
      echo "ARGOCD_TOKEN=${new}" >> "${ENV_FILE}"
    fi
  fi

  echo "$new"
}

repair_stuck_helm_release kagent-crds kagent
repair_stuck_helm_release kagent      kagent

timer_end "1. Namespaces"

# ── 2. Anthropic API key secret ───────────────────────────────────────────────
timer_start "2. Secrets"

info "Creating kagent-anthropic secret in kagent namespace..."
kubectl create secret generic kagent-anthropic \
  --namespace kagent \
  --from-literal=ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY}" \
  --dry-run=client -o yaml | kubectl apply -f -
check "Secret kagent-anthropic ready"

# LiteLLM is what actually calls Anthropic/Bedrock now (ADR-0008) — it needs
# ANTHROPIC_API_KEY itself, its own inbound-auth LITELLM_MASTER_KEY, and
# DATABASE_URL (virtual keys / budget enforcement don't work without one —
# discovered via "Not connected to DB!" on a real /ui login attempt), all in
# one Secret since kubernetes/ml-platform/litellm.yaml's envFrom reads all
# three. agentgateway no longer reads it: model calls carry the caller's own
# LiteLLM key (ADR-0010), and the agents' key is minted in the LiteLLM step.
#
# Only created when --litellm is set (or defaulted on for --aws) — on local
# without the flag, model traffic through the AI Gateway is expected to fail
# upstream (see the --litellm usage comment), same degraded-mode shape a
# missing ANTHROPIC_API_KEY used to produce before LiteLLM existed.
if [[ "$LITELLM" == "true" ]] && kubectl get namespace ml-platform &>/dev/null; then
  info "Creating litellm-keys secret in ml-platform namespace..."
  kubectl create secret generic litellm-keys \
    --namespace ml-platform \
    --from-literal=ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY}" \
    --from-literal=LITELLM_MASTER_KEY="${LITELLM_MASTER_KEY}" \
    --from-literal=DATABASE_URL="${DATABASE_URL:-}" \
    --dry-run=client -o yaml | kubectl apply -f -
  check "Secret litellm-keys ready"
fi

# Create OpenAI secret if API key is provided
if [[ -n "${OPENAI_API_KEY:-}" ]]; then
  info "Creating kagent-openai secret in kagent namespace..."
  kubectl create secret generic kagent-openai \
    --namespace kagent \
    --from-literal=OPENAI_API_KEY="${OPENAI_API_KEY}" \
    --dry-run=client -o yaml | kubectl apply -f -
  check "Secret kagent-openai ready"
fi

# ── 2b. AI-stack service secrets (services-dev namespace) ────────────────────
# These secrets are required before the MCP server deploy loop runs. Services
# use optional: true on their secretKeyRef so they start with a warning rather
# than crash when a token is not configured locally.

kubectl create namespace services-dev --dry-run=client -o yaml | kubectl apply -f - 2>/dev/null || true

# Namespaces the MCP server secrets must exist in. dev is where bootstrap
# deploys; staging and prod are where build-and-deploy.yml's promotion chain
# moves the same workloads. Secrets are namespace-scoped, so a promotion into a
# namespace without them produces CreateContainerConfigError, not a warning.
MCP_SECRET_NAMESPACES=(services-dev services-staging services-prod)

# github-mcp-server token (same GITHUB_TOKEN already used by Backstage scaffolder)
if [[ -n "${GITHUB_TOKEN:-}" ]]; then
  # Every services-* namespace, not just dev. The promotion chain now moves the
  # MCP servers into services-staging (and can into services-prod), and a
  # namespace without this secret leaves every replica in
  # CreateContainerConfigError. Only namespaces that already exist are touched,
  # so this stays a no-op on an install that has no staging/prod tier.
  for _mcp_ns in "${MCP_SECRET_NAMESPACES[@]}"; do
    kubectl get namespace "$_mcp_ns" &>/dev/null || continue
    info "Creating github-mcp-server-token secret in ${_mcp_ns}..."
    _gh_out="$(kubectl create secret generic github-mcp-server-token \
      --namespace "$_mcp_ns" \
      --from-literal=token="${GITHUB_TOKEN}" \
      --dry-run=client -o yaml | kubectl apply -f -)"
    echo "$_gh_out"
    # The consumers read the token as an optional secretKeyRef, which a pod
    # resolves only when it starts. A pod that started before this secret
    # existed (ArgoCD often deploys them first) runs with an empty token, and
    # every GitHub call — get_runbook included — fails with 401 Bad credentials.
    if [[ "$_gh_out" != *unchanged* ]]; then
      for _gh_dep in github-mcp-server incident-mcp-server security-mcp-server; do
        if kubectl get deployment "$_gh_dep" -n "$_mcp_ns" &>/dev/null; then
          kubectl rollout restart deployment/"$_gh_dep" -n "$_mcp_ns" >/dev/null
          info "  Restarted ${_gh_dep} in ${_mcp_ns} to pick up the token"
        fi
      done
    fi
  done
  check "Secret github-mcp-server-token ready"
else
  warn "GITHUB_TOKEN not set — github-mcp-server will start without a GitHub token (PR tools will fail). Add GITHUB_TOKEN to local/.env."
fi

# argocd-mcp-server token
#
# No token at all: mint one locally, the same way an invalid one is replaced
# below. Without this, a fresh local install ran argocd-mcp-server with no
# credentials and every ArgoCD tool (sync_app, rollback_app, ...) failed.
if [[ -z "${ARGOCD_TOKEN:-}" && "$DEPLOY_MODE" == "local" ]]; then
  info "ARGOCD_TOKEN not set — minting one for the argocd-mcp account..."
  ARGOCD_TOKEN=$(_mint_argocd_mcp_token argocd-mcp "${ARGOCD_SERVER:-argocd.idp.local}" 6 || true)
  [[ -n "$ARGOCD_TOKEN" ]] && check "Minted ARGOCD_TOKEN and saved it to local/.env"
fi
if [[ -n "${ARGOCD_TOKEN:-}" ]]; then
  # Validate before writing it. A token from a torn-down cluster is non-empty
  # and well-formed, so the emptiness check below passes and the 401 only
  # appears later, at runtime, in the AI assistant.
  _argocd_tok_state=$(_argocd_token_state "${ARGOCD_TOKEN}")
  if [[ "$_argocd_tok_state" == "invalid" ]]; then
    warn "ARGOCD_TOKEN is not valid for this cluster (no matching token registered in argocd-secret)."
    warn "  Most likely it was minted against a cluster that has since been rebuilt."
    if [[ "$DEPLOY_MODE" == "local" ]]; then
      info "Minting a replacement token for the argocd-mcp account..."
      _argocd_new_tok=$(_mint_argocd_mcp_token argocd-mcp "${ARGOCD_SERVER:-argocd.idp.local}" || true)
      if [[ -n "${_argocd_new_tok:-}" ]]; then
        ARGOCD_TOKEN="$_argocd_new_tok"
        check "Minted a fresh ARGOCD_TOKEN and updated local/.env"
      else
        warn "Could not mint a replacement. ArgoCD tools will fail with 401 until you run:"
        warn "  argocd account generate-token --account argocd-mcp"
        warn "  ...then update ARGOCD_TOKEN in local/.env and re-run this script."
      fi
    else
      warn "  Generate a new one and store it in AWS Secrets Manager, then re-run:"
      warn "  argocd account generate-token --account argocd-mcp"
    fi
  elif [[ "$_argocd_tok_state" == "unknown" ]]; then
    # Could not read argocd-secret or decode the token. Proceeding with what we
    # have beats discarding a working credential because the check failed.
    warn "Could not verify ARGOCD_TOKEN against the cluster — using it as-is."
  fi
  info "Creating argocd-mcp-server-token secret in services-dev..."
  _argocd_secret_result=$(kubectl create secret generic argocd-mcp-server-token \
    --namespace services-dev \
    --from-literal=token="${ARGOCD_TOKEN}" \
    --dry-run=client -o yaml | kubectl apply -f -)
  echo "$_argocd_secret_result"
  check "Secret argocd-mcp-server-token ready"
  # The Deployment reads the token through an optional secretKeyRef, which is
  # resolved only when the pod starts. A pod that started before this Secret
  # existed (or held an older token) keeps running without it, so restart it
  # whenever the Secret actually changed.
  if [[ "$_argocd_secret_result" != *unchanged* ]] \
     && kubectl get deployment argocd-mcp-server -n services-dev &>/dev/null; then
    kubectl rollout restart deployment/argocd-mcp-server -n services-dev >/dev/null \
      && check "argocd-mcp-server restarted to pick up the new token"
  fi
else
  warn "ARGOCD_TOKEN not set — argocd-mcp-server will start without an ArgoCD token (all ArgoCD tools will fail)."
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    warn "  Minting one failed (is argocd.idp.local reachable?). Re-run this script once ArgoCD is up."
  else
    warn "  Generate one with: argocd account generate-token --account argocd-mcp"
    warn "  then store it in AWS Secrets Manager and re-run."
  fi
fi

# agent-event-router secrets (GITHUB_WEBHOOK_SECRET + WEBHOOK_TOKEN + GITHUB_TOKEN)
_ghws="${GITHUB_WEBHOOK_SECRET:-}"
_wt="${WEBHOOK_TOKEN:-}"
_ghtok="${GITHUB_TOKEN:-}"
if [[ -n "$_ghws" || -n "$_wt" || -n "$_ghtok" ]]; then
  info "Creating agent-event-router-secrets in services-dev..."
  # Unset values stay EMPTY, never a fixed placeholder string. The router reads
  # empty as "not configured": /webhook/github fails closed (503), the bearer
  # check is skipped (Alertmanager sends no credential), and incident-issue
  # creation is off. A placeholder from this public repo was worse on every
  # count — anyone could sign a GitHub webhook with it, and a placeholder
  # WEBHOOK_TOKEN made the router 401 Alertmanager's unauthenticated calls.
  kubectl create secret generic agent-event-router-secrets \
    --namespace services-dev \
    --from-literal=github-webhook-secret="${_ghws}" \
    --from-literal=webhook-token="${_wt}" \
    --from-literal=github-token="${_ghtok}" \
    --dry-run=client -o yaml | kubectl apply -f -
  check "Secret agent-event-router-secrets ready"
else
  warn "GITHUB_WEBHOOK_SECRET and WEBHOOK_TOKEN not set — agent-event-router will start but /webhook/github will return 503."
  warn "  Add GITHUB_WEBHOOK_SECRET and WEBHOOK_TOKEN to local/.env, then re-run bootstrap-ai.sh."
fi
if [[ -z "$_ghtok" ]]; then
  warn "GITHUB_TOKEN not set — agent-event-router will start but automatic incident-issue creation on critical alerts is disabled."
fi

# incident-mcp-server secrets (ADP Phase 3 — send_notification's Slack webhook)
if $ADP; then
  if [[ -n "${SLACK_WEBHOOK_URL:-}" ]]; then
    info "Creating incident-mcp-server-secrets in services-dev..."
    kubectl create secret generic incident-mcp-server-secrets \
      --namespace services-dev \
      --from-literal=slack-webhook-url="${SLACK_WEBHOOK_URL}" \
      --dry-run=client -o yaml | kubectl apply -f -
    check "Secret incident-mcp-server-secrets ready"
  else
    warn "SLACK_WEBHOOK_URL not set — incident-agent's send_notification tool will return sent:false. Add SLACK_WEBHOOK_URL to local/.env to enable it."
  fi
fi

timer_end "2. Secrets"

# ── 3. MLflow ─────────────────────────────────────────────────────────────────
timer_start "3. MLflow (launch)"

_MLFLOW_PID=""
_MLFLOW_LOG=""

if [[ "$SKIP_MLFLOW" == "true" ]]; then
  info "Skipping MLflow (--skip-mlflow)."
else
  info "Deploying MLflow tracking server (in the background)..."
  # MLflow shares nothing with KAgent but the namespaces applied in step 1, and
  # its `rollout status` blocks for up to 180s. Run it alongside the KAgent
  # install rather than in front of it; joined at the end of section 4.
  # The Terraform outputs are read here, on the main thread, so a missing output
  # still aborts the script via die() — inside the background job it could not.
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    MLFLOW_BUCKET=$(tf_output mlflow_artifacts_bucket_name)
    [[ -n "$MLFLOW_BUCKET" ]] || die "Could not read mlflow_artifacts_bucket_name from Terraform outputs. Run terraform apply first."
    MLFLOW_ROLE_ARN=$(tf_output mlflow_role_arn)
    [[ -n "$MLFLOW_ROLE_ARN" ]] || die "Could not read mlflow_role_arn from Terraform outputs."
  fi

  _MLFLOW_LOG=$(mktemp)
  (
    set -e
    if [[ "$DEPLOY_MODE" == "aws" ]]; then
      sed "s|MLFLOW_ARTIFACTS_BUCKET_PLACEHOLDER|${MLFLOW_BUCKET}|g" \
        "${REPO_ROOT}/aws/ml-platform/mlflow.yaml" | kubectl apply -f -
      kubectl annotate serviceaccount mlflow \
        -n ml-platform \
        "eks.amazonaws.com/role-arn=${MLFLOW_ROLE_ARN}" \
        --overwrite
      kubectl rollout status deployment/mlflow -n ml-platform --timeout=180s
      check "MLflow deployed (S3 artifacts → s3://${MLFLOW_BUCKET}/artifacts)"
    else
      kubectl apply -f "${REPO_ROOT}/kubernetes/ml-platform/mlflow.yaml"
      kubectl rollout status deployment/mlflow -n ml-platform --timeout=180s
      check "MLflow deployed → http://mlflow.idp.local"
    fi
  ) >"$_MLFLOW_LOG" 2>&1 &
  _MLFLOW_PID=$!
fi

timer_end "3. MLflow (launch)"

# ── 3-bis. Argo Workflows ─────────────────────────────────────────────────────
# The ML training pipeline and the LLM eval pipeline are WorkflowTemplates, and
# idp:run-training-job falls back to a bare Job without them — so Argo Workflows
# belongs to the AI/ML layer and installs with it on both targets.
#
# It used to be installed only by bootstrap.sh (behind --with-ai) and
# bootstrap-local.sh (behind --install-argo-workflows), never here. On AWS that
# left the live cluster with no argo-workflows namespace after a
# `bootstrap-ai.sh --aws` run, so both pipelines were unavailable. Observed 2026-08-16.
timer_start "3-bis. Argo Workflows"
if [[ "$SKIP_ARGO_WORKFLOWS" == "true" ]]; then
  info "Skipping Argo Workflows (--skip-argo-workflows)."
  # Say what is being given up, at the moment it is given up. ADR-0001 accepts
  # Argo Workflows specifically for the accuracy gate and the suspend-for-human
  # step in ml-training-pipeline, and for llm-eval-pipeline needing in-cluster
  # endpoints GitHub Actions cannot reach.
  warn "  ml-training-pipeline and llm-eval-pipeline will not be available."
  warn "  idp:run-training-job falls back to a plain Job — no accuracy gate, no approval step."
else
  log "Step 3-bis: Installing Argo Workflows..."
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    tf_outputs_load "${REPO_ROOT}/terraform"
  fi
  # Non-fatal: the function warns loudly and returns non-zero on failure, and
  # this script runs under `set -euo pipefail`. The AI/ML layer still comes up
  # without Argo Workflows; only the two pipelines and the DR runbook are lost.
  install_argo_workflows "$DEPLOY_MODE" || true
fi
timer_end "3-bis. Argo Workflows"

# ── 3a. Ollama (self-hosted small model) ──────────────────────────────────────
# Opt-in via --ollama. One shared server the whole platform points at, rather
# than one per scaffolded app: a resident model is the expensive part.
#
# Not part of the default AI layer — the image plus a resident model is ~4GB and
# everything works against hosted APIs without it. It exists so the agents can be
# tried with no API key at all.
timer_start "3a. Ollama"
if [[ "$OLLAMA" == "true" ]]; then
  info "Deploying shared Ollama (qwen2.5:1.5b) to ml-platform..."
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    warn "Ollama adds ~2.7GB of image plus ~1.5GB resident on top of the full platform."
    warn "On an 8 CPU / 16 GB machine this is tight — watch for evicted pods."
  fi
  kubectl apply -f "${REPO_ROOT}/kubernetes/ml-platform/ollama.yaml"
  # The first model pull runs in postStart and takes minutes on an empty volume;
  # the startupProbe allows 10, so match that here rather than failing early.
  kubectl rollout status deployment/ollama -n ml-platform --timeout=600s \
    || warn "Ollama did not become ready in 10 minutes — check: kubectl logs -n ml-platform deploy/ollama"
  kubectl apply -f "${REPO_ROOT}/kubernetes/kagent/modelconfig-ollama.yaml"
  check "Ollama deployed; KAgent ModelConfig 'ollama-local' available"
  info "  No existing agent was repointed at it — a 1.5B model cannot drive the"
  info "  multi-tool loops incident-agent and cost-agent perform."
else
  info "Skipping Ollama (pass --ollama for a self-hosted model that needs no API key)."
fi
timer_end "3a. Ollama"

# ── 3a-ter. LiteLLM (multi-provider model backend) ────────────────────────────
# Deployed before the AI Gateway below: agentgateway's llm.models now points at
# LiteLLM's Service, so it should exist first even though agentgateway does not
# hard-fail at startup if it doesn't (the dependency only surfaces on the first
# /v1/messages call). See docs/design/adr-0008-litellm-multiprovider-gateway.md.
timer_start "3a-ter. LiteLLM"
if [[ "$LITELLM" == "true" ]]; then
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    # Dedicated Postgres, local-only — LiteLLM's virtual keys and budget
    # enforcement don't function without one (discovered via a real local
    # deploy: "Not connected to DB!" on /ui login). AWS gets a real RDS
    # instance instead (terraform/rds.tf); deployed first here so LiteLLM
    # isn't racing its own DB on first boot.
    info "Deploying dedicated Postgres for LiteLLM to ml-platform..."
    kubectl apply -f "${REPO_ROOT}/local/ml-platform/litellm-postgres.yaml"
    kubectl rollout status deployment/litellm-postgres -n ml-platform --timeout=120s \
      || warn "litellm-postgres did not become ready — check: kubectl logs -n ml-platform deploy/litellm-postgres"
  fi
  info "Deploying LiteLLM to ml-platform..."
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    # Two replicas on EKS: every model call from every agent (and Backstage's
    # LITELLM_BASE_URL) goes through LiteLLM, and it is stateless there (state
    # is in RDS), so one pod was a single point of failure for the whole AI
    # layer. Set before apply, not patched after, so a re-run never scales it
    # down to 1 in between. Local keeps 1 (~768Mi each, docs/local-setup.md).
    sed 's/^  replicas: 1$/  replicas: 2/' "${REPO_ROOT}/kubernetes/ml-platform/litellm.yaml" \
      | kubectl apply -f -
    kubectl apply -f "${REPO_ROOT}/aws/ml-platform/litellm-pdb.yaml"
  else
    kubectl apply -f "${REPO_ROOT}/kubernetes/ml-platform/litellm.yaml"
  fi
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    kubectl apply -f "${REPO_ROOT}/aws/ml-platform/litellm-serviceaccount.yaml"
    # Applied here, before the rollout wait below, not later alongside the
    # other AWS ExternalSecrets in "5. KAgent resources" — litellm-keys is a
    # required (non-optional) envFrom source for the litellm container, unlike
    # the old ai-gateway-llm-keys (optional: true), so the Secret must exist
    # before rollout status is checked or a fresh install always warns with a
    # CreateContainerConfigError that only self-heals once ESO reconciles.
    # Its own SecretStore + litellm-eso-sa (IRSA role from terraform/iam.tf),
    # same shape as aws/kagent/external-secret.yaml. Until this existed it used
    # the shared ClusterSecretStore, whose role cannot read idp-mvp/kagent or
    # idp-mvp/litellm, so the ExternalSecret never synced.
    LITELLM_ESO_ROLE_ARN=$(tf_output litellm_eso_role_arn)
    sed "s|AWS_REGION_PLACEHOLDER|${AWS_REGION}|g" \
      "${REPO_ROOT}/aws/ml-platform/litellm-external-secret.yaml" | kubectl apply -f -
    if [[ -n "$LITELLM_ESO_ROLE_ARN" ]]; then
      kubectl annotate serviceaccount litellm-eso-sa -n ml-platform \
        "eks.amazonaws.com/role-arn=${LITELLM_ESO_ROLE_ARN}" --overwrite
    else
      warn "litellm_eso_role_arn missing from Terraform outputs (enable_litellm not applied?) — litellm-keys will keep the values written above but will not sync from Secrets Manager."
    fi
    # serviceAccountName defaults to "default" in the shared manifest (Kind has
    # no OIDC provider to federate against); patch it to the IRSA-annotated SA
    # here rather than forking the Deployment into two files. Strategic merge,
    # not JSON patch, so it works whether the field is already set or not.
    # The zone spread rides on the same patch: AWS-only, since Kind has one node
    # and no topology.kubernetes.io/zone label.
    kubectl patch deployment litellm -n ml-platform -p '{"spec":{"template":{"spec":{
      "serviceAccountName":"litellm",
      "topologySpreadConstraints":[{"maxSkew":1,"topologyKey":"topology.kubernetes.io/zone",
        "whenUnsatisfiable":"ScheduleAnyway","labelSelector":{"matchLabels":{"app":"litellm"}}}]}}}}'
  else
    kubectl apply -f "${REPO_ROOT}/local/ml-platform/litellm-ingress.yaml"
  fi
  kubectl rollout status deployment/litellm -n ml-platform --timeout=180s \
    || warn "LiteLLM did not become ready — check: kubectl logs -n ml-platform deploy/litellm"
  check "LiteLLM deployed — :4000 (Anthropic + Bedrock)"

  # Backstage's /litellm proxy (LiteLLM Spend page + the AI Governance scorecard
  # checks' Tech Insights collector) authenticates with the same master key —
  # same mechanism as LANGFUSE_BASIC_AUTH above: env var locally, deployment env
  # on AWS.
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    _ll_env="${REPO_ROOT}/local/backstage/.env"
    touch "$_ll_env"
    if grep -q "^LITELLM_MASTER_KEY=" "$_ll_env" 2>/dev/null; then
      sed -i.bak "s|^LITELLM_MASTER_KEY=.*|LITELLM_MASTER_KEY=${LITELLM_MASTER_KEY}|" "$_ll_env" && rm -f "${_ll_env}.bak"
    else
      echo "LITELLM_MASTER_KEY=${LITELLM_MASTER_KEY}" >> "$_ll_env"
    fi
    check "LITELLM_MASTER_KEY written to local/backstage/.env"

    # Same reasoning as the LANGFUSE_BASIC_AUTH recreate below: Compose reads
    # .env for interpolation at container-create time only, so an
    # already-running Backstage still holds the old (or no) value.
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "backstage-backstage-1"; then
      _ll_compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
      [[ "${_provider:-kind}" == "rancher-desktop" ]] && \
        _ll_compose="${_ll_compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
      info "  Recreating the Backstage container to pick it up..."
      if $_ll_compose up -d --no-build backstage >/dev/null 2>&1; then
        check "Backstage restarted with LITELLM_MASTER_KEY"
      else
        warn "  Could not recreate Backstage automatically. Run:"
        warn "    ${_ll_compose} up -d --no-build backstage"
      fi
    else
      info "  Start Backstage with ./scripts/bootstrap-local.sh --start-backstage to pick it up."
    fi
  elif kubectl get deployment backstage -n backstage >/dev/null 2>&1; then
    kubectl set env deployment/backstage -n backstage "LITELLM_MASTER_KEY=${LITELLM_MASTER_KEY}" >/dev/null
    check "LITELLM_MASTER_KEY set on the Backstage deployment"
  fi

  # LiteLLM virtual keys for in-cluster model callers (ADR-0010). The AI
  # Gateway no longer substitutes the master key, so every caller presents its
  # own key and LiteLLM authenticates it, applies its budget and records its
  # spend.
  #
  # Runs inside the LiteLLM pod, using that pod's own master key, so this
  # script never handles the master key. The current key goes in on stdin and
  # the result comes back on stdout, and neither is printed. Idempotent: a key
  # LiteLLM still accepts is reused (and its budget updated); otherwise any
  # key with the same alias is deleted and a new one minted.
  #   $1 namespace  $2 Secret  $3 key alias  $4 purpose
  #   $5 max budget in USD (optional)  $6 budget duration, e.g. 30d (optional)
  _ensure_litellm_key() {
    local ns="$1" secret="$2" alias="$3" purpose="$4" budget="${5:-}" duration="${6:-}" current new_key
    current=$(kubectl get secret "$secret" -n "$ns" -o jsonpath='{.data.ANTHROPIC_API_KEY}' 2>/dev/null | base64 -d 2>/dev/null || true)
    new_key=$(printf '%s' "$current" | kubectl exec -i -n ml-platform deploy/litellm -- \
      python3 -c '
import json, os, sys, urllib.error, urllib.parse, urllib.request
base = "http://localhost:4000"
alias, purpose, budget, duration = sys.argv[1:5]
current = sys.stdin.read().strip()
def call(path, body=None):
    req = urllib.request.Request(base + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"],
                 "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)
limits = {}
if budget:
    limits["max_budget"] = float(budget)
    if duration:
        limits["budget_duration"] = duration
if current.startswith("sk-"):
    try:
        call("/key/info?key=" + urllib.parse.quote(current))
        if limits:
            call("/key/update", {"key": current, **limits})
        print(current)
        sys.exit(0)
    except urllib.error.HTTPError:
        pass
try:
    call("/key/delete", {"key_aliases": [alias]})
except urllib.error.HTTPError:
    pass
body = {"key_alias": alias, "metadata": {"owner": "platform", "purpose": purpose}, **limits}
print(call("/key/generate", body)["key"])
' "$alias" "$purpose" "$budget" "$duration") || return 1
    [[ "$new_key" == sk-* ]] || return 1
    printf '%s' "$new_key" | kubectl create secret generic "$secret" -n "$ns" \
      --from-file=ANTHROPIC_API_KEY=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  }

  # The built-in agents' key. Their ModelConfigs read it from the kagent-litellm
  # Secret. KAGENT_AGENTS_BUDGET_USD (optional) caps all built-in agents together.
  if _ensure_litellm_key kagent kagent-litellm kagent-platform-agents \
      "built-in KAgent agents" "${KAGENT_AGENTS_BUDGET_USD:-}"; then
    check "Secret kagent-litellm ready (the built-in agents' LiteLLM key${KAGENT_AGENTS_BUDGET_USD:+, budget \$${KAGENT_AGENTS_BUDGET_USD}})"
  else
    warn "Could not mint the agents' LiteLLM key. Agents will get 401 from LiteLLM until it exists."
    warn "  Check: kubectl logs -n ml-platform deploy/litellm, then re-run bootstrap-ai.sh"
  fi

  # The weekly LLM eval's judge key (CronWorkflow llm-eval-weekly, read by
  # llm-eval-pipeline from the llm-eval-litellm Secret). Monthly budget,
  # LLM_EVAL_BUDGET_USD, default $5.
  if _ensure_litellm_key ml-platform llm-eval-litellm llm-eval-weekly \
      "weekly LLM eval judge" "${LLM_EVAL_BUDGET_USD:-5}" 30d; then
    check "Secret llm-eval-litellm ready (weekly LLM eval key, budget \$${LLM_EVAL_BUDGET_USD:-5} a month)"
  else
    warn "Could not mint the LLM eval key. The weekly eval run will fail with 401 until it exists."
  fi
else
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    info "Skipping LiteLLM (--skip-litellm)."
    info "  Without it, the AI Gateway's model traffic fails upstream — MCP tools still work."
  fi
  # The ModelConfigs reference kagent-litellm, and an Agent whose ModelConfig
  # names a missing Secret never starts. A placeholder keeps the agents (and
  # their MCP tools) up; model calls fail, as they always have without LiteLLM.
  if ! kubectl get secret kagent-litellm -n kagent >/dev/null 2>&1; then
    kubectl create secret generic kagent-litellm -n kagent \
      --from-literal=ANTHROPIC_API_KEY=litellm-not-deployed --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    check "Placeholder secret kagent-litellm (model calls fail until --litellm)"
  fi
fi
timer_end "3a-ter. LiteLLM"

# ── 3a-quater. AI Gateway auth ────────────────────────────────────────────────
# Before the gateway, which doesn't start without the secret and the JWKS. Not
# tied to --skip-gateway, --skip-mcp or --skip-kagent: the MCP servers refuse
# /mcp without the secret, whichever parts this run installs.
timer_start "3a-quater. AI Gateway auth"
info "Preparing the AI Gateway's keys and secrets..."
_ensure_gateway_secret || die "Could not prepare the AI Gateway's MCP secret. See the error above, then re-run."
# Otherwise step 6 restarts them, once their images are pushed.
if [[ "$SKIP_MCP" == "true" ]]; then
  _restart_mcp_servers || die "Could not restart the MCP servers with their new secret. See the error above, then re-run."
fi
_sync_backstage_signing_key || die "Could not pass the agent token signing key to Backstage. See the error above, then re-run."
check "AI Gateway auth ready"
timer_end "3a-quater. AI Gateway auth"

# ── 3a-bis. AI Gateway (agentgateway, standalone) ─────────────────────────────
# ON BY DEFAULT (--skip-gateway opts out). One multiplexed MCP endpoint in front
# of the eight servers, with tool names left unprefixed so no agent allowlist has
# to change.
#
# Not additive: this is now the only path. The eight per-server RemoteMCPServer
# CRs were replaced by the single ai-gateway one, and every ModelConfig points
# anthropic.baseUrl here, so a cluster that skips the gateway has agents with
# neither tools nor a model. See docs/design/adr-0007-ai-gateway.md.
timer_start "3a-bis. AI Gateway"
if [[ "$GATEWAY" == "true" ]]; then
  info "Deploying AI Gateway (agentgateway v1.9.0) to ml-platform..."
  # The console's login. The gateway pod mounts it, so it has to exist first.
  # Kept as it is on a re-run, so the password doesn't change.
  kubectl create namespace ml-platform --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  if ! kubectl get secret ai-gateway-console -n ml-platform >/dev/null 2>&1; then
    _gwc_password="$(openssl rand -hex 16)"
    kubectl create secret generic ai-gateway-console -n ml-platform \
      --from-literal=password="$_gwc_password" \
      --from-literal=htpasswd="admin:$(printf '%s' "$_gwc_password" | openssl passwd -apr1 -stdin)" >/dev/null
    check "Secret ai-gateway-console ready"
  fi
  kubectl apply -f "${REPO_ROOT}/kubernetes/ml-platform/ai-gateway.yaml"
  _restart_if_marked ml-platform ai-gateway || die "Could not restart the AI Gateway with its new credentials."
  # Console ingress, local only. No AWS counterpart on purpose: the console can
  # change the gateway's config, so on EKS it stays in-cluster.
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    kubectl apply -f "${REPO_ROOT}/local/ml-platform/ai-gateway-ingress.yaml"
  fi
  # Small Rust binary with no model to pull, so this is seconds, not minutes.
  kubectl rollout status deployment/ai-gateway -n ml-platform --timeout=180s \
    || warn "AI Gateway did not become ready — check: kubectl logs -n ml-platform deploy/ai-gateway"

  # failureMode: failOpen means unreachable targets are skipped rather than
  # failing the session, so a gateway that is Ready can still be serving fewer
  # tools than expected. Say which targets are actually resolvable now, because
  # the alternative is discovering it later as "the agent lost a tool".
  _gw_missing=""
  for _t in idp:3001 qa:3002 contract:3003 github:3005 argocd:3006 cost:3007 incident:3008 security:3010; do
    _svc="${_t%%:*}-mcp-server"
    kubectl get service "$_svc" -n services-dev &>/dev/null || _gw_missing="${_gw_missing} ${_svc}"
  done
  if [[ -n "$_gw_missing" ]]; then
    warn "AI Gateway targets not present in services-dev:${_gw_missing}"
    warn "  Those tools will be absent from tools/list. incident/security need --adp."
  fi
  check "AI Gateway deployed — /mcp (54 tools) and /v1/messages (Anthropic) on :3000"
  if [[ "$LITELLM" != "true" ]]; then
    warn "  LiteLLM not deployed (--skip-litellm): MCP tools work, model calls will fail upstream."
  fi
else
  warn "Skipping AI Gateway (--skip-gateway). Agents reference the ai-gateway"
  warn "  RemoteMCPServer for tools AND route their model calls through it"
  warn "  (modelconfig*.yaml anthropic.baseUrl), so they will have neither"
  warn "  tools nor a working model until it is deployed."
  # One left from an earlier run still has to follow a changed key.
  _restart_if_marked ml-platform ai-gateway || die "Could not restart the AI Gateway with its new credentials."
fi
timer_end "3a-bis. AI Gateway"

# ── 3b. Langfuse (LLM observability) ──────────────────────────────────────────
timer_start "3b. Langfuse (launch)"

_LANGFUSE_PID=""
_LANGFUSE_LOG=""

if [[ "$LANGFUSE" != "true" ]]; then
  info "Skipping Langfuse (pass --langfuse to enable LLM tracing)."
else
  info "Deploying Langfuse (in the background)..."

  # ── Secrets ────────────────────────────────────────────────────────────────
  # Generated once and then left alone. The salt and encryption key are used to
  # hash API keys and encrypt stored credentials: regenerating either makes
  # every existing trace, API key and integration secret undecryptable, so this
  # block is deliberately create-if-absent rather than apply-always.
  if kubectl get secret langfuse-secrets -n ml-platform >/dev/null 2>&1; then
    info "  langfuse-secrets already exists — keeping it (regenerating would orphan existing data)."
  else
    _lf_pg_password=""
    if [[ "$DEPLOY_MODE" == "aws" ]]; then
      # RDS owns the password; Terraform put it in Secrets Manager.
      _lf_pg_password=$(aws secretsmanager get-secret-value \
        --secret-id "idp-mvp/langfuse" --region "$AWS_REGION" \
        --query SecretString --output text 2>/dev/null \
        | python3 -c "import json,sys; print(json.load(sys.stdin).get('POSTGRES_PASSWORD',''))" 2>/dev/null || true)
      [[ -n "$_lf_pg_password" ]] || die "Could not read POSTGRES_PASSWORD from Secrets Manager idp-mvp/langfuse. Run terraform apply first."
    else
      _lf_pg_password=$(openssl rand -hex 16)
    fi

    kubectl create secret generic langfuse-secrets -n ml-platform \
      --from-literal=salt="$(openssl rand -base64 32)" \
      --from-literal=encryption-key="$(openssl rand -hex 32)" \
      --from-literal=nextauth-secret="$(openssl rand -base64 32)" \
      --from-literal=postgres-password="$_lf_pg_password" \
      --from-literal=clickhouse-password="$(openssl rand -hex 16)" \
      --from-literal=redis-password="$(openssl rand -hex 16)" \
      --from-literal=minio-root-user="langfuse" \
      --from-literal=minio-root-password="$(openssl rand -hex 16)" \
      --dry-run=client -o yaml | kubectl apply -f -
    check "Secret langfuse-secrets created"
  fi

  # ── Headless project init ──────────────────────────────────────────────────
  # Generates the org, project, an admin login and — the part everything else
  # depends on — a deterministic API key pair. KAgent and the MCP servers export
  # OTLP traces authenticated with these, so they must exist before those
  # components start, and must not change on re-runs.
  if kubectl get secret langfuse-init -n ml-platform >/dev/null 2>&1; then
    info "  langfuse-init already exists — reusing the existing project API keys."
  else
    # bootstrap-ai.sh does not otherwise read .idp-config.env; load it here so
    # the admin account uses the org's real contact address rather than a
    # placeholder nobody owns. No-op when setup.sh has not run yet.
    load_idp_config
    _LF_PK="pk-lf-$(openssl rand -hex 16)"
    _LF_SK="sk-lf-$(openssl rand -hex 16)"
    _lf_admin_password=$(openssl rand -base64 18)
    kubectl create secret generic langfuse-init -n ml-platform \
      --from-literal=LANGFUSE_INIT_ORG_ID="idp" \
      --from-literal=LANGFUSE_INIT_ORG_NAME="IDP Platform" \
      --from-literal=LANGFUSE_INIT_PROJECT_ID="idp-agents" \
      --from-literal=LANGFUSE_INIT_PROJECT_NAME="IDP Agents" \
      --from-literal=LANGFUSE_INIT_PROJECT_PUBLIC_KEY="$_LF_PK" \
      --from-literal=LANGFUSE_INIT_PROJECT_SECRET_KEY="$_LF_SK" \
      --from-literal=LANGFUSE_INIT_USER_EMAIL="${CONTACT_EMAIL:-platform@example.com}" \
      --from-literal=LANGFUSE_INIT_USER_NAME="Platform Admin" \
      --from-literal=LANGFUSE_INIT_USER_PASSWORD="$_lf_admin_password" \
      --dry-run=client -o yaml | kubectl apply -f -
    check "Secret langfuse-init created (project API keys minted)"
    info "  Langfuse admin login: ${CONTACT_EMAIL:-platform@example.com} / ${_lf_admin_password}"
    info "  (also recoverable via: kubectl get secret langfuse-init -n ml-platform -o jsonpath='{.data.LANGFUSE_INIT_USER_PASSWORD}' | base64 -d)"
  fi

  # Hand the same key pair to KAgent as an OTLP Basic auth header. kagent passes
  # no explicit headers to its OTLP exporter, so the SDK's own env parsing picks
  # OTEL_EXPORTER_OTLP_TRACES_HEADERS up on both its Python and Go runtimes.
  # The value uses OTEL's `key=value` env encoding, not an HTTP header line.
  _langfuse_read_keys || die "secret/langfuse-init has no usable project key pair — delete it and re-run to re-mint."
  kubectl create secret generic langfuse-kagent-otel -n kagent \
    --from-literal=OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Basic ${_LF_BASIC}" \
    --dry-run=client -o yaml | kubectl apply -f -
  check "Secret langfuse-kagent-otel created (OTLP auth for KAgent)"

  # Everything else that exports traces reads the pair from a `langfuse-otel`
  # Secret in its own namespace. services-dev is labelled here rather than in a
  # manifest because the namespace is created on demand by the MCP deploy pass
  # below; developer namespaces opt in with the same label at any time and pick
  # the keys up via --langfuse-keys-only.
  kubectl create namespace services-dev --dry-run=client -o yaml | kubectl apply -f - >/dev/null 2>&1 || true
  kubectl label namespace services-dev "$LANGFUSE_NS_LABEL" --overwrite >/dev/null 2>&1 || true
  _replicate_langfuse_keys || true
  _mirror_langfuse_keys_to_secrets_manager

  # Backstage's /langfuse proxy authenticates with the same key pair — this is
  # what makes the AI Observability page show live data instead of a 401.
  # Same mechanism as GRAFANA_TOKEN in bootstrap-local.sh: env var locally,
  # deployment env on AWS.
  if [[ "$DEPLOY_MODE" == "local" ]]; then
    _lf_env="${REPO_ROOT}/local/backstage/.env"
    touch "$_lf_env"
    if grep -q "^LANGFUSE_BASIC_AUTH=" "$_lf_env" 2>/dev/null; then
      sed -i.bak "s|^LANGFUSE_BASIC_AUTH=.*|LANGFUSE_BASIC_AUTH=${_LF_BASIC}|" "$_lf_env" && rm -f "${_lf_env}.bak"
    else
      echo "LANGFUSE_BASIC_AUTH=${_LF_BASIC}" >> "$_lf_env"
    fi
    check "LANGFUSE_BASIC_AUTH written to local/backstage/.env"

    # Compose reads .env for interpolation at container-create time only, so the
    # already-running Backstage still holds the old (or no) value — and
    # bootstrap-local.sh always starts Backstage before this script runs. Without
    # this recreate a fresh install ends with the AI Observability page showing a
    # 401 banner, which reads as a broken deploy rather than a pending step.
    # The AWS branch below restarts the Deployment itself.
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "backstage-backstage-1"; then
      _lf_compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
      # Defaulted rather than bare: the script runs under `set -u`, and _provider
      # is assigned in a branch far above this one.
      [[ "${_provider:-kind}" == "rancher-desktop" ]] && \
        _lf_compose="${_lf_compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
      info "  Recreating the Backstage container to pick it up..."
      # --no-build is deliberate: this must never trigger the multi-stage image
      # build, which is far heavier than anything else here and would compete
      # with the Langfuse pods still starting up.
      if $_lf_compose up -d --no-build backstage >/dev/null 2>&1; then
        check "Backstage restarted with LANGFUSE_BASIC_AUTH"
      else
        warn "  Could not recreate Backstage automatically. Run:"
        warn "    ${_lf_compose} up -d --no-build backstage"
      fi
    else
      info "  Start Backstage with ./scripts/bootstrap-local.sh --start-backstage to pick it up."
    fi
  elif kubectl get deployment backstage -n backstage >/dev/null 2>&1; then
    # Through External Secrets, not `kubectl set env`: that put the credential in
    # plaintext in the Deployment spec and any re-apply of deployment.yaml dropped
    # it (#317). The ExternalSecret reads the pair _mirror_langfuse_keys_to_secrets_manager
    # just wrote; deployment.yaml picks it up via an optional envFrom.
    kubectl apply -f "${REPO_ROOT}/aws/backstage/langfuse-external-secret.yaml" >/dev/null
    # Force a sync now rather than waiting out refreshInterval — the keys may
    # have just been re-minted.
    kubectl annotate externalsecret backstage-langfuse -n backstage \
      "force-sync=$(date +%s)" --overwrite >/dev/null
    if kubectl wait externalsecret/backstage-langfuse -n backstage \
         --for=condition=Ready --timeout=60s >/dev/null 2>&1; then
      check "ExternalSecret backstage-langfuse synced"
      # Clusters bootstrapped before #317 carry a literal LANGFUSE_BASIC_AUTH env
      # entry, which would shadow the envFrom value; remove it (no-op when
      # absent). Only once the Secret has synced, so a failed sync never leaves
      # Backstage with no credential at all. The restart is still needed:
      # envFrom is read at pod start only.
      kubectl set env deployment/backstage -n backstage LANGFUSE_BASIC_AUTH- >/dev/null 2>&1 || true
      kubectl rollout restart deployment/backstage -n backstage >/dev/null
      check "Backstage restarted with LANGFUSE_BASIC_AUTH from External Secrets"
    else
      # Most likely the Backstage IRSA role predates the terraform/iam.tf grant
      # on idp-mvp/langfuse/project-keys — bootstrap.sh's terraform apply adds it.
      warn "  ExternalSecret backstage-langfuse not Ready after 60s — the AI Observability page will show a 401 until it syncs."
      warn "    kubectl describe externalsecret backstage-langfuse -n backstage"
      warn "    If it reports AccessDenied, run terraform apply (or ./scripts/bootstrap.sh) to grant the Backstage role read access."
    fi
  fi

  # Terraform outputs are read here, on the main thread, so a missing output
  # still aborts via die() — inside the background job it could not.
  _LF_VALUES="${REPO_ROOT}/kubernetes/ml-platform/langfuse-values.yaml"
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    LANGFUSE_DB_HOST=$(tf_output langfuse_db_host)
    [[ -n "$LANGFUSE_DB_HOST" ]] || die "Could not read langfuse_db_host from Terraform outputs. Run terraform apply first."
    LANGFUSE_BUCKET=$(tf_output langfuse_blobs_bucket_name)
    [[ -n "$LANGFUSE_BUCKET" ]] || die "Could not read langfuse_blobs_bucket_name from Terraform outputs."
    LANGFUSE_ROLE_ARN=$(tf_output langfuse_role_arn)
    [[ -n "$LANGFUSE_ROLE_ARN" ]] || die "Could not read langfuse_role_arn from Terraform outputs."

    # Rendered to a temp file rather than passed as --set: helm_upgrade_cached
    # hashes values-file CONTENT, not path, so a mktemp target still caches.
    _LF_VALUES=$(mktemp)
    sed -e "s|LANGFUSE_DB_HOST_PLACEHOLDER|${LANGFUSE_DB_HOST}|g" \
        -e "s|LANGFUSE_BLOBS_BUCKET_PLACEHOLDER|${LANGFUSE_BUCKET}|g" \
        -e "s|LANGFUSE_ROLE_ARN_PLACEHOLDER|${LANGFUSE_ROLE_ARN}|g" \
        -e "s|AWS_REGION_PLACEHOLDER|${AWS_REGION}|g" \
        "${REPO_ROOT}/aws/ml-platform/langfuse-values.yaml" > "$_LF_VALUES"
  fi

  helm repo add langfuse https://langfuse.github.io/langfuse-k8s >/dev/null 2>&1 || true
  helm repo update langfuse >/dev/null 2>&1 || true

  _LANGFUSE_LOG=$(mktemp)
  (
    set -e
    # 25m, not the 10m the other releases use. A first install pulls roughly
    # 1.5GB of images — langfuse/langfuse is ~350MB on its own and the four
    # Bitnami subcharts (postgresql, clickhouse, valkey, minio) are each in the
    # same range. Measured on a local Kind cluster: 4m45s for the web image
    # alone. On top of that ClickHouse runs its schema migration on first boot
    # and langfuse-web crash-restarts until Postgres accepts connections, which
    # is normal convergence rather than failure. A 10m budget fails the release
    # while everything is still healthily pulling.
    helm_upgrade_cached langfuse ml-platform langfuse/langfuse \
      --version "$LANGFUSE_CHART_VERSION" \
      --namespace ml-platform \
      --values "$_LF_VALUES" \
      --wait --timeout "${HELM_WAIT_XL}"
    kubectl rollout status deployment/langfuse-web -n ml-platform --timeout=600s
    if [[ "$DEPLOY_MODE" == "aws" ]]; then
      check "Langfuse deployed (Postgres → RDS, blobs → s3://${LANGFUSE_BUCKET})"
    else
      check "Langfuse deployed → http://langfuse.idp.local"
    fi
  ) >"$_LANGFUSE_LOG" 2>&1 &
  _LANGFUSE_PID=$!
fi

timer_end "3b. Langfuse (launch)"

# ── 4. KAgent ─────────────────────────────────────────────────────────────────
timer_start "4. KAgent install + patches"

if [[ "$SKIP_KAGENT" == "true" ]]; then
  info "Skipping KAgent (--skip-kagent)."
  warn "  Agents already in the cluster don't get new gateway tokens. If their tools fail with 401, re-run without --skip-kagent."
else
  # Pinned to the verified latest release (0.10.0).
  # 0.9.4 shipped a broken `kagent-adk` console script in the app image
  # (ImportError: cannot import name 'run_cli' from 'kagent.adk.cli'), which
  # crash-looped every Agent pod (idp-assistant, qa-assistant, etc.) — fixed
  # upstream in 0.10.0. 0.9.4 also had two missing HTTP handlers
  # (/api/modelproviderconfigs, /api/promptlibraries) that returned plain-text
  # 404 and crashed the Next.js UI; the nginx intercept patch below papers over
  # that for 0.9.4 and is left in place as a harmless no-op if 0.10.0 already
  # implements those handlers (re-verify if the UI now needs real data there).
  KAGENT_CHART_VERSION="0.10.0"

  KAGENT_VALUES="${REPO_ROOT}/local/kagent/values.yaml"
  [[ "$DEPLOY_MODE" == "aws" ]] && KAGENT_VALUES="${REPO_ROOT}/aws/kagent/values.yaml"

  # ── Langfuse tracing overlay ────────────────────────────────────────────────
  # Appended only when Langfuse is deployed: the endpoint below resolves to
  # nothing otherwise, and kagent would retry-and-fail export on every agent
  # turn. Committing it to the values files would make tracing-on the default.
  #
  # Written to a temp file, which is fine for the fingerprint: _kagent_fp hashes
  # the values file's CONTENT, not its path.
  #
  # protocol MUST be the literal "http/protobuf". kagent compares against that
  # exact string and silently falls back to gRPC for anything else (including
  # the intuitive "http"), which would export gRPC frames at Langfuse's HTTP
  # ingest path and drop every span with no error surfaced.
  if [[ "$LANGFUSE" == "true" ]]; then
    _KAGENT_VALUES_LF=$(mktemp)
    cat "$KAGENT_VALUES" > "$_KAGENT_VALUES_LF"
    cat >> "$_KAGENT_VALUES_LF" <<'EOF'

# ── Appended by scripts/bootstrap-ai.sh --langfuse (do not commit) ───────────
otel:
  tracing:
    enabled: true
    exporter:
      otlp:
        endpoint: "http://langfuse-web.ml-platform.svc.cluster.local:3000/api/public/otel/v1/traces"
        protocol: "http/protobuf"
        insecure: true
        timeout: 15000
controller:
  envFrom:
    - secretRef:
        name: langfuse-kagent-otel
EOF
    KAGENT_VALUES="$_KAGENT_VALUES_LF"
    info "KAgent will export LLM traces to Langfuse."
  fi

  # Skip-if-unchanged (lib.sh): a re-run against an already-healthy cluster
  # shouldn't pay for two full `helm upgrade` cycles plus a 5m --wait when the
  # pinned chart version and values file are byte-identical to the last
  # successful install. Both fall through to a real install on any version bump,
  # values edit, or release Helm no longer reports as deployed.
  # AWS: KAgent's database on RDS (terraform/rds.tf, created with enable_ai)
  # instead of the chart's bundled single-pod Postgres. The URL Secret must exist
  # before the chart installs (the controller mounts it), and pgvector must be
  # created before the controller runs its vector migrations. If either step
  # fails, this run stays on the bundled Postgres rather than leaving the
  # controller unable to start.
  KAGENT_USE_RDS=false
  KAGENT_EXTRA_VALUES=()
  if [[ "$DEPLOY_MODE" == "aws" && -n "$(tf_output kagent_db_secret_arn)" ]]; then
    info "Wiring KAgent to its RDS database..."
    kubectl create namespace kagent --dry-run=client -o yaml | kubectl apply -f -
    KAGENT_ESO_ROLE_ARN=$(tf_output kagent_eso_role_arn)
    sed "s|AWS_REGION_PLACEHOLDER|${AWS_REGION}|g" \
      "${REPO_ROOT}/aws/kagent/external-secret.yaml" | kubectl apply -f -
    [[ -n "$KAGENT_ESO_ROLE_ARN" ]] && kubectl annotate serviceaccount kagent-eso-sa -n kagent \
      "eks.amazonaws.com/role-arn=${KAGENT_ESO_ROLE_ARN}" --overwrite
    kubectl apply -f "${REPO_ROOT}/aws/kagent/db-external-secret.yaml"
    if kubectl wait --for=condition=Ready externalsecret/kagent-db -n kagent --timeout=180s >/dev/null 2>&1; then
      kubectl delete pod kagent-db-init -n kagent --ignore-not-found >/dev/null 2>&1
      if kubectl run kagent-db-init -n kagent --rm -i --restart=Never --quiet \
           --image=postgres:17-alpine \
           --overrides='{"spec":{"containers":[{"name":"kagent-db-init","image":"postgres:17-alpine",
             "command":["sh","-c","psql \"$(cat /db/url)\" -v ON_ERROR_STOP=1 -c \"CREATE EXTENSION IF NOT EXISTS vector\""],
             "volumeMounts":[{"name":"db","mountPath":"/db","readOnly":true}]}],
             "volumes":[{"name":"db","secret":{"secretName":"kagent-db"}}]}}' >/dev/null; then
        KAGENT_USE_RDS=true
        KAGENT_EXTRA_VALUES=(--values "${REPO_ROOT}/aws/kagent/values-rds.yaml")
        check "KAgent database: RDS (pgvector ready)"
      else
        warn "Could not create the pgvector extension on KAgent's RDS database — staying on the bundled Postgres this run."
      fi
    else
      warn "ExternalSecret kagent/kagent-db not Ready after 180s — staying on the bundled Postgres this run. Check: kubectl describe externalsecret kagent-db -n kagent"
    fi
  fi

  _crds_fp_file="${CACHE_DIR}/kagent-crds.fingerprint"
  _crds_fp="${KAGENT_CHART_VERSION}"
  _kagent_fp_file="${CACHE_DIR}/kagent.fingerprint"
  _kagent_fp="${KAGENT_CHART_VERSION}:$(_sha256 "$KAGENT_VALUES"):${KAGENT_USE_RDS}"

  if helm_release_unchanged kagent-crds kagent "$_crds_fp_file" "$_crds_fp"; then
    info "KAgent CRDs already at v${KAGENT_CHART_VERSION} — skipping reinstall."
  else
    info "Installing KAgent CRDs via Helm (OCI registry, v${KAGENT_CHART_VERSION})..."
    helm upgrade --install kagent-crds \
      oci://ghcr.io/kagent-dev/kagent/helm/kagent-crds \
      --version "${KAGENT_CHART_VERSION}" \
      --namespace kagent \
      --create-namespace \
      --wait \
      --timeout "${HELM_WAIT_SHORT}"
    helm_record_fingerprint "$_crds_fp_file" "$_crds_fp"
  fi

  # --force-conflicts: Helm v4 uses server-side apply; the kubectl patches below
  # take field ownership on first install, so subsequent helm upgrades would
  # fail with "conflict with kubectl-patch" without this flag.
  # The chart's default top-level `registry: cr.kagent.dev` (inherited by
  # controller/ui/agent images whose own image.registry is empty) points at a
  # registry that doesn't actually host these images — the real images live at
  # ghcr.io (same host the OCI chart itself was just pulled from). Without this
  # override, kagent-controller and kagent-ui sit in ImagePullBackOff forever.
  if helm_release_unchanged kagent kagent "$_kagent_fp_file" "$_kagent_fp"; then
    info "KAgent already installed (v${KAGENT_CHART_VERSION}, values unchanged) — skipping reinstall."
  else
    info "Installing KAgent via Helm (OCI registry, v${KAGENT_CHART_VERSION})..."
    helm upgrade --install kagent \
      oci://ghcr.io/kagent-dev/kagent/helm/kagent \
      --version "${KAGENT_CHART_VERSION}" \
      --namespace kagent \
      --values "${KAGENT_VALUES}" \
      ${KAGENT_EXTRA_VALUES[@]+"${KAGENT_EXTRA_VALUES[@]}"} \
      --set registry=ghcr.io \
      --force-conflicts
    helm_record_fingerprint "$_kagent_fp_file" "$_kagent_fp"
  fi
  # Don't --wait here: built-in Agent CRDs (argo-rollouts, cilium, etc.) take
  # longer than helm's wait window to reach Ready. Poll the controller pod only.
  # Run this on the skip path too — cheap when the Deployment is already
  # Available, and it still catches a pod knocked over since the last run.
  kubectl rollout status deployment/kagent-controller -n kagent --timeout=5m || \
    warn "kagent-controller not ready yet — pods are starting, will self-heal. Continuing..."

  check "KAgent installed (v${KAGENT_CHART_VERSION})"

  # ── 4b. Patch PostgreSQL to use pgvector image ───────────────────────────────
  # The KAgent helm chart (v0.9.2) does not propagate postgres.bundled.image or
  # postgres.vectorEnabled into the rendered Deployment/ConfigMap.  We patch
  # them directly so the `memory` table (vector(768) column) can be created.
  # Both patches are idempotent, but the rollouts they trigger are not free —
  # applying them unconditionally costs a postgres rollout plus a full
  # controller restart (two `rollout status --timeout=5m` waits) on every run.
  # Read the live state instead and skip the whole block when it's already
  # converged; any drift (fresh install, helm upgrade that reverted a field)
  # still falls through to the real patch path.
  _pg_image=$(kubectl get deployment kagent-postgresql -n kagent \
    -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || echo "")
  _vector_enabled=$(kubectl get configmap kagent-controller -n kagent \
    -o jsonpath='{.data.DATABASE_VECTOR_ENABLED}' 2>/dev/null || echo "")

  # The controller used to be restarted twice per run: once here (to pick up
  # DATABASE_VECTOR_ENABLED) and again in section 5 (to reconcile the Agent CRs
  # applied after it came up), each with its own multi-minute rollout wait. The
  # restart now happens once, after the Agent manifests are applied — see
  # "5c. Restart kagent-controller" below. This flag records whether it's needed.
  _ctrl_restart_needed=false

  if [[ "$KAGENT_USE_RDS" == "true" ]]; then
    check "KAgent uses RDS — no bundled Postgres to patch."
  elif [[ "$_pg_image" == "pgvector/pgvector:pg18" && "$_vector_enabled" == "true" ]]; then
    check "pgvector image + DATABASE_VECTOR_ENABLED already applied — skipping patch and controller restart."
  else
    _ctrl_restart_needed=true
    info "Patching kagent-postgresql to pgvector image and enabling DATABASE_VECTOR_ENABLED..."

    # Switch the bundled postgres to the pgvector-enabled image.
    # --field-manager=helm: claim ownership as helm so the next helm upgrade can
    # overwrite these fields without a server-side-apply conflict.
    kubectl patch deployment kagent-postgresql -n kagent \
      --field-manager=helm \
      --type='json' \
      --patch='[{"op":"replace","path":"/spec/template/spec/containers/0/image","value":"pgvector/pgvector:pg18"},{"op":"replace","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"IfNotPresent"}]'
    kubectl rollout status deployment/kagent-postgresql -n kagent --timeout=5m || \
      warn "kagent-postgresql rollout slow (cold pgvector image + probe ramp-up) — continuing; will retry connection below."

    # Enable vector support in the controller ConfigMap.
    kubectl patch configmap kagent-controller -n kagent \
      --field-manager=helm \
      --patch='{"data":{"DATABASE_VECTOR_ENABLED":"true"}}'

    # Wait for postgres to be accepting connections, then create the extension.
    # Re-resolve the pod on *every* attempt rather than capturing it up front:
    # the pgvector rollout above may still be replacing the pod, and a name
    # captured too early points at the pre-patch postgres image, where
    # CREATE EXTENSION fails with `extension "vector" is not available`.
    PG_POD=""
    for i in $(seq 1 40); do
      PG_POD=$(kubectl get pod -n kagent --no-headers 2>/dev/null \
        | awk '/postgresql/ && /Running/ {print $1; exit}')
      if [[ -n "$PG_POD" ]] && kubectl exec -n kagent "$PG_POD" -- \
           psql -U kagent -d kagent -c "SELECT 1" &>/dev/null; then
        break
      fi
      sleep 3
    done

    _pgvector_hint="kubectl exec -n kagent <pg-pod> -- psql -U kagent -d kagent -c 'CREATE EXTENSION vector;'"
    if [[ -z "$PG_POD" ]]; then
      warn "kagent-postgresql never became ready — pgvector extension NOT created. kagent-controller will crash-loop on 'vector migrations require pgvector'. Retry: ${_pgvector_hint}"
    else
      kubectl exec -n kagent "$PG_POD" -- \
        psql -U kagent -d kagent -c "CREATE EXTENSION IF NOT EXISTS vector;" 2>&1 || true
      # Verify instead of assuming. The CREATE above is best-effort, and
      # reporting success without checking is what previously printed
      # "✓ pgvector extension enabled" over a failed CREATE, leaving the
      # controller to crash-loop until someone read its logs.
      if kubectl exec -n kagent "$PG_POD" -- \
           psql -U kagent -d kagent -tAc \
           "SELECT 1 FROM pg_extension WHERE extname='vector'" 2>/dev/null | grep -q 1; then
        check "pgvector extension enabled → memory table will be created on controller restart"
      else
        warn "pgvector extension NOT enabled on ${PG_POD} — kagent-controller will crash-loop on 'vector migrations require pgvector'. Confirm the pod runs pgvector/pgvector:pg18, then: ${_pgvector_hint}"
      fi
    fi
  fi

  timer_end "4. KAgent install + patches"

  # ── 5. KAgent resources ─────────────────────────────────────────────────────
  timer_start "5. KAgent resources"

  info "Applying KAgent ModelConfig, Ingress, agents, and MCP server registrations..."
  # One `kubectl apply` with repeated -f instead of ~16 separate invocations:
  # these objects are independent (distinct ModelConfigs/RemoteMCPServers/
  # Agents), so there is nothing to order between them, and a single call pays
  # one process spawn and one client-side discovery round trip instead of 16.
  # There is one RemoteMCPServer now — ai-gateway — and every agent references
  # it, so there is no longer a per-agent toolserver selection to compute. It is
  # in the always-applied base list below, which matters because an Agent whose
  # RemoteMCPServer is absent fails to compile with
  # "RemoteMCPServer.kagent.dev ai-gateway not found".
  # Agent selection itself was resolved and validated at the top of this script.

  _agents_selected="$AGENTS_SELECTED"
  for _a in ${_agents_selected//,/ }; do
    [[ -f "${REPO_ROOT}/kubernetes/kagent/${_a}-agent.yaml" ]] || {
      err "Agent '$_a' has no manifest at kubernetes/kagent/${_a}-agent.yaml"; exit 1; }
  done

  if [[ -n "$_agents_selected" ]]; then
    info "KAgent agents: $_agents_selected"
  else
    info "KAgent agents: none (--agents none) — runtime installs, no agent pods"
  fi

  # Base: model configs, RBAC, and the single gateway toolserver. Never selectable.
  _kagent_manifests=(
    modelconfig.yaml
    modelconfig-haiku.yaml
    modelconfig-sonnet.yaml
    modelconfig-opus.yaml
    idp-mcp-server-rbac.yaml
    ai-gateway-toolserver.yaml
  )

  # The agents themselves.
  for _a in ${_agents_selected//,/ }; do
    _kagent_manifests+=("${_a}-agent.yaml")
  done
  # Conditional — the OpenAI ModelConfig is only functional with a key present.
  [[ -n "${OPENAI_API_KEY:-}" ]] && _kagent_manifests+=(modelconfig-openai.yaml)
  # Conditional — claude-sonnet-bedrock only resolves once LiteLLM is deployed
  # (ADR-0008): it's LiteLLM's own model_list that maps this name to a real
  # Bedrock-backed model, not the gateway or KAgent. Applying it without
  # --litellm would let the ai-agent-kagent template's Bedrock option create
  # an Agent that references a name nothing can serve.
  [[ "$LITELLM" == "true" ]] && _kagent_manifests+=(modelconfig-bedrock.yaml)

  # --adp applies these three further down, whatever --agents says.
  _agents_kept="$_agents_selected"
  if $ADP; then
    _agents_kept="${_agents_kept:+${_agents_kept},}incident,security,onboarding"
  fi
  # Tokens first: the agents and the toolserver below name these Secrets.
  _token_manifests=()
  for _a in ${_agents_kept//,/ }; do
    _token_manifests+=("${REPO_ROOT}/kubernetes/kagent/${_a}-agent.yaml")
  done
  _ensure_agent_token kagent-controller '[]' \
    || die "Could not issue kagent-controller's gateway token. See the error above, then re-run."
  _ensure_manifest_tokens ${_token_manifests[@]+"${_token_manifests[@]}"} \
    || die "Could not issue the agents' gateway tokens. See the error above, then re-run."

  _kagent_apply_args=()
  for _m in "${_kagent_manifests[@]}"; do
    _kagent_apply_args+=(-f "${REPO_ROOT}/kubernetes/kagent/${_m}")
  done
  kubectl apply "${_kagent_apply_args[@]}"

  # Prune the eight per-server RemoteMCPServer CRs the gateway replaced. A
  # cluster bootstrapped before the consolidation still has them, and nothing
  # references them any more — but they are not inert: each still advertises a
  # direct route to an MCP server, which is exactly the bypass the gateway
  # exists to remove. Applied here rather than only in --destroy so a plain
  # re-run converges an existing cluster.
  for _old_ts in idp-mcp-server qa-mcp-server contract-mcp-server github-mcp-server \
                 argocd-mcp-server cost-mcp-server incident-mcp-server security-mcp-server; do
    if kubectl get remotemcpservers.kagent.dev -n kagent "$_old_ts" >/dev/null 2>&1; then
      info "  Pruning superseded RemoteMCPServer: $_old_ts (replaced by ai-gateway)"
      kubectl delete remotemcpservers.kagent.dev -n kagent "$_old_ts" --wait=false >/dev/null 2>&1 || true
    fi
  done

  # Prune agents that are no longer selected, so re-running with a shorter
  # --agents list actually removes them instead of silently leaving the previous
  # run's pods consuming CPU. The Agent CR name does not match its filename
  # (idp-agent.yaml declares "idp-assistant", cost-agent.yaml declares
  # "cost-agent"), so read the real name out of each manifest rather than
  # guessing it. Deleting the Agent CR is enough -- the kagent controller owns
  # the Deployment and garbage-collects it.
  for _a in ${AGENTS_ALL//,/ }; do
    case ",${_agents_kept}," in
      *",$_a,"*) continue ;;   # still wanted, keep it
    esac
    _mf="${REPO_ROOT}/kubernetes/kagent/${_a}-agent.yaml"
    [[ -f "$_mf" ]] || continue
    _cr=$(awk '/^kind: Agent/{k=1} k&&/^  name:/{print $2; exit}' "$_mf")
    [[ -n "$_cr" ]] || continue
    if kubectl get agents.kagent.dev -n kagent "$_cr" >/dev/null 2>&1; then
      info "  Pruning deselected agent: $_cr"
      kubectl delete agents.kagent.dev -n kagent "$_cr" --wait=false >/dev/null 2>&1 || true
    fi
    kubectl delete secret "${_cr}-gateway-token" -n kagent --ignore-not-found >/dev/null \
      || warn "Could not delete ${_cr}'s gateway token (Secret kagent/${_cr}-gateway-token)."
  done

  if $ADP; then
    info "Applying Agentic Development Platform (ADP) components (docs/agentic-platform.md)..."
    # Populated incrementally as ADP phases land — see docs/agentic-platform.md
    # for what each phase adds. Manifests referenced here are applied only if
    # present, so bootstrap-ai.sh --adp is always safe to run against whatever
    # ADP phases have shipped so far.
    for _adp_manifest in incident-agent.yaml \
                         security-mcp-server-rbac.yaml security-agent.yaml \
                         onboarding-agent.yaml; do
      if [[ -f "${REPO_ROOT}/kubernetes/kagent/${_adp_manifest}" ]]; then
        kubectl apply -f "${REPO_ROOT}/kubernetes/kagent/${_adp_manifest}"
      fi
    done
  fi

  # Agents this script doesn't apply, such as those scaffolded from Backstage.
  _ensure_cluster_agent_tokens \
    || die "Could not give every agent in the cluster its gateway token. See the error above, then re-run."

  # kubernetes/monitoring/ is shared between local and AWS (see CLAUDE.md's
  # repo-layout table) — this used to be nested inside the AWS-only branch
  # below, so a local (Kind) install never got it applied and MCP/AI-gateway
  # cost metrics silently never reached Prometheus/Grafana there.
  info "Applying Prometheus ServiceMonitor for kagent namespace..."
  kubectl apply -f "${REPO_ROOT}/kubernetes/monitoring/servicemonitor-kagent.yaml"
  check "ServiceMonitor applied — MCP metrics now scraped by Prometheus"

  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    # AWS: sync Anthropic API key via ExternalSecret + use ALB ingress
    KAGENT_ESO_ROLE_ARN=$(tf_output kagent_eso_role_arn)
    [[ -n "$KAGENT_ESO_ROLE_ARN" ]] || die "Could not read kagent_eso_role_arn from Terraform outputs."
    sed "s|AWS_REGION_PLACEHOLDER|${AWS_REGION}|g" \
      "${REPO_ROOT}/aws/kagent/external-secret.yaml" | kubectl apply -f -
    kubectl annotate serviceaccount kagent-eso-sa \
      -n kagent \
      "eks.amazonaws.com/role-arn=${KAGENT_ESO_ROLE_ARN}" \
      --overwrite
    # LiteLLM's own ExternalSecret (litellm-external-secret.yaml) is applied
    # earlier, in "3a-ter. LiteLLM" — before that Deployment's rollout status
    # is checked, since its envFrom Secret is required rather than optional.
    kubectl apply -f "${REPO_ROOT}/aws/kagent/ingress.yaml"
    kubectl apply -f "${REPO_ROOT}/aws/kagent/ingress-idp-assistant.yaml"
    check "IDP + QA + Contract agents defined (claude-haiku-4-5-20251001)"
    check "KAgent ExternalSecret → idp-mvp/kagent (Secrets Manager)"
    check "KAgent UI ingress → ALB (AWS Load Balancer Controller)"
    check "IDP Assistant A2A ingress → ALB (AWS Load Balancer Controller)"

    # Patch Backstage's externalLinks.kagent with the real ALB hostname, now
    # that the Ingress above exists — Backstage is already deployed by this
    # point (bootstrap.sh runs this script in Phase 6, after deploying
    # Backstage in Phase 5.6), so this is a separate patch+restart from the
    # ArgoCD/Grafana one bootstrap.sh does for its own two externalLinks.
    info "Waiting for KAgent UI LoadBalancer hostname..."
    KAGENT_URL=""
    for i in $(seq 1 36); do
      KAGENT_URL=$(alb_ingress_url kagent-ui kagent)
      [[ -n "$KAGENT_URL" ]] && break
      sleep 10
    done
    if [[ -n "$KAGENT_URL" ]]; then
      kubectl get configmap backstage-config -n backstage -o json \
        | sed "s|KAGENT_ALB_URL|${KAGENT_URL}|g" \
        | kubectl apply -f -
      # The scaffolder actions read KAGENT_EXTERNAL_URL from the deployment's env
      # (idpDeployAgent.ts, idpSetupContractTesting.ts), which the configmap patch
      # above does not touch — it stayed as the literal "http://KAGENT_ALB_URL",
      # so every scaffolded agent reported an unreachable UI. Observed 2026-08-13.
      kubectl set env deployment/backstage -n backstage \
        KAGENT_EXTERNAL_URL="http://${KAGENT_URL}" >/dev/null
      kubectl rollout restart deployment/backstage -n backstage
      check "externalLinks.kagent patched with ALB hostname"
    else
      warn "KAgent UI ALB hostname not ready — leaving externalLinks.kagent as a placeholder."
    fi
  else
    # Local: create API key secret directly + nginx ingresses (HTTP)
    # Delete first: machines that ran the pre-fe4fce2 bootstrap-ai.sh have
    # ingresses with a `tls:` block on disk in the cluster. `kubectl apply`
    # uses server-side apply with a different field manager, which can leave
    # the old `tls.secretName: kagent-tls` field behind — nginx then serves
    # its fake default certificate for HTTPS requests and the browser shows
    # a cert error. Recreating the ingress objects guarantees a clean spec.
    kubectl delete ingress kagent-ui idp-assistant -n kagent --ignore-not-found 2>/dev/null || true
    kubectl apply -f "${REPO_ROOT}/local/kagent/ingress.yaml"
    kubectl apply -f "${REPO_ROOT}/local/kagent/ingress-idp-assistant.yaml"
    # Backstage reaches agents here so X-Backstage-User survives (the
    # controller's A2A proxy drops it).
    kubectl apply -f "${REPO_ROOT}/local/kagent/ingress-agents.yaml"
    check "IDP + QA + Contract agents defined (claude-haiku-4-5-20251001)"
    check "KAgent UI ingress → http://kagent.idp.local"
    check "IDP Assistant ingress → http://idp-assistant.idp.local"
    check "Agent A2A ingress → http://kagent-agents.idp.local/<agent>/"

    # ── 5c. SSR resolution ────────────────────────────────────────────────────
    # Next.js SSR API calls are routed via ui.backendInternalUrl in
    # local/kagent/values.yaml → kagent-controller.kagent.svc.cluster.local:8083
    # No hostAliases patch needed; the controller is reached directly in-cluster.
    check "kagent-ui SSR → kagent-controller.kagent.svc.cluster.local:8083"
  fi

  # ── 5b. Apply repo-managed nginx config to fix KAgent v0.9.4 broken UI pages ─
  # aws/kagent/nginx.conf (committed) contains two bug fixes for v0.9.4:
  #   Bug 1: /api/modelproviderconfigs + /api/promptlibraries return plain-text
  #          404 → JSON.parse() throws in Next.js → pages crash. Fixed with
  #          nginx intercept returning {"error":false,"data":[]}.
  #   Bug 2: crypto.randomUUID() requires HTTPS (secure context). Over HTTP the
  #          function is undefined → TypeError crash. Fixed with a sub_filter
  #          polyfill injected before </head>.
  #
  # After applying, we remove the Helm management annotations so that
  # `helm upgrade kagent` does NOT overwrite this ConfigMap. The source of truth
  # is aws/kagent/nginx.conf in the repo; bootstrap-ai.sh re-applies it each run.
  NGINX_CONF_SRC="${REPO_ROOT}/aws/kagent/nginx.conf"
  info "Applying repo nginx config to fix /agents/new and /prompts/new (KAgent v0.9.4 bugs)..."
  kubectl create configmap kagent-ui-config \
    --namespace kagent \
    --from-file=nginx.conf="${NGINX_CONF_SRC}" \
    --dry-run=client -o yaml | kubectl apply -f -
  # Disown from Helm so helm upgrade kagent does not overwrite this ConfigMap.
  kubectl annotate configmap kagent-ui-config -n kagent \
    meta.helm.sh/release-name- \
    meta.helm.sh/release-namespace- \
    --overwrite 2>/dev/null || true
  kubectl label configmap kagent-ui-config -n kagent \
    app.kubernetes.io/managed-by- \
    --overwrite 2>/dev/null || true
  check "nginx config applied from repo + disowned from Helm (upgrade-safe)"

  # ── 5c. Restart kagent-controller (once) ────────────────────────────────────
  # One restart now covers both reasons the controller used to be bounced twice
  # per run:
  #   1. picking up DATABASE_VECTOR_ENABLED=true from the 4b ConfigMap patch
  #      (and running the AutoMigrate that creates the memory table), and
  #   2. re-reconciling the Agent CRs applied just above — without it, agents
  #      created after the controller started can sit at "Deployment is not
  #      ready, 0/1 pods are ready" because the controller holds stale status.
  # Both are now upstream of this point, so the restart is done here, once.
  #
  # Skipped entirely when 4b found nothing to patch AND every Agent already
  # reports Ready=True — i.e. a converged re-run, where bouncing the controller
  # only costs a rollout and drops the UI for a moment.
  _ctrl_mark="$(_restart_mark kagent kagent-controller)" || die "Could not read deployment kagent/kagent-controller."
  [[ -z "$_ctrl_mark" ]] || _ctrl_restart_needed=true   # a gateway token changed
  if [[ "$_ctrl_restart_needed" != "true" ]]; then
    _agents_total=$(kubectl get agents -n kagent --no-headers 2>/dev/null | wc -l | tr -d ' ')
    _agents_ready=$(kubectl get agents -n kagent \
      -o jsonpath='{range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' \
      2>/dev/null | grep -c '^True$' || true)
    if [[ "$_agents_total" == "0" || "$_agents_ready" != "$_agents_total" ]]; then
      info "  ${_agents_ready}/${_agents_total} agents Ready — restarting controller to reconcile."
      _ctrl_restart_needed=true
    fi
  fi

  if [[ "$_ctrl_restart_needed" == "true" ]]; then
    info "Restarting kagent-controller (pgvector config + agent reconcile)..."
    if [[ -n "$_ctrl_mark" ]]; then
      _restart_if_marked kagent kagent-controller \
        || die "Could not restart kagent-controller, so agents still use their old gateway tokens. Re-run to retry."
    else
      kubectl rollout restart deployment/kagent-controller -n kagent 2>/dev/null || true
    fi
    kubectl rollout status  deployment/kagent-controller -n kagent --timeout=5m 2>/dev/null || \
      warn "kagent-controller restart slow — agents will self-heal once it's ready."
    check "kagent-controller restarted → all agents reconciled to Ready"
  else
    check "kagent-controller already current and all agents Ready — no restart needed."
  fi

  # Wait for the controller HTTP API to be serving before the UI restarts against
  # it. rollout status only checks the pod readiness probe; the API needs extra
  # seconds to initialize its DB schema. Without this wait, SSR calls from
  # kagent-ui to /agents/new and /prompts/new hit the API before it's ready →
  # "This page couldn't load".
  info "Waiting for KAgent controller API to be ready..."
  # The controller image is distroless (no wget/curl/sh -c exec target), so we
  # can't exec into the pod to hit its health endpoint. Port-forward the
  # ClusterIP service instead and curl from the host, which has curl.
  _ctrl_ready=false
  kubectl -n kagent port-forward svc/kagent-controller 18083:8083 &>/dev/null &
  _ctrl_pf_pid=$!
  for i in $(seq 1 40); do
    if curl -sf -o /dev/null http://127.0.0.1:18083/health 2>/dev/null; then
      _ctrl_ready=true
      break
    fi
    sleep 5
  done
  kill "$_ctrl_pf_pid" &>/dev/null || true
  wait "$_ctrl_pf_pid" 2>/dev/null || true
  [[ "$_ctrl_ready" == "true" ]] && check "KAgent controller API healthy" || \
    warn "KAgent controller API health check timed out — UI pages may show errors on first load"

  # Restart kagent-ui so its Next.js SSR cache is rebuilt against the now-ready
  # controller. Without this, the cached SSR state from startup reflects the
  # pre-ready controller, causing /agents/new and /prompts/new to crash until
  # the pod is manually restarted.
  info "Restarting kagent-ui to pick up ready controller state..."
  kubectl rollout restart deployment/kagent-ui -n kagent 2>/dev/null || true
  kubectl rollout status  deployment/kagent-ui -n kagent --timeout=3m 2>/dev/null || \
    warn "kagent-ui restart slow — /agents/new and /prompts/new should load once it's ready."
  check "kagent-ui restarted → SSR cache rebuilt against ready controller"

fi

timer_end "5. KAgent resources"

# ── 5d. Join MLflow ───────────────────────────────────────────────────────────
# Launched back in section 3; by now it has had the whole KAgent install to roll
# out, so this is usually instant. Outside the KAgent if/else on purpose, so it
# still gets joined under --skip-kagent.
timer_start "5d. Join MLflow"
_bg_join "$_MLFLOW_PID" "$_MLFLOW_LOG" || \
  warn "MLflow deploy failed — check: kubectl get po -n ml-platform"
_MLFLOW_PID=""

# Patch Backstage's MLflow hostname with the real ALB, same as KAgent above.
# Two consumers, both previously broken on EKS: externalLinks.mlflow (the
# "Open MLflow UI" button on the MLflow page) and the MLFLOW_EXTERNAL_URL env
# var in aws/backstage/deployment.yaml, which idpDeployModelServer.ts uses to
# register models — nothing ever substituted that placeholder, so the call went
# to the literal host "MLFLOW_ALB_URL" and failed with a silent warning.
if [[ "$DEPLOY_MODE" == "aws" && "$SKIP_MLFLOW" != "true" ]]; then
  info "Waiting for MLflow LoadBalancer hostname..."
  MLFLOW_URL=""
  for i in $(seq 1 36); do
    MLFLOW_URL=$(alb_ingress_url mlflow ml-platform)
    [[ -n "$MLFLOW_URL" ]] && break
    sleep 10
  done
  if [[ -z "$MLFLOW_URL" ]]; then
    warn "MLflow ALB hostname not ready — leaving externalLinks.mlflow as a placeholder."
  elif ! kubectl get configmap backstage-config -n backstage &>/dev/null; then
    # Standalone `bootstrap-ai.sh --aws` before bootstrap.sh has deployed
    # Backstage. Warn rather than let `set -e` kill the run at this point.
    warn "ConfigMap backstage/backstage-config not found — skipping the MLflow URL patch."
  else
    kubectl get configmap backstage-config -n backstage -o json \
      | sed "s|MLFLOW_ALB_URL|${MLFLOW_URL}|g" \
      | kubectl apply -f -
    kubectl set env deployment/backstage -n backstage \
      "MLFLOW_EXTERNAL_URL=http://${MLFLOW_URL}" >/dev/null
    check "externalLinks.mlflow + MLFLOW_EXTERNAL_URL patched with ALB hostname"
  fi
fi
timer_end "5d. Join MLflow"

# ── 5d-bis. Join Langfuse ─────────────────────────────────────────────────────
timer_start "5d. Join Langfuse"

if [[ -n "$_LANGFUSE_PID" ]]; then
  _bg_join "$_LANGFUSE_PID" "$_LANGFUSE_LOG" || \
    warn "Langfuse deploy failed — check: kubectl get po -n ml-platform -l app.kubernetes.io/name=langfuse"
  _LANGFUSE_PID=""

  # Needs Langfuse actually serving, so it runs here rather than next to the
  # secret creation. Local only: on AWS the hostname is not known until the ALB
  # is patched below, and the seeding runs there instead.
  if [[ "$LANGFUSE" == "true" && "$DEPLOY_MODE" == "local" ]]; then
    _seed_langfuse_model_prices "http://langfuse.idp.local"
  fi
fi

# Same ALB-hostname patch as MLflow above: externalLinks.langfuse drives the
# "Open Langfuse" button on the AI Observability page, and NEXTAUTH_URL has to
# be the hostname the browser actually uses or sign-in redirects break.
if [[ "$DEPLOY_MODE" == "aws" && "$LANGFUSE" == "true" ]]; then
  info "Waiting for Langfuse LoadBalancer hostname..."
  LANGFUSE_URL=""
  for i in $(seq 1 36); do
    LANGFUSE_URL=$(alb_ingress_url langfuse ml-platform)
    [[ -n "$LANGFUSE_URL" ]] && break
    sleep 10
  done
  if [[ -z "$LANGFUSE_URL" ]]; then
    warn "Langfuse ALB hostname not ready — leaving externalLinks.langfuse as a placeholder."
  else
    # NEXTAUTH_URL is rendered from the values file, so patch the release rather
    # than the pod: a `kubectl set env` here would be reverted by the next
    # helm upgrade.
    helm upgrade langfuse langfuse/langfuse \
      --version "$LANGFUSE_CHART_VERSION" \
      --namespace ml-platform --reuse-values \
      --set "langfuse.nextauth.url=http://${LANGFUSE_URL}" >/dev/null
    if kubectl get configmap backstage-config -n backstage &>/dev/null; then
      kubectl get configmap backstage-config -n backstage -o json \
        | sed "s|LANGFUSE_ALB_URL|${LANGFUSE_URL}|g" \
        | kubectl apply -f -
      check "externalLinks.langfuse + NEXTAUTH_URL patched with ALB hostname"
      # The AWS counterpart of the local seeding above — only reachable now that
      # the ALB hostname is known.
      _seed_langfuse_model_prices "http://${LANGFUSE_URL}"
    else
      warn "ConfigMap backstage/backstage-config not found — skipping the Langfuse URL patch."
    fi
  fi
fi

timer_end "5d. Join Langfuse"

# ── 6. IDP / QA MCP Servers ───────────────────────────────────────────────────
# Local: build images into the local registry; ArgoCD (services-dev namespace)
#        manages the actual Kubernetes deployment via GitOps.
# AWS:   build, push to ECR, and Helm-deploy directly (ArgoCD handles day-2).

# Clean up stale MCP server resources from previous runs (ServiceAccount, Deployment, etc.)
# that don't have Helm ownership metadata. Helm cannot "adopt" resources created outside
# of Helm, so we must delete them first to allow helm upgrade --install to create them cleanly.
cleanup_stale_mcp_resources() {
  local svc="$1"
  local ns="${2:-services-dev}"

  # Check if any of {ServiceAccount, Deployment, Service} exists with annotations
  # that don't match the expected Helm release (svc in services-dev). Helm cannot
  # adopt resources without matching ownership metadata, so we delete them all.
  #
  # ArgoCD-managed resources are exempt: ArgoCD renders the chart and applies it
  # directly (it never runs `helm install`), so its resources never carry
  # meta.helm.sh/* annotations in the first place. Without this exemption every
  # ArgoCD-owned Deployment/Service/ServiceAccount here reads as "mismatched" and
  # gets deleted on every single bootstrap run, only to be recreated later by
  # ArgoCD's own reconciliation (or not, if it's slower than the caller's wait
  # loop) — this was the real source of the "deployments.apps ... NotFound"
  # flakiness, not a timing race.
  local needs_cleanup=false
  for kind in serviceaccount deployment service; do
    if kubectl get "$kind" "$svc" -n "$ns" &>/dev/null; then
      local tracking_id
      tracking_id=$(kubectl get "$kind" "$svc" -n "$ns" -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/tracking-id}' 2>/dev/null || true)
      [[ -n "$tracking_id" ]] && continue
      local rel_name rel_ns
      rel_name=$(kubectl get "$kind" "$svc" -n "$ns" -o jsonpath='{.metadata.annotations.meta\.helm\.sh/release-name}' 2>/dev/null || true)
      rel_ns=$(kubectl get "$kind" "$svc" -n "$ns" -o jsonpath='{.metadata.annotations.meta\.helm\.sh/release-namespace}' 2>/dev/null || true)
      if [[ "$rel_name" != "$svc" || "$rel_ns" != "$ns" ]]; then
        needs_cleanup=true
        break
      fi
    fi
  done

  if [[ "$needs_cleanup" == "true" ]]; then
    log "Cleaning up stale ${svc} resources (Helm ownership metadata missing or mismatched)..."
    kubectl delete serviceaccount "$svc" -n "$ns" --ignore-not-found=true 2>/dev/null || true
    kubectl delete deployment "$svc" -n "$ns" --ignore-not-found=true 2>/dev/null || true
    kubectl delete service "$svc" -n "$ns" --ignore-not-found=true 2>/dev/null || true
    sleep 2
  fi
}

if [[ "$SKIP_MCP" == "true" ]]; then
  info "Skipping IDP/QA MCP Servers (--skip-mcp)."
else
  # AWS: create mcp-backstage-token secret in services-dev so MCP servers can
  # authenticate against the Backstage catalog API. The token value comes from
  # Secrets Manager (idp-mvp/backstage → BACKSTAGE_CATALOG_TOKEN) and must match
  # the externalAccess token configured in backstage/app-config.aws.yaml.
  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    info "Creating mcp-backstage-token secret in services-dev..."
    MCP_BS_TOKEN=$(aws secretsmanager get-secret-value \
      --secret-id "${CLUSTER_NAME}/backstage" \
      --query SecretString --output text 2>/dev/null \
      | python3 -c "import json,sys; s=json.load(sys.stdin); print(s.get('BACKSTAGE_CATALOG_TOKEN','REPLACE_ME'))" \
      2>/dev/null || echo "REPLACE_ME")
    if [[ "$MCP_BS_TOKEN" == "REPLACE_ME" ]]; then
      warn "BACKSTAGE_CATALOG_TOKEN not set in Secrets Manager — MCP servers won't authenticate to Backstage."
      warn "Update the secret: aws secretsmanager update-secret --secret-id ${CLUSTER_NAME}/backstage ..."
    fi
    for _mcp_ns in "${MCP_SECRET_NAMESPACES[@]}"; do
      kubectl get namespace "$_mcp_ns" &>/dev/null || continue
      kubectl create secret generic mcp-backstage-token \
        --from-literal=token="${MCP_BS_TOKEN}" \
        --namespace "$_mcp_ns" --dry-run=client -o yaml | kubectl apply -f -
    done
    check "mcp-backstage-token secret created in every services-* namespace"
  fi

  if [[ "$DEPLOY_MODE" == "aws" ]]; then
    CONTRACT_MCP_ROLE_ARN=$(tf_output contract_mcp_server_role_arn)
    [[ -n "$CONTRACT_MCP_ROLE_ARN" ]] || warn "Could not read contract_mcp_server_role_arn from Terraform outputs — contract-mcp-server will lack DynamoDB access."
  fi

  # MCP_SERVICES and the image builds themselves are set up much earlier (see
  # "0. MCP server images" above) so the builds overlap with the KAgent install.
  # Wait for them here — the deploy pass below needs the images in the registry.
  timer_start "6a. Join MCP image builds"
  _bg_join "$_MCP_BUILD_PID" "$_MCP_BUILD_LOG" || \
    warn "One or more MCP image builds failed — see the build output above. Affected services will fail to deploy."
  _MCP_BUILD_PID=""
  timer_end "6a. Join MCP image builds"
  timer_start "6b. Deploy MCP servers"

  if $ADP; then
    # Phase 4 HiTL approval gate prerequisites (docs/agentic-platform.md)
    if [[ -d "${REPO_ROOT}/services/approval-service" ]]; then
      info "Applying approval-service policy ConfigMap..."
      kubectl create namespace services-dev --dry-run=client -o yaml | kubectl apply -f - >/dev/null 2>&1 || true
      kubectl apply -f "${REPO_ROOT}/kubernetes/kagent/policies/configmap.yaml"
      check "ConfigMap approval-service-policy ready"

      # Decider token (docs/agent-approvals.md): approval-service requires it on
      # /decide and /consent/grant|revoke, and only Backstage gets a copy, so
      # nothing else that can reach the service can approve under a made-up name.
      # Reused when it already exists; generated on the first --adp run.
      _dt="$(kubectl get secret approval-service-auth -n services-dev -o jsonpath='{.data.DECIDER_TOKEN}' 2>/dev/null | base64 -d 2>/dev/null || true)"
      _dt_new=false
      if [[ -z "$_dt" ]]; then
        _dt="$(openssl rand -hex 32 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(32))')"
        _dt_new=true
      fi
      # Service token: approval-service requires it on every other approval,
      # policy and consent endpoint. The MCP servers in services-dev read it from
      # this Secret (APPROVAL_SERVICE_TOKEN in their helm-values-*.yaml).
      _st="$(kubectl get secret approval-service-auth -n services-dev -o jsonpath='{.data.SERVICE_TOKEN}' 2>/dev/null | base64 -d 2>/dev/null || true)"
      _st_new=false
      if [[ -z "$_st" ]]; then
        _st="$(openssl rand -hex 32 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(32))')"
        _st_new=true
      fi
      kubectl create secret generic approval-service-auth -n services-dev \
        --from-literal=DECIDER_TOKEN="$_dt" --from-literal=SERVICE_TOKEN="$_st" \
        --dry-run=client -o yaml | kubectl apply -f - >/dev/null
      check "Secret approval-service-auth ready"
      # Env from a Secret is read at pod start, so a running pod needs a restart.
      if { $_dt_new || $_st_new; } && kubectl get deployment approval-service -n services-dev >/dev/null 2>&1; then
        kubectl rollout restart deployment/approval-service -n services-dev >/dev/null
      fi
      if $_st_new; then
        for _ast_dep in idp-mcp-server argocd-mcp-server github-mcp-server qa-mcp-server; do
          # Restarted after the deploy loop, together with any other reason.
          _mark_restart services-dev "$_ast_dep" \
            || die "Could not mark ${_ast_dep} for a restart. See the error above, then re-run."
        done
      fi

      if [[ "$DEPLOY_MODE" == "aws" ]]; then
        _dt_bs="$(kubectl get secret backstage-approval-service -n backstage -o jsonpath='{.data.APPROVAL_SERVICE_DECIDER_TOKEN}' 2>/dev/null | base64 -d 2>/dev/null || true)"
        if [[ "$_dt_bs" != "$_dt" ]]; then
          kubectl create secret generic backstage-approval-service -n backstage \
            --from-literal=APPROVAL_SERVICE_DECIDER_TOKEN="$_dt" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
          check "Secret backstage-approval-service ready"
          if kubectl get deployment backstage -n backstage >/dev/null 2>&1; then
            kubectl rollout restart deployment/backstage -n backstage >/dev/null
            info "  Restarted Backstage to pick up the approval decider token"
          fi
        fi
      else
        _dt_env="${REPO_ROOT}/local/backstage/.env"
        touch "$_dt_env"
        if ! grep -qx "APPROVAL_SERVICE_DECIDER_TOKEN=${_dt}" "$_dt_env"; then
          if grep -q "^APPROVAL_SERVICE_DECIDER_TOKEN=" "$_dt_env"; then
            sed -i.bak "s|^APPROVAL_SERVICE_DECIDER_TOKEN=.*|APPROVAL_SERVICE_DECIDER_TOKEN=${_dt}|" "$_dt_env" && rm -f "${_dt_env}.bak"
          else
            echo "APPROVAL_SERVICE_DECIDER_TOKEN=${_dt}" >> "$_dt_env"
          fi
          check "APPROVAL_SERVICE_DECIDER_TOKEN written to local/backstage/.env"
          # Compose reads .env only when it creates the container (same as
          # LITELLM_MASTER_KEY above), so a running Backstage needs a recreate.
          if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "backstage-backstage-1"; then
            _dt_compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
            [[ "${_provider:-kind}" == "rancher-desktop" ]] && \
              _dt_compose="${_dt_compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
            if $_dt_compose up -d --no-build backstage >/dev/null 2>&1; then
              check "Backstage restarted with APPROVAL_SERVICE_DECIDER_TOKEN"
            else
              warn "  Could not recreate Backstage automatically. Run:"
              warn "    ${_dt_compose} up -d --no-build backstage"
            fi
          fi
        fi
      fi

      if [[ "$DEPLOY_MODE" == "aws" ]]; then
        # approval-service reuses Backstage's own RDS Postgres — copy the
        # connection secret across namespaces since K8s secrets are namespace-scoped.
        if kubectl get secret backstage-secrets -n backstage &>/dev/null; then
          info "Copying backstage-secrets (namespace: backstage) → approval-service-db (namespace: services-dev)..."
          kubectl create secret generic approval-service-db \
            --namespace services-dev \
            --from-literal=POSTGRES_HOST="$(kubectl get secret backstage-secrets -n backstage -o jsonpath='{.data.POSTGRES_HOST}' | base64 -d)" \
            --from-literal=POSTGRES_PORT="$(kubectl get secret backstage-secrets -n backstage -o jsonpath='{.data.POSTGRES_PORT}' | base64 -d)" \
            --from-literal=POSTGRES_USER="$(kubectl get secret backstage-secrets -n backstage -o jsonpath='{.data.POSTGRES_USER}' | base64 -d)" \
            --from-literal=POSTGRES_PASSWORD="$(kubectl get secret backstage-secrets -n backstage -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d)" \
            --from-literal=POSTGRES_DB="$(kubectl get secret backstage-secrets -n backstage -o jsonpath='{.data.POSTGRES_DB}' | base64 -d)" \
            --dry-run=client -o yaml | kubectl apply -f -
          check "Secret approval-service-db ready"
        else
          warn "backstage-secrets not found in namespace 'backstage' — approval-service will fail to start until it's created. Run bootstrap.sh first."
        fi
      fi
    fi
  fi

  # Collected so the end of this step can say something true about the whole
  # set. Warning per service and then printing "Bootstrap Complete" let a run
  # where EVERY deploy failed look successful — see the summary below.
  _mcp_failed=()

  for SVC in "${MCP_SERVICES[@]}"; do
    # Clean up stale resources from previous failed runs before deploying
    cleanup_stale_mcp_resources "$SVC" "services-dev"

    # `set +e` around the subshell is load-bearing: see the NOTE after it.
    set +e
    (
      set -e
      # No build here: the images were built by the background pass launched in
      # section 0 and joined in 6a above. This loop is deploy-only.
      if [[ "$DEPLOY_MODE" == "aws" ]]; then
        # ArgoCD first, exactly as the local branch below already does.
        #
        # This branch used to run `helm upgrade --install` unconditionally, which
        # is why the ten AI/MCP services had to be excluded from the AWS
        # ApplicationSets: two systems cannot own the same release. That exclusion
        # is the platform failing to take the GitOps path it sells, and the
        # ownership-conflict defence further down exists only because of it.
        #
        # When an ArgoCD Application exists we sync it and let ArgoCD own the
        # release. Only when there is none do we fall back to Helm — which is
        # still the case on a first install, before app-of-apps has been applied.
        if argocd app get "${SVC}-dev" --grpc-web >/dev/null 2>&1; then
          info "${SVC}-dev is ArgoCD-managed — syncing rather than installing with Helm."
          argocd app sync "${SVC}-dev" --grpc-web 2>/dev/null || true
          # sync can no-op or fail quietly; the app's own Automated+selfHeal
          # policy converges it regardless. Poll for the Deployment so the
          # rollout check below does not race a NotFound.
          for _i in $(seq 1 18); do
            kubectl get deployment "${SVC}" -n services-dev &>/dev/null && break
            sleep 5
          done
          kubectl rollout status deployment/"${SVC}" -n services-dev --timeout 90s
          check "${SVC} synced via ArgoCD"
          exit 0
        elif kubectl get deployment "${SVC}" -n services-dev \
               -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/tracking-id}' 2>/dev/null | grep -q .; then
          # Same defence the local branch carries: `argocd app get` can
          # false-negative on a CLI auth hiccup. Never fight ArgoCD for
          # ownership of resources it already tracks.
          warn "${SVC}-dev: 'argocd app get' failed but ${SVC}'s Deployment already carries an ArgoCD tracking-id — skipping the Helm install to avoid an ownership conflict."
          kubectl rollout status deployment/"${SVC}" -n services-dev --timeout 90s
          exit 0
        fi

        # Skip the `helm upgrade --install --wait 3m` when neither the image nor
        # the chart values changed and Helm still reports the release deployed.
        # The rollout status check still runs on the skip path — it's ~instant
        # for a healthy Deployment but still catches one that has fallen over.
        _svc_fp_file="${CACHE_DIR}/mcp-${SVC}.fingerprint"
        _svc_fp="$(dir_content_hash "${REPO_ROOT}/services/${SVC}"):$(_sha256 "${REPO_ROOT}/services/${SVC}/helm-values-aws.yaml")"
        if [[ "$FORCE_BUILD" != "true" ]] && \
           helm_release_unchanged "${SVC}" services-dev "$_svc_fp_file" "$_svc_fp"; then
          info "${SVC}: image and chart values unchanged — skipping Helm upgrade."
          kubectl rollout status deployment/"${SVC}" -n services-dev --timeout 90s
        else
          # ECR_REGISTRY_PLACEHOLDER is gone from these files — the registry is
          # now resolved by setup.sh, so the file on disk is renderable and
          # ArgoCD can deploy these services rather than needing them excluded.
          # The IRSA substitution stays: that ARN is a Terraform output and is
          # not known at personalisation time.
          sed "s|CONTRACT_MCP_IRSA_ROLE_ARN_PLACEHOLDER|${CONTRACT_MCP_ROLE_ARN:-}|g" \
            "${REPO_ROOT}/services/${SVC}/helm-values-aws.yaml" \
            | helm upgrade --install "${SVC}" "${REPO_ROOT}/helm/service-template" \
                --namespace services-dev --create-namespace --values /dev/stdin --wait --timeout "${HELM_WAIT_SHORT}"
          helm_record_fingerprint "$_svc_fp_file" "$_svc_fp"
        fi
        check "${SVC} deployed → ALB"
      else
        # Try ArgoCD sync first; fall back to direct Helm install when the
        # ArgoCD application hasn't been registered yet (first-time install
        # before app-of-apps-local.yaml is applied). --plaintext is required:
        # the local ingress-nginx cert is self-signed and the CLI won't trust
        # it over --grpc-web alone, which previously made every call here
        # fail closed (see ARGOCD_SERVER/ARGOCD_AUTH_TOKEN setup above).
        _argocd_get_err=""
        if _argocd_get_err=$(argocd app get "${SVC}-local" --grpc-web --plaintext 2>&1 >/dev/null); then
          argocd app sync "${SVC}-local" --grpc-web --plaintext 2>/dev/null || true
          # `argocd app sync` can no-op or fail silently (see comment above on
          # false negatives); the app's own Automated+selfHeal policy will
          # still converge it independently. Either way the Deployment object
          # may not exist the instant sync returns — poll for it so the
          # `kubectl rollout status` below doesn't hit a race-y NotFound.
          for _i in $(seq 1 18); do
            kubectl get deployment "${SVC}" -n services-dev &>/dev/null && break
            sleep 5
          done
        elif kubectl get deployment "${SVC}" -n services-dev \
               -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/tracking-id}' 2>/dev/null | grep -q .; then
          # Defense in depth: `argocd app get` can false-negative (CLI auth
          # hiccup, transient connectivity) even when the app genuinely
          # exists. Don't blindly fight ArgoCD for ownership of resources it
          # already tracks — that's what produced the original symptom here
          # (a failed `helm install` unable to adopt an ArgoCD-owned
          # PodDisruptionBudget missing meta.helm.sh/* annotations).
          warn "${SVC}-local: 'argocd app get' failed (${_argocd_get_err:-no output}) but ${SVC}'s Deployment already carries an ArgoCD tracking-id — skipping direct Helm install to avoid an ownership conflict. Investigate: argocd app get ${SVC}-local --grpc-web --plaintext"
        else
          info "${SVC}-local ArgoCD app not found — deploying directly with Helm..."
          helm upgrade --install "${SVC}" "${REPO_ROOT}/helm/service-template" \
            --namespace services-dev --create-namespace \
            --values "${REPO_ROOT}/services/${SVC}/helm-values-local.yaml" \
            --wait --timeout "${HELM_WAIT_SHORT}"
        fi
        kubectl rollout status deployment/"${SVC}" -n services-dev --timeout 90s
        check "${SVC} deployed to services-dev"
      fi
    )
    _svc_rc=$?
    set -e
    # NOTE: deliberately not `(...) || warn ...` — wrapping a `set -e` subshell
    # directly in a `||`/`if` test disables `-e` for the *entire* subshell (a
    # well-known bash pitfall: bash sees the subshell's exit status is already
    # being checked by the caller, so it stops self-terminating on internal
    # command failures). That silently swallowed real docker/helm/kubectl
    # failures here before, letting `check "... deployed"` print a false
    # success.
    #
    # Capturing $? as its own statement keeps `-e` active inside the subshell,
    # but on its own it is not enough: this script runs under a top-level
    # `set -euo pipefail`, so a failing *standalone* subshell aborts the whole
    # script before `_svc_rc=$?` is ever reached. That is not theoretical — a
    # Kyverno webhook outage failed agent-event-router (4th of 7 services) and
    # killed the run, silently skipping github/argocd/cost-mcp-server and every
    # step after, with no warning printed. Hence the `set +e` above: it keeps
    # errexit off for the duration of the subshell only, so the failure lands
    # here as a warning and the loop carries on to the remaining services.
    if [[ $_svc_rc -ne 0 ]]; then
      warn "${SVC} build/deploy failed (exit ${_svc_rc}) — check: kubectl get po -n services-dev"
      _mcp_failed+=("$SVC")
    fi
  done

  # One warning per service scrolls past; the banner at the end then claims
  # success regardless. On 2026-09-04 a --skip-obs cluster failed all seven
  # deploys (no ServiceMonitor CRD, so every `helm upgrade --install` was
  # rejected) and the run still printed "AI/ML Platform Bootstrap Complete" with
  # an empty services-dev. Say it plainly instead, and say it last.
  if (( ${#_mcp_failed[@]} > 0 )); then
    if (( ${#_mcp_failed[@]} == ${#MCP_SERVICES[@]} )); then
      # Detail through warn, then a single err — err() exits 1 (lib.sh:28), so
      # anything after the first one would never print.
      warn "The gateway will have no targets and every agent will have no tools."
      warn "Check the FIRST failure above, not the last: a missing CRD or a"
      warn "rejecting admission webhook fails every service identically. A"
      warn "cluster built with --skip-obs has no ServiceMonitor CRD, which is"
      warn "exactly this shape — install it, or re-run without --skip-obs."
      err "ALL ${#MCP_SERVICES[@]} MCP servers failed to deploy — systemic, not per-service. Refusing to report success."
    else
      warn "${#_mcp_failed[@]} of ${#MCP_SERVICES[@]} MCP servers failed: ${_mcp_failed[*]}"
      warn "  The gateway skips unreachable targets (failOpen), so it will serve"
      warn "  fewer tools than expected rather than erroring."
    fi
  fi

  _restart_mcp_servers || die "Could not restart the MCP servers that need it. See the error above, then re-run."

  # Must run after the deploy loop above, not inside step 3b where the key
  # pair is minted: a Deployment that predates the Secret (or predates a key
  # rotation) needs an explicit restart, and step 6's own fast path skips
  # `helm upgrade` (and therefore never touches the pod) whenever the image
  # and chart values are unchanged — which is exactly the case where the
  # Langfuse keys are the only thing that changed.
  _restart_workloads_for_langfuse_keys

  _check_mcp_auth

  # ── 6b. Self-heal stuck RemoteMCPServers ────────────────────────────────────
  # Runs here, after the MCP servers are actually deployed. It used to run in
  # section 5, before section 6 had created the Deployments these
  # RemoteMCPServers point at — so it inspected servers that could not have
  # been healthy yet, and its retry path burned a 65s sleep on that premise.
  if [[ "$SKIP_KAGENT" != "true" ]]; then
    # Known kagent bug: the reconciler's tool-refresh transaction (DELETE + INSERT)
    # can fail with `duplicate key value violates unique constraint "tool_pkey"`
    # when the postgres `tool` table already has rows from a prior install (the
    # PVC survives helm uninstall). The RemoteMCPServer stays ACCEPTED=False and
    # its agents render with "No tools/agents available" in the UI even though
    # the Agent CRs report READY=True. Clearing the stale rows unblocks the next
    # reconcile tick (~60s).
    info "Self-healing RemoteMCPServers (clearing stale tool rows if reconciler is stuck)..."
    PG_POD=$(kubectl get pod -n kagent --no-headers 2>/dev/null | awk '/postgresql/{print $1;exit}')
    for attempt in 1 2 3; do
      stuck_servers=()
      while IFS= read -r srv; do
        [[ -z "$srv" ]] && continue
        msg=$(kubectl get remotemcpserver "$srv" -n kagent \
          -o jsonpath='{.status.conditions[?(@.type=="Accepted")].message}' 2>/dev/null || echo "")
        status=$(kubectl get remotemcpserver "$srv" -n kagent \
          -o jsonpath='{.status.conditions[?(@.type=="Accepted")].status}' 2>/dev/null || echo "")
        if [[ "$status" == "False" && "$msg" == *"duplicate key value violates unique constraint"* ]]; then
          stuck_servers+=("$srv")
        fi
      done < <(kubectl get remotemcpserver -n kagent -o name 2>/dev/null | sed 's|.*/||')

      if (( ${#stuck_servers[@]} == 0 )); then
        check "RemoteMCPServers reconciling cleanly"
        break
      fi

      if [[ -z "$PG_POD" ]]; then
        warn "kagent-postgresql pod not found — cannot self-heal stuck servers: ${stuck_servers[*]}"
        break
      fi

      for srv in "${stuck_servers[@]}"; do
        log "  Clearing stale tool rows for kagent/${srv} (attempt ${attempt}/3)..."
        kubectl exec -n kagent "$PG_POD" -- \
          psql -U kagent -d kagent -c \
          "DELETE FROM tool WHERE server_name = 'kagent/${srv}';" >/dev/null 2>&1 || \
          warn "  Failed to clear rows for ${srv}"
      done

      # Wait for the reconciler's next tick to repopulate.
      sleep 65
    done
  fi

  # The HiTL approval gate (docs/agent-approvals.md) used to be wired in here
  # with `kubectl set env` on idp-/argocd-/github-mcp-server, so that a plain
  # `bootstrap-ai.sh` (no --adp) left those tools ungated. That model broke when
  # the MCP services were adopted into ArgoCD: `set env` is an out-of-band
  # mutation, and selfHeal reconciled the Deployments back to their git-declared
  # spec, stripping APPROVAL_SERVICE_URL. Because requireApproval() returns
  # early when the variable is unset, every mutating agent tool then ran ungated
  # while all 16 Applications reported Synced/Healthy. Observed 2026-08-16.
  #
  # APPROVAL_SERVICE_URL is now declared in each service's helm-values-*.yaml,
  # so the gate is on by default and survives reconciliation. approval-service
  # is itself a GitOps Application now, so it is always present — the old
  # opt-in no longer described reality.
fi

timer_end "6b. Deploy MCP servers"

# ── 6c. Network policies for kagent and ml-platform ──────────────────────────
# Default-deny ingress with explicit allows (who may call agents, the gateway
# and LiteLLM). Applied last, once every component the allow rules describe is
# up. Both targets get them; EKS accepts them but does not enforce them until
# the VPC CNI network-policy agent is enabled (docs/security.md).
for _np_ns in kagent ml-platform; do
  if kubectl get namespace "$_np_ns" >/dev/null 2>&1; then
    kubectl apply -f "${REPO_ROOT}/kubernetes/network-policies/${_np_ns}.yaml" >/dev/null
    check "NetworkPolicies applied in ${_np_ns}"
  fi
done

# ── 7. KAgent UI port-forward (background) ───────────────────────────────────
# Provides direct access at http://localhost:8082 alongside the ingress hostname.
# Kills any stale port-forward first, then starts a fresh background one.

if [[ "$SKIP_KAGENT" == "false" && "$DEPLOY_MODE" == "local" ]]; then
  pkill -f "port-forward.*kagent-ui" 2>/dev/null || true
  sleep 1
  kubectl port-forward -n kagent svc/kagent-ui 8082:8080 \
    --address 127.0.0.1 >/dev/null 2>&1 &
  echo $! > /tmp/kagent-ui-pf.pid
  check "KAgent UI port-forward → http://localhost:8082 (PID $(cat /tmp/kagent-ui-pf.pid))"
fi

# ── Done ──────────────────────────────────────────────────────────────────────

_alb_ai() {
  local u; u=$(alb_ingress_url "$1" "$2"); echo "${u:-pending...}"
}

# The AI layer now exists, so reveal its Backstage surfaces (AI Assistant, AI
# Search, KAgent, and — with --adp — Agent Approvals).
#
# Two mechanisms for the same flip, because the two targets load config
# differently: locally Backstage reads a generated third --config layer, while
# on AWS it runs in-cluster off the ConfigMaps rendered from
# backstage/app-config*.yaml. On AWS we patch the live `backstage-config`
# ConfigMap in place — regenerating it from the source file would put the flags
# back to disabled, since the committed default is off.
if [[ "$DEPLOY_MODE" == "local" ]]; then
  # Second argument gates the Langfuse page/nav-item independently. Passing
  # `true` here unconditionally published a Langfuse sidebar entry even on a
  # local run without --langfuse, i.e. on the documented default, pointing at a
  # service that was never installed. Read the cluster rather than the flag so
  # this is also right after a --langfuse-keys-only run or a partial install.
  write_backstage_ai_overlay true \
      "$(langfuse_installed && echo true || echo false)" \
      "$(kagent_installed   && echo true || echo false)" \
      "$(mlflow_installed   && echo true || echo false)" \
      "$(litellm_installed  && echo true || echo false)"

  # Restart Backstage so it reads the overlay just written.
  #
  # The overlay is what flips every AI page and nav item from disabled: true to
  # false, and Backstage reads its config once at startup. bootstrap-local.sh
  # always starts Backstage before this script runs, so without this the AI
  # surfaces stay hidden and the summary below prints URLs — /ai-assistant,
  # /kagent, /mlflow — that render nothing. The stack is fine; only the UI has
  # not been told about it, which reads as a failed install.
  #
  # The AWS branch below has always done the equivalent (`kubectl rollout
  # restart deployment/backstage`); the local branch simply never did.
  #
  # A restart rather than `up -d`: the overlay is bind-mounted, so nothing needs
  # recreating — and the Langfuse block above already recreates the container
  # when .env changed, which is the only case that requires it.
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "backstage-backstage-1"; then
    _ai_compose="docker compose -f ${REPO_ROOT}/local/backstage/docker-compose.yml"
    [[ "${_provider:-kind}" == "rancher-desktop" ]] && \
      _ai_compose="${_ai_compose} -f ${REPO_ROOT}/local/backstage/docker-compose.rancher.yml"
    info "Restarting Backstage so it picks up the AI overlay..."
    if $_ai_compose restart backstage >/dev/null 2>&1; then
      check "Backstage restarted — AI pages and nav items are now enabled"
    else
      warn "Could not restart Backstage automatically. The AI pages stay hidden until you run:"
      warn "  ${_ai_compose} restart backstage"
    fi
  else
    info "Backstage is not running. Start it with ./scripts/bootstrap-local.sh --start-backstage"
    info "  — it will read the AI overlay on boot and show the AI pages."
  fi
else
  info "Revealing Backstage AI surfaces (app.extensions + aiStack.enabled)..."
  if kubectl get configmap backstage-config -n backstage &>/dev/null; then
    # Flip every `disabled: true` that belongs to a custom-pages AI extension,
    # plus aiStack.enabled. The AI entries are the only ones in that list
    # carrying a custom-pages/ prefix, so page:kubernetes stays disabled.
    #
    # entity-content is in the alternation because the per-entity Langfuse tab
    # is disabled by default like the AI pages, and matching only page/nav-item
    # left it hidden on a cluster that does have the AI layer installed.
    kubectl get configmap backstage-config -n backstage -o json \
      | python3 -c '
import json, re, sys
cm = json.load(sys.stdin)
key = "app-config.aws.yaml"
body = cm["data"][key]
body = re.sub(
    r"(- (?:page|nav-item|entity-content):custom-pages/[\w-]+:\n\s+disabled: )true",
    r"\1false",
    body,
)
body = re.sub(r"(aiStack:\n\s+enabled: )false", r"\1true", body)
cm["data"][key] = body
json.dump(cm, sys.stdout)
' | kubectl apply -f - >/dev/null \
      && kubectl rollout restart deployment/backstage -n backstage >/dev/null 2>&1 \
      && check "Backstage AI surfaces enabled (rolling restart triggered)" \
      || warn "Could not enable the Backstage AI surfaces — patch backstage-config manually."
  else
    warn "ConfigMap backstage/backstage-config not found — run scripts/bootstrap.sh first;
  the AI pages will stay hidden until it exists."
  fi
fi

echo ""
echo "╔═══════════════════════════════════════════════════════════════════════════╗"
box_row "              AI/ML Platform Bootstrap Complete"
echo "╠═══════════════════════════════════════════════════════════════════════════╣"
# Rows are emitted through box_row (lib.sh) so the right border actually closes —
# these lines used to be bare echoes 46-62 characters wide with no trailing
# border at all, against a 77-wide box.
#
# The MCP servers are discovered from the cluster rather than hardcoded. The old
# list named seven and omitted incident-mcp-server and security-mcp-server, which
# is the same staleness the bootstrap-local.sh banner had: a hardcoded list stops
# matching reality the moment a service is added.
if [[ "$DEPLOY_MODE" == "aws" ]]; then
  [[ "$SKIP_KAGENT"  == "false" ]] && box_row "KAgent UI             http://$(_alb_ai kagent-ui kagent)"
  [[ "$SKIP_KAGENT"  == "false" ]] && box_row "IDP Assistant (A2A)   http://$(_alb_ai idp-assistant kagent)"
  [[ "$SKIP_MLFLOW"  == "false" ]] && box_row "MLflow                http://$(_alb_ai mlflow ml-platform)"
  if [[ "$LANGFUSE" == "true" ]]; then
    box_row "Langfuse              http://$(_alb_ai langfuse ml-platform)"
    _lf_login=$(langfuse_admin_login)
    [[ -n "$_lf_login" ]] && box_row "  └ login             ${_lf_login}"
  fi
  if [[ "$SKIP_MCP" == "false" ]]; then
    while read -r _d; do
      [[ -z "$_d" ]] && continue
      _d="${_d#deployment.apps/}"
      box_row "$(printf '%-21s %s' "$_d" "http://$(_alb_ai "$_d" services-dev)")"
    done < <(kubectl -n services-dev get deploy -o name 2>/dev/null | grep -E 'mcp-server$|agent-event-router$' | sort)
  fi
else
  [[ "$SKIP_KAGENT"  == "false" ]] && box_row "KAgent UI             http://kagent.idp.local"
  [[ "$GATEWAY"      == "true"  ]] && box_row "AI Gateway UI         http://ai-gateway.idp.local"
  [[ "$GATEWAY"      == "true"  ]] && box_row "  └ login             admin / password in Secret ai-gateway-console"
  [[ "$SKIP_KAGENT"  == "false" ]] && box_row "AI Assistant          http://backstage.idp.local/ai-assistant"
  [[ "$SKIP_MLFLOW"  == "false" ]] && box_row "MLflow                http://mlflow.idp.local"
  if [[ "$LANGFUSE" == "true" ]]; then
    box_row "Langfuse              http://langfuse.idp.local"
    _lf_login=$(langfuse_admin_login)
    [[ -n "$_lf_login" ]] && box_row "  └ login             ${_lf_login}"
  fi
  if [[ "$SKIP_MCP" == "false" ]]; then
    while read -r _d; do
      [[ -z "$_d" ]] && continue
      _d="${_d#deployment.apps/}"
      box_row "$(printf '%-21s %s' "$_d" "http://${_d}.idp.local/healthz")"
    done < <(kubectl -n services-dev get deploy -o name 2>/dev/null | grep -E 'mcp-server$|agent-event-router$' | sort)
  fi
fi
echo "╠═══════════════════════════════════════════════════════════════════════════╣"
box_row "Model            Claude Haiku (claude-haiku-4-5-20251001)"
if [[ "$DEPLOY_MODE" == "local" ]]; then
box_row "All platform URLs: ./scripts/bootstrap-local.sh --print-urls"
box_row "Show AI pages in Backstage (config is read only at startup):"
box_row "  ./scripts/bootstrap-local.sh --start-backstage"
fi
echo "╚═══════════════════════════════════════════════════════════════════════════╝"
echo ""
if [[ "$SKIP_MCP" == "false" && "$DEPLOY_MODE" == "local" ]]; then
  echo "  Register CI runners for MCP servers (optional):"
  echo "    ./scripts/setup-runner.sh --repo idp-mcp-server"
  echo "    ./scripts/setup-runner.sh --repo qa-mcp-server"
  echo "    ./scripts/setup-runner.sh --repo contract-mcp-server"
  echo ""
fi

# ── MCP auth result ───────────────────────────────────────────────────────────
# Repeated here because the first time scrolled past.
_warn_mcp_auth
