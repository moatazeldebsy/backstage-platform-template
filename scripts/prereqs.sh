#!/usr/bin/env bash
# scripts/prereqs.sh: check, size and install what this platform needs on the host.
#
#   ./scripts/prereqs.sh                          # check tools for a local (Kind) install
#   ./scripts/prereqs.sh --target aws             # check tools + AWS credentials + VPC quota
#   ./scripts/prereqs.sh --recommend              # size the install to this machine
#   ./scripts/prereqs.sh --recommend --target aws --intent prod --teams 40
#   ./scripts/prereqs.sh --install                # install what is missing (asks per tool)
#   ./scripts/prereqs.sh --install --yes --dry-run
#   ./scripts/prereqs.sh --check --json           # machine-readable, for CI and the installer skill
#
# The tool list lives in scripts/prereqs.conf. setup.sh runs --check, --install
# and --recommend for you; run this directly for day-2 or on a new machine.
#
# Mutates nothing except in --install mode (packages via brew/apt/dnf, pinned
# downloads into ~/.local) and --recommend (writes .idp-install-plan.env).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib.sh
source "${ROOT_DIR}/scripts/lib.sh"

MANIFEST="${ROOT_DIR}/scripts/prereqs.conf"
PLAN_FILE="${IDP_PLAN_FILE:-${ROOT_DIR}/.idp-install-plan.env}"
BIN_DIR="${IDP_BIN_DIR:-${HOME}/.local/bin}"
OPT_DIR="${IDP_OPT_DIR:-${HOME}/.local/opt}"

MODE="check"
TARGETS=()
YES=false
DRY_RUN=false
JSON=false
INTENT=""
TEAMS=""

usage() {
  cat <<'USAGE'
Usage: scripts/prereqs.sh [mode] [options]

Modes (pick one; default --check):
  --check             Report every tool the chosen targets need, then the host
                      checks (Docker, disk, ports for local; credentials and VPC
                      quota for aws). Exit 1 if anything required fails.
  --recommend         Size the install to this machine (local) or intent (aws),
                      print the commands and write .idp-install-plan.env.
  --install           Install missing or outdated tools, asking per tool, then
                      re-run --check.

Options:
  --target <t>        local | aws | ai, repeatable or comma-separated (default: local)
  --yes, -y           Answer yes to every required tool (optional ones are skipped)
  --dry-run           Print the install commands without running them
  --json              Machine-readable output on stdout (logs go to stderr)
  --intent <i>        aws --recommend: eval | prod (asked when interactive, else eval)
  --teams <n>         aws --recommend: number of teams (only matters for prod)
  -h, --help          This help

Environment:
  IDP_BIN_DIR         Where Linux downloads are linked (default ~/.local/bin)
  IDP_OPT_DIR         Where Linux archives are unpacked (default ~/.local/opt)
  IDP_PLAN_FILE       Where --recommend writes the plan (default .idp-install-plan.env)
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)     MODE="check";     shift ;;
    --recommend) MODE="recommend"; shift ;;
    --install)   MODE="install";   shift ;;
    --target)
      [[ -n "${2:-}" ]] || err "--target needs a value (local, aws or ai)"
      IFS=',' read -r -a _t <<< "$2"
      TARGETS+=("${_t[@]}")
      shift 2 ;;
    --yes|-y)    YES=true;     shift ;;
    --dry-run)   DRY_RUN=true; shift ;;
    --json)      JSON=true;    shift ;;
    --intent)    INTENT="${2:-}"; shift 2 ;;
    --teams)     TEAMS="${2:-}";  shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *) err "Unknown flag: $1 (see --help)" ;;
  esac
done
[[ ${#TARGETS[@]} -gt 0 ]] || TARGETS=(local)
for _t in "${TARGETS[@]}"; do
  case "$_t" in local|aws|ai) ;; *) err "Unknown target '$_t' (local, aws or ai)" ;; esac
done
case "$INTENT" in ""|eval|prod) ;; *) err "--intent must be eval or prod" ;; esac
[[ -z "$TEAMS" || "$TEAMS" =~ ^[0-9]+$ ]] || err "--teams must be a number"

# In JSON mode the human-readable output goes to stderr and fd 3 carries the JSON,
# so `prereqs.sh --json | jq` works while the log stays visible.
if $JSON; then exec 3>&1 1>&2; else exec 3>/dev/null; fi

_has_target() {
  local want="$1" t
  for t in "${TARGETS[@]}"; do [[ "$t" == "$want" ]] && return 0; done
  return 1
}

_json_str() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\t'/\\t}"; s="${s//$'\n'/\\n}"
  printf '"%s"' "$s"
}

# ── Platform ─────────────────────────────────────────────────────────────────
OS="$(uname -s)"
case "$(uname -m)" in
  x86_64|amd64)  ARCH="amd64"; XARCH="x64" ;;
  arm64|aarch64) ARCH="arm64"; XARCH="arm64" ;;
  *)             ARCH="$(uname -m)"; XARCH="$ARCH" ;;
esac
PKG="none"
if [[ "$OS" == "Darwin" ]]; then
  command -v brew >/dev/null 2>&1 && PKG="brew"
elif command -v apt-get >/dev/null 2>&1; then
  PKG="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG="dnf"
fi

# KUBERNETES_PROVIDER from the environment, else local/.env. Only that one key is read.
_provider() {
  local p="${KUBERNETES_PROVIDER:-}"
  if [[ -z "$p" && -f "${ROOT_DIR}/local/.env" ]]; then
    p="$(grep -E '^KUBERNETES_PROVIDER=' "${ROOT_DIR}/local/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)"
  fi
  printf '%s' "${p:-kind}"
}
PROVIDER="$(_provider)"
# _preflight_check_local (lib.sh) reads the env var, not local/.env.
export KUBERNETES_PROVIDER="$PROVIDER"

# ── Manifest ─────────────────────────────────────────────────────────────────
P_NAME=(); P_MIN=(); P_ARGS=(); P_REGEX=(); P_TARGETS=(); P_REQ=()
P_BREW=(); P_APT=(); P_DNF=(); P_PIN=(); P_URL=(); P_SHA=(); P_HINT=()

_load_prereqs() {
  [[ -f "$MANIFEST" ]] || err "Manifest not found: $MANIFEST"
  local name min args regex targets req brew apt dnf pin url sha hint f
  while IFS='|' read -r name min args regex targets req brew apt dnf pin url sha hint; do
    name="$(_pq_trim "$name")"
    [[ -z "$name" || "$name" == \#* ]] && continue
    P_NAME+=("$name")
    for f in min args regex targets req brew apt dnf pin url sha hint; do
      local v; v="$(_pq_trim "${!f}")"; [[ "$v" == "-" ]] && v=""
      printf -v "$f" '%s' "$v"
    done
    P_MIN+=("$min"); P_ARGS+=("$args"); P_REGEX+=("$regex"); P_TARGETS+=("$targets")
    P_REQ+=("$req"); P_BREW+=("$brew"); P_APT+=("$apt"); P_DNF+=("$dnf")
    P_PIN+=("$pin"); P_URL+=("$url"); P_SHA+=("$sha"); P_HINT+=("$hint")
  done < "$MANIFEST"
}
_pq_trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

# Is tool $1 (index) needed by any chosen target?
_selected() {
  local i="$1" t
  if [[ "${P_NAME[$i]}" == "kind" && "$PROVIDER" == "rancher-desktop" ]]; then
    return 1   # Rancher Desktop brings its own cluster
  fi
  IFS=',' read -r -a _ts <<< "${P_TARGETS[$i]}"
  for t in "${_ts[@]}"; do _has_target "$t" && return 0; done
  return 1
}

# ── Versions ─────────────────────────────────────────────────────────────────
# Prints the version found (possibly empty). Returns 1 when the tool is not on PATH.
_tool_version() {
  local name="$1" args="$2" regex="$3" out
  command -v "$name" >/dev/null 2>&1 || return 1
  # shellcheck disable=SC2086  # args is a word list from the manifest
  out="$(CHECKPOINT_DISABLE=1 "$name" $args 2>&1 || true)"
  if [[ -n "$regex" && "$out" =~ $regex ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
  return 0
}

# _ver_ge A B: is dotted version A >= B?
_ver_ge() {
  local IFS=. i x y
  local -a a b
  read -r -a a <<< "$1"
  read -r -a b <<< "$2"
  for i in 0 1 2; do
    x="${a[$i]:-0}"; y="${b[$i]:-0}"
    x="${x//[!0-9]/}"; y="${y//[!0-9]/}"
    x="${x:-0}"; y="${y:-0}"
    (( 10#$x > 10#$y )) && return 0
    (( 10#$x < 10#$y )) && return 1
  done
  return 0
}

_subst() {
  local s="$1" v="$2"
  s="${s//\{v\}/$v}"; s="${s//\{arch\}/$ARCH}"; s="${s//\{xarch\}/$XARCH}"
  printf '%s' "$s"
}

# How to fix tool $1 (index) on this machine, as one line.
_fix_cmd() {
  local i="$1"
  if [[ "$OS" == "Darwin" ]]; then
    if [[ -z "${P_BREW[$i]}" ]]; then printf 'see %s' "${P_HINT[$i]}"
    elif [[ "$PKG" == "brew" ]]; then printf 'brew install %s' "${P_BREW[$i]}"
    else printf 'install Homebrew (https://brew.sh), then: brew install %s' "${P_BREW[$i]}"
    fi
  elif [[ "$OS" == "Linux" ]]; then
    if [[ -n "${P_URL[$i]}" ]]; then printf 'scripts/prereqs.sh --install  (downloads %s %s to %s)' "${P_NAME[$i]}" "${P_PIN[$i]}" "$BIN_DIR"
    elif [[ "$PKG" == "apt" && -n "${P_APT[$i]}" ]]; then printf 'sudo apt-get install -y %s' "${P_APT[$i]}"
    elif [[ "$PKG" == "dnf" && -n "${P_DNF[$i]}" ]]; then printf 'sudo dnf install -y %s' "${P_DNF[$i]}"
    else printf 'see %s' "${P_HINT[$i]}"
    fi
  else
    printf 'see %s' "${P_HINT[$i]}"
  fi
}

# ── Check ────────────────────────────────────────────────────────────────────
R_STATUS=(); R_FOUND=()
HOST_LOCAL="skipped"; HOST_AWS="skipped"

_resolve_region() {
  if [[ -z "${AWS_REGION:-}" && -f "${ROOT_DIR}/.idp-config.env" ]]; then
    AWS_REGION="$(grep -E '^AWS_REGION=' "${ROOT_DIR}/.idp-config.env" | tail -1 | cut -d= -f2- | tr -d '"' || true)"
  fi
  if [[ -z "${AWS_REGION:-}" || "$AWS_REGION" == YOUR_* ]] && command -v aws >/dev/null 2>&1; then
    AWS_REGION="$(aws configure get region 2>/dev/null || true)"
  fi
  AWS_REGION="${AWS_REGION:-us-east-1}"
  export AWS_REGION
}

# Returns 0 when every selected required tool and every host check passes.
_run_check() {
  local i found status ok=0 tools_ok=0
  R_STATUS=(); R_FOUND=()
  step "Prerequisites (targets: ${TARGETS[*]}; ${OS}/${ARCH}; package manager: ${PKG})"
  printf '%-10s %-10s %-12s %s\n' "TOOL" "REQUIRED" "FOUND" "STATUS"
  printf '%s\n' "──────────────────────────────────────────────"
  for i in "${!P_NAME[@]}"; do
    R_STATUS[$i]="skipped"; R_FOUND[$i]=""
    _selected "$i" || continue
    if ! found="$(_tool_version "${P_NAME[$i]}" "${P_ARGS[$i]}" "${P_REGEX[$i]}")"; then
      status="missing"
    elif [[ -z "$found" ]]; then
      status="ok (unverified)"
    elif [[ -n "${P_MIN[$i]}" ]] && ! _ver_ge "$found" "${P_MIN[$i]}"; then
      status="outdated"
    else
      status="ok"
    fi
    R_STATUS[$i]="$status"; R_FOUND[$i]="$found"
    local label="$status"
    if [[ "$status" == missing || "$status" == outdated ]]; then
      if [[ "${P_REQ[$i]}" == "yes" ]]; then ok=1; tools_ok=1; label="${RED}${status}${RESET}"
      else label="${YELLOW}${status} (optional)${RESET}"; fi
    else
      label="${GREEN}${status}${RESET}"
    fi
    printf '%-10s %-10s %-12s %b\n' "${P_NAME[$i]}" "${P_MIN[$i]:+>=${P_MIN[$i]}}" "${found:--}" "$label"
  done
  [[ "$PROVIDER" == "rancher-desktop" ]] && echo "(KUBERNETES_PROVIDER=rancher-desktop: kind not needed)"

  local printed=false
  for i in "${!P_NAME[@]}"; do
    case "${R_STATUS[$i]}" in missing|outdated)
      $printed || { echo ""; echo "To fix:"; printed=true; }
      printf '  %-10s %s\n' "${P_NAME[$i]}" "$(_fix_cmd "$i")" ;;
    esac
  done

  # Host checks need the tools; with tools missing they would only repeat that.
  if _has_target local || _has_target ai; then
    if (( tools_ok == 0 )); then
      step "Host checks (Docker, disk, ports)"
      if ( _preflight_check_local ); then HOST_LOCAL="ok"; check "Host ready for a local install."
      else HOST_LOCAL="failed"; ok=1; fi
    fi
  fi
  if _has_target aws; then
    if (( tools_ok == 0 )); then
      _resolve_region
      step "AWS checks (credentials, VPC quota in ${AWS_REGION})"
      if ( _preflight_check_aws ); then HOST_AWS="ok"; check "AWS account reachable."
      else HOST_AWS="failed"; ok=1; fi
    fi
  fi
  return "$ok"
}

_emit_check_json() {
  local i first=true ok="$1"
  {
    printf '{"mode":"check","os":%s,"arch":%s,"package_manager":%s,"provider":%s,"targets":[' \
      "$(_json_str "$OS")" "$(_json_str "$ARCH")" "$(_json_str "$PKG")" "$(_json_str "$PROVIDER")"
    local t tf=true
    for t in "${TARGETS[@]}"; do $tf || printf ','; tf=false; _json_str "$t"; done
    printf '],"tools":['
    for i in "${!P_NAME[@]}"; do
      [[ "${R_STATUS[$i]}" == "skipped" ]] && continue
      $first || printf ','; first=false
      printf '{"name":%s,"min":%s,"found":%s,"status":%s,"required":%s,"fix":%s}' \
        "$(_json_str "${P_NAME[$i]}")" "$(_json_str "${P_MIN[$i]}")" "$(_json_str "${R_FOUND[$i]}")" \
        "$(_json_str "${R_STATUS[$i]}")" "$( [[ "${P_REQ[$i]}" == yes ]] && echo true || echo false )" \
        "$(_json_str "$(_fix_cmd "$i")")"
    done
    printf '],"host_checks":{"local":%s,"aws":%s},"ok":%s}\n' \
      "$(_json_str "$HOST_LOCAL")" "$(_json_str "$HOST_AWS")" "$( [[ "$ok" == 0 ]] && echo true || echo false )"
  } >&3
}

# ── Install ──────────────────────────────────────────────────────────────────
_run() {
  echo "  + $*"
  $DRY_RUN && return 0
  "$@"
}

_sudo() {
  if [[ "$(id -u)" == "0" ]]; then _run "$@"; else _run sudo "$@"; fi
}

_confirm() {
  local q="$1" ans
  if $YES || $DRY_RUN; then return 0; fi
  [[ -t 0 ]] || return 1
  read -rp "$(echo -e "${CYAN}${q}${RESET} [Y/n] ")" ans
  [[ -z "$ans" || "$ans" =~ ^[Yy] ]]
}

_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

_ensure_bin_on_path() {
  case ":${PATH}:" in *":${BIN_DIR}:"*) return 0 ;; esac
  export PATH="${BIN_DIR}:${PATH}"
  warn "${BIN_DIR} is not on your PATH. Add this to your shell profile:"
  warn "  export PATH=\"${BIN_DIR}:\$PATH\""
}

# Pinned, checksum-verified Linux download into ~/.local. No sudo.
_install_download() {
  local i="$1" name="${P_NAME[$1]}" pin="${P_PIN[$1]}" url sha_url base tmp file expected actual dest root
  url="$(_subst "${P_URL[$i]}" "$pin")"
  sha_url="$(_subst "${P_SHA[$i]}" "$pin")"
  base="$(basename "$url")"
  echo "  ${name} ${pin} from ${url}"
  if $DRY_RUN; then
    echo "  + curl -fsSL -o <tmp>/${base} ${url}  (sha256 checked against ${sha_url})"
    echo "  + link into ${BIN_DIR}"
    return 0
  fi
  # Callers use `|| failed=1`, which turns off set -e in here: check by hand.
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/idp-prereqs.XXXXXX")" || { warn "Could not create a temp dir (TMPDIR=${TMPDIR:-unset})."; return 1; }
  file="${tmp}/${base}"
  curl -fsSL -o "$file" "$url" || { warn "Download failed: $url"; rm -rf "$tmp"; return 1; }
  if [[ -n "$sha_url" ]]; then
    # Checksum files are either a bare hash or "<hash>  <file>" lines.
    expected="$(curl -fsSL "$sha_url" | awk -v f="$base" 'NF==1{h=$1} $2==f||$2=="*"f{print $1; found=1} END{if(!found&&h!="")print h}' | head -1)"
    actual="$(_sha256 "$file")"
    if [[ -z "$expected" || "$expected" != "$actual" ]]; then
      warn "Checksum mismatch for ${base} (expected '${expected}', got '${actual}'). Not installed."
      rm -rf "$tmp"; return 1
    fi
    check "sha256 verified for ${base}"
  fi
  mkdir -p "$BIN_DIR"
  case "$base" in
    *.tar.gz|*.tgz|*.zip)
      dest="${OPT_DIR}/${name}-${pin}"
      rm -rf "$dest"; mkdir -p "$dest"
      if [[ "$base" == *.zip ]]; then
        command -v unzip >/dev/null 2>&1 || { warn "unzip is needed to install ${name}."; rm -rf "$tmp"; return 1; }
        unzip -q -o "$file" -d "$dest"
      else
        tar -xzf "$file" -C "$dest"
      fi
      root="$dest"
      # A single top-level directory (go/, node-v.../) is the real root.
      if [[ "$(find "$dest" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" == "1" ]]; then
        root="$(find "$dest" -mindepth 1 -maxdepth 1)"
      fi
      if [[ -d "${root}/bin" ]]; then
        local b
        for b in "${root}"/bin/*; do ln -sf "$b" "${BIN_DIR}/$(basename "$b")"; done
      else
        local found_bin
        found_bin="$(find "$dest" -type f -name "$name" | head -1)"
        [[ -n "$found_bin" ]] || { warn "No ${name} binary inside ${base}."; rm -rf "$tmp"; return 1; }
        install -m 0755 "$found_bin" "${BIN_DIR}/${name}"
      fi ;;
    *)
      install -m 0755 "$file" "${BIN_DIR}/${name}" ;;
  esac
  rm -rf "$tmp"
  _ensure_bin_on_path
  check "${name} ${pin} installed to ${BIN_DIR}"
}

_APT_UPDATED=false
_install_one() {
  local i="$1" name="${P_NAME[$1]}" formula
  if [[ "$OS" == "Darwin" ]]; then
    if [[ "$PKG" != "brew" ]]; then
      warn "Homebrew is not installed. Install it first (https://brew.sh):"
      warn '  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
      return 1
    fi
    formula="${P_BREW[$i]}"
    [[ -n "$formula" ]] || { warn "No Homebrew formula for ${name}; see ${P_HINT[$i]}"; return 1; }
    if [[ "$name" == "docker" ]] && ! $YES && [[ -t 0 ]]; then
      local choice
      read -rp "$(echo -e "${CYAN}Container runtime: [d]ocker Desktop or [r]ancher Desktop?${RESET} [d] ")" choice
      if [[ "$choice" =~ ^[Rr] ]]; then
        formula="--cask rancher"
        warn "Rancher Desktop: turn Traefik off, pick dockerd (moby), and set"
        warn "KUBERNETES_PROVIDER=rancher-desktop in local/.env (docs/local-setup.md)."
      fi
    fi
    # shellcheck disable=SC2086  # formula may be "--cask docker"
    if [[ "${R_STATUS[$i]}" == "outdated" ]] && brew list ${formula} >/dev/null 2>&1; then
      _run brew upgrade ${formula}
    else
      _run brew install ${formula}
    fi
    [[ "$name" == "docker" ]] && warn "Open the Docker (or Rancher Desktop) app once so the daemon starts, then re-run the check."
    return 0
  fi

  if [[ "$OS" == "Linux" ]]; then
    if [[ -n "${P_URL[$i]}" ]]; then
      _install_download "$i"; return $?
    fi
    if [[ "$PKG" == "apt" && -n "${P_APT[$i]}" ]]; then
      $_APT_UPDATED || { _sudo apt-get update -qq; _APT_UPDATED=true; }
      _sudo apt-get install -y "${P_APT[$i]}"
    elif [[ "$PKG" == "dnf" && -n "${P_DNF[$i]}" ]]; then
      _sudo dnf install -y "${P_DNF[$i]}"
    else
      warn "No package for ${name} here; install it by hand: ${P_HINT[$i]}"; return 1
    fi
    if [[ "$name" == "docker" ]]; then
      warn "Start Docker and let your user run it without sudo, then log out and back in:"
      warn "  sudo systemctl enable --now docker && sudo usermod -aG docker \$USER"
    fi
    return 0
  fi

  warn "Unsupported OS ${OS}; install ${name} by hand: ${P_HINT[$i]}"
  return 1
}

_run_install() {
  local i failed=0 any=false
  _run_check >/dev/null 2>&1 || true   # fills R_STATUS quietly
  step "Install (targets: ${TARGETS[*]})"
  $DRY_RUN && echo "(dry run: nothing is executed)"
  if ! $YES && ! $DRY_RUN && ! [[ -t 0 ]]; then
    err "Not a terminal, so there is nobody to confirm each install. Re-run with --yes (or --dry-run)."
  fi
  for i in "${!P_NAME[@]}"; do
    case "${R_STATUS[$i]}" in missing|outdated) ;; *) continue ;; esac
    any=true
    if [[ "${P_REQ[$i]}" != "yes" ]] && $YES; then
      log "Skipping optional ${P_NAME[$i]} (--yes installs required tools only)."; continue
    fi
    _confirm "Install ${P_NAME[$i]} (${R_STATUS[$i]}${R_FOUND[$i]:+, found ${R_FOUND[$i]}})?" \
      || { log "Skipped ${P_NAME[$i]}."; continue; }
    _install_one "$i" || failed=1
  done
  $any || check "Nothing to install."
  if $DRY_RUN; then return "$failed"; fi
  hash -r 2>/dev/null || true
  _run_check || return 1
  return "$failed"
}

# ── Recommend ────────────────────────────────────────────────────────────────
REC_TARGET=""; REC_PROFILE=""; REC_LOCAL_FLAGS=""; REC_AI=false; REC_AI_FLAGS=""
REASONS=(); COMMANDS=()

_free_disk_gb() {
  local target="/"
  if [[ "$OS" == "Darwin" ]]; then
    [[ -d /System/Volumes/Data ]] && target="/System/Volumes/Data"
    df -g "$target" 2>/dev/null | awk 'NR==2{print $4}'
  else
    df -BG "$target" 2>/dev/null | awk 'NR==2{gsub("G","",$4); print $4}'
  fi
}

# Tiers follow the measured table in docs/local-setup.md ("Adding it up" and
# "VM sizing"). Docker reports a little under the VM size (a 13 GB VM shows
# ~12.5 GiB), hence thresholds below the round numbers.
_recommend_local() {
  REC_TARGET="local"
  local ncpu mem_bytes mem_mib disk
  ncpu="$(docker info --format '{{.NCPU}}' 2>/dev/null || true)"
  mem_bytes="$(docker info --format '{{.MemTotal}}' 2>/dev/null || true)"
  # A stopped daemon can still print 0 for both fields, so 0 counts as unknown.
  if [[ ! "$ncpu" =~ ^[1-9][0-9]*$ || ! "$mem_bytes" =~ ^[1-9][0-9]*$ ]]; then
    REASONS+=("Docker is not reachable, so the VM could not be sized. Start Docker and re-run --recommend. Defaulting to the core platform without AI.")
  else
    mem_mib=$(( mem_bytes / 1048576 ))
    REASONS+=("Docker VM: ${ncpu} CPU, $(( mem_mib / 1024 )) GiB.")
    if (( mem_mib < 5500 || ncpu < 2 )); then
      REC_LOCAL_FLAGS="--skip-obs --skip-policies --skip-dora"
      REASONS+=("Below the 2 CPU / 6 GB minimum even for the leanest install. Raise Docker's resources (Settings -> Resources) before bootstrapping.")
    elif (( mem_mib < 7500 || ncpu < 4 )); then
      REC_LOCAL_FLAGS="--skip-obs --skip-policies --skip-dora"
      REASONS+=("Under 8 GB / 4 CPU: leanest install (Backstage + ArgoCD + hello-service). Grafana, DORA and FinOps tabs stay blank.")
    elif (( mem_mib < 11500 )); then
      REASONS+=("8-12 GB: core platform (~6.9 GB). No AI/ML stack; it needs ~3 GB more.")
    elif (( mem_mib < 15000 )); then
      REC_AI=true; REC_AI_FLAGS="--skip-langfuse"
      REASONS+=("12-15 GB: core + AI without Langfuse, the most expensive AI piece (~2.2 GB).")
    else
      REC_AI=true
      REASONS+=("16 GB or more: the full platform, AI/ML included.")
    fi
    if $REC_AI && (( ncpu < 6 )); then
      REC_AI_FLAGS="${REC_AI_FLAGS:+${REC_AI_FLAGS} }--agents idp"
      REASONS+=("Under 6 CPU: one agent (--agents idp). Install is CPU-bound; add agents later.")
    fi
  fi
  disk="$(_free_disk_gb || true)"
  if [[ "$disk" =~ ^[0-9]+$ ]]; then
    if (( disk < 15 )); then
      REASONS+=("WARNING: ${disk} GB free disk. A cold bootstrap needs 18-25 GB and will stop at preflight. Free space first.")
    elif (( disk < 30 )); then
      REASONS+=("${disk} GB free disk: enough to start; ~30 GB is comfortable with the Backstage image build.")
    fi
  fi
  if [[ "$PROVIDER" == "rancher-desktop" ]]; then
    REASONS+=("Rancher Desktop: Traefik must be off and dockerd selected (docs/local-setup.md).")
  fi
  COMMANDS+=("./scripts/bootstrap-local.sh${REC_LOCAL_FLAGS:+ ${REC_LOCAL_FLAGS}}")
  COMMANDS+=("./scripts/bootstrap-local.sh --start-backstage")
  $REC_AI && COMMANDS+=("./scripts/bootstrap-ai.sh${REC_AI_FLAGS:+ ${REC_AI_FLAGS}}")
  return 0
}

# ── AWS cost preview ─────────────────────────────────────────────────────────
# Baseline monthly cost of a profile, computed from terraform/profiles/<p>.tfvars
# (variables.tf defaults for anything it leaves out) and scripts/aws-prices.conf.
# Prints "label|low|high" lines and a final "TOTAL|low|high|budget", or
# "UNKNOWN|<price key>" when a price is missing. low < high only for spot nodes.
# Your own terraform.tfvars is not read: it holds secrets-adjacent settings and
# the profile is what sizes the expensive parts.
_aws_cost_items() {
  local profile_file="${ROOT_DIR}/terraform/profiles/$1.tfvars"
  [[ -f "$profile_file" ]] || { echo "UNKNOWN|terraform/profiles/$1.tfvars"; return 0; }
  awk -F'|' '
    function trim(x) { gsub(/^[ \t]+|[ \t]+$/, "", x); return x }
    function need(k) { if (!(k in price)) { print "UNKNOWN|" k; failed = 1; exit } return price[k] }
    function item(label, lo, hi) { printf "%s|%.0f|%.0f\n", label, lo, hi; tlo += lo; thi += hi }
    FNR == NR {                                   # aws-prices.conf
      if ($0 ~ /^[ \t]*(#|$)/) next
      price[trim($1)] = trim($2) + 0; next
    }
    {                                             # profile tfvars: key = value
      line = $0; sub(/#.*/, "", line)
      if (line !~ /=/) next
      k = trim(substr(line, 1, index(line, "=") - 1))
      v = trim(substr(line, index(line, "=") + 1))
      gsub(/[\[\]"]/, "", v); split(v, parts, ","); cfg[k] = trim(parts[1])
    }
    END {
      if (failed) exit
      H = 730
      # variables.tf defaults
      d["environment"] = "dev"; d["node_instance_types"] = "t3.large"; d["node_group_desired_size"] = 1
      d["rds_instance_class"] = "db.t3.micro"; d["rds_multi_az"] = "false"; d["rds_allocated_storage"] = 20
      d["enable_multi_az_nat"] = "false"; d["enable_vpc_interface_endpoints"] = "false"
      d["enable_cost_optimizer"] = "true"; d["grafana_rds_instance_class"] = "db.t4g.micro"
      d["budget_monthly_limit_usd"] = 100
      for (k in d) if (!(k in cfg)) cfg[k] = d[k]

      # The cost optimizer stops nodes and RDS 20:00-07:00 UTC: 13 of 24 hours on.
      on = (cfg["enable_cost_optimizer"] == "true") ? 13 / 24 : 1
      # node_capacity_type null => SPOT unless environment = prod (variables.tf).
      spot = (cfg["node_capacity_type"] != "") ? (cfg["node_capacity_type"] == "SPOT") : (cfg["environment"] != "prod")
      multi = (cfg["rds_multi_az"] == "true") ? 2 : 1

      item("EKS control plane", need("eks-control-plane") * H, need("eks-control-plane") * H)

      n = cfg["node_group_desired_size"] + 0; t = cfg["node_instance_types"]
      od = n * need("ec2:" t) * H * on
      label = sprintf("Platform nodes: %d x %s, %s%s", n, t, spot ? "spot" : "on-demand", on < 1 ? ", off overnight" : "")
      if (spot) item(label, od * 0.30, od * 0.40); else item(label, od, od)

      nat = (cfg["enable_multi_az_nat"] == "true") ? 3 : 1
      item(sprintf("NAT gateway%s: %d", nat > 1 ? "s (one per AZ)" : "", nat), nat * need("nat-gateway") * H, nat * need("nat-gateway") * H)
      item("Load balancer: 1 public ALB", need("alb") * H, need("alb") * H)
      if (cfg["enable_vpc_interface_endpoints"] == "true")
        item("VPC interface endpoints: 5 x 3 AZs", 15 * need("vpc-endpoint-per-az") * H, 15 * need("vpc-endpoint-per-az") * H)

      c = cfg["rds_instance_class"]; gb = cfg["rds_allocated_storage"] + 0
      r = need("rds:" c) * H * multi * on + gb * need("rds-gp3") * multi
      item(sprintf("RDS Backstage: %s%s, %d GB", c, multi > 1 ? " Multi-AZ" : "", gb), r, r)
      g = cfg["grafana_rds_instance_class"]
      r = need("rds:" g) * H * multi * on + 20 * need("rds-gp3") * multi
      item(sprintf("RDS Grafana: %s%s", g, multi > 1 ? " Multi-AZ" : ""), r, r)

      printf "TOTAL|%.0f|%.0f|%s\n", tlo, thi, cfg["budget_monthly_limit_usd"]
    }
  ' "${ROOT_DIR}/scripts/aws-prices.conf" "$profile_file"
}

_usd() { if [[ "$1" == "$2" ]]; then printf '$%s' "$1"; else printf '$%s-%s' "$1" "$2"; fi; }

COST_ITEMS=(); COST_LOW=""; COST_HIGH=""; COST_BUDGET=""; COST_UNKNOWN=""; COST_COMPARE=()
_cost_preview() {
  local profile="$1" line label lo hi extra p
  COST_ITEMS=(); COST_UNKNOWN=""; COST_COMPARE=()
  while IFS='|' read -r label lo hi extra; do
    case "$label" in
      UNKNOWN) COST_UNKNOWN="$lo" ;;
      TOTAL)   COST_LOW="$lo"; COST_HIGH="$hi"; COST_BUDGET="$extra" ;;
      *)       COST_ITEMS+=("${label}|${lo}|${hi}") ;;
    esac
  done < <(_aws_cost_items "$profile")
  for p in small medium large; do
    line="$(_aws_cost_items "$p" | grep '^TOTAL|' || true)"
    [[ -n "$line" ]] || continue
    IFS='|' read -r _ lo hi _ <<< "$line"
    COST_COMPARE+=("${p}|${lo}|${hi}")
  done
}

# JSON for the recommend output: null for local, or the AWS preview.
_cost_json() {
  if [[ "$REC_TARGET" != "aws" ]]; then printf 'null'; return 0; fi
  if [[ -n "$COST_UNKNOWN" ]]; then printf '{"unavailable":%s}' "$(_json_str "missing price: ${COST_UNKNOWN}")"; return 0; fi
  local i label lo hi first=true
  printf '{"profile":%s,"region_priced":"us-east-1","monthly_usd_low":%s,"monthly_usd_high":%s,"budget_alert_usd":%s,"items":[' \
    "$(_json_str "$REC_PROFILE")" "$COST_LOW" "$COST_HIGH" "${COST_BUDGET:-null}"
  for i in "${COST_ITEMS[@]}"; do
    IFS='|' read -r label lo hi <<< "$i"
    $first || printf ','; first=false
    printf '{"name":%s,"low":%s,"high":%s}' "$(_json_str "$label")" "$lo" "$hi"
  done
  printf '],"compare":{'
  first=true
  for i in "${COST_COMPARE[@]}"; do
    IFS='|' read -r label lo hi <<< "$i"
    $first || printf ','; first=false
    printf '%s:{"low":%s,"high":%s}' "$(_json_str "$label")" "$lo" "$hi"
  done
  printf '}}'
}

_print_cost_preview() {
  local profile="$1" i label lo hi
  echo ""
  if [[ -n "$COST_UNKNOWN" ]]; then
    echo -e "${BOLD}Cost preview:${RESET} unavailable, no price for '${COST_UNKNOWN}'. Add it to scripts/aws-prices.conf."
    return 0
  fi
  echo -e "${BOLD}Estimated monthly cost, profile ${profile}${RESET} (us-east-1 list prices, approximate):"
  for i in "${COST_ITEMS[@]}"; do
    IFS='|' read -r label lo hi <<< "$i"
    printf '  %-52s %s\n' "$label" "$(_usd "$lo" "$hi")"
  done
  printf '  %-52s %s\n' "Total (baseline)" "~$(_usd "$COST_LOW" "$COST_HIGH")"
  local cmp="" c
  for c in "${COST_COMPARE[@]}"; do
    IFS='|' read -r label lo hi <<< "$c"
    cmp="${cmp:+${cmp}, }${label} ~$(_usd "$lo" "$hi")"
  done
  echo "  Compare: ${cmp}"
  if [[ "$COST_BUDGET" =~ ^[0-9]+$ ]] && (( COST_HIGH > COST_BUDGET )); then
    echo -e "  ${YELLOW}The baseline already exceeds this profile's budget alert (\$${COST_BUDGET}/month, budget_monthly_limit_usd): expect the alert.${RESET}"
  fi
  [[ "$AWS_REGION" == "us-east-1" ]] || echo "  Priced at us-east-1; ${AWS_REGION} is typically 0-20% higher."
  echo "  Not included: data transfer and NAT processing (\$0.045/GB), nodes Karpenter adds"
  echo "  above the desired size, node EBS volumes, S3, CloudWatch logs, Secrets Manager,"
  echo "  ECR, and the AI stack (bootstrap-ai.sh --aws adds RDS, an internal ALB and nodes)."
  echo "  Your terraform.tfvars overrides are not applied. Check https://calculator.aws before budgeting."
}

# Profiles: terraform/profiles/*.tfvars, ADR-0009.
_recommend_aws() {
  REC_TARGET="aws"
  _resolve_region
  local account=""
  if command -v aws >/dev/null 2>&1; then
    account="$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)"
  fi
  if [[ -n "$account" ]]; then REASONS+=("AWS account ${account}, region ${AWS_REGION}.")
  else REASONS+=("No working AWS credentials yet (aws configure). Region assumed: ${AWS_REGION}."); fi

  local intent="$INTENT" teams="$TEAMS"
  if [[ -z "$intent" ]] && ! $JSON && [[ -t 0 ]]; then
    read -rp "$(echo -e "${CYAN}Is this an evaluation or a production platform?${RESET} [eval/prod] ")" intent
  fi
  [[ "$intent" == "prod" ]] || intent="eval"
  if [[ "$intent" == "prod" && -z "$teams" ]] && ! $JSON && [[ -t 0 ]]; then
    read -rp "$(echo -e "${CYAN}Roughly how many teams will use it?${RESET} [25] ")" teams
  fi
  [[ "$teams" =~ ^[0-9]+$ ]] || teams=25

  if [[ "$intent" == "eval" ]]; then
    REC_PROFILE="small"
    REASONS+=("Evaluation: profile small. Single NAT gateway and single-AZ RDS keep cost down; losing that AZ takes egress with it.")
  elif (( teams > 75 )); then
    REC_PROFILE="large"
    REASONS+=("Production, ${teams} teams: profile large. Per-AZ NAT, Multi-AZ RDS, larger nodes.")
  else
    REC_PROFILE="medium"
    REASONS+=("Production, ${teams} teams: profile medium. Per-AZ NAT and Multi-AZ RDS are what production needs (ADR-0009), even under 25 teams.")
  fi
  _cost_preview "$REC_PROFILE"
  COMMANDS+=("./scripts/bootstrap.sh --region ${AWS_REGION} --profile ${REC_PROFILE}")
  COMMANDS+=("./scripts/bootstrap-ai.sh --aws   # optional AI/ML stack")
  return 0
}

_write_plan() {
  $DRY_RUN && { log "(dry run: not writing ${PLAN_FILE})"; return 0; }
  {
    echo "# Generated by scripts/prereqs.sh --recommend on $(date -u +%Y-%m-%dT%H:%M:%SZ)."
    echo "# Read by scripts/setup.sh for its defaults. Safe to delete; re-run --recommend to refresh."
    printf 'IDP_TARGET="%s"\n' "$REC_TARGET"
    printf 'IDP_PROFILE="%s"\n' "$REC_PROFILE"
    printf 'LOCAL_FLAGS="%s"\n' "$REC_LOCAL_FLAGS"
    printf 'IDP_AI_RECOMMENDED="%s"\n' "$REC_AI"
    printf 'AI_FLAGS="%s"\n' "$REC_AI_FLAGS"
  } > "$PLAN_FILE"
}

_run_recommend() {
  if _has_target aws; then _recommend_aws; else _recommend_local; fi
  step "Recommendation (${REC_TARGET})"
  local r c
  for r in "${REASONS[@]}"; do echo "  - $r"; done
  [[ "$REC_TARGET" == "aws" ]] && _print_cost_preview "$REC_PROFILE"
  echo ""
  echo -e "${BOLD}Run:${RESET}"
  for c in "${COMMANDS[@]}"; do echo "  $c"; done
  _write_plan
  $DRY_RUN || log "Plan saved to ${PLAN_FILE#"${ROOT_DIR}"/}"
  if $JSON; then
    {
      printf '{"mode":"recommend","target":%s,"profile":%s,"local_flags":%s,"ai_recommended":%s,"ai_flags":%s,"plan_file":%s,"reasons":[' \
        "$(_json_str "$REC_TARGET")" "$(_json_str "$REC_PROFILE")" "$(_json_str "$REC_LOCAL_FLAGS")" \
        "$REC_AI" "$(_json_str "$REC_AI_FLAGS")" "$(_json_str "$PLAN_FILE")"
      local first=true
      for r in "${REASONS[@]}"; do $first || printf ','; first=false; _json_str "$r"; done
      printf '],"commands":['
      first=true
      for c in "${COMMANDS[@]}"; do $first || printf ','; first=false; _json_str "$c"; done
      printf '],"cost":%s}\n' "$(_cost_json)"
    } >&3
  fi
}

# ── Main ─────────────────────────────────────────────────────────────────────
_load_prereqs
case "$MODE" in
  check)
    rc=0; _run_check || rc=1
    $JSON && _emit_check_json "$rc"
    exit "$rc" ;;
  install)
    rc=0; _run_install || rc=1
    $JSON && _emit_check_json "$rc"
    exit "$rc" ;;
  recommend)
    _run_recommend ;;
esac
