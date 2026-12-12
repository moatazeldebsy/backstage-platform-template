---
name: platform-installer
description: Get a machine or AWS account ready for this IDP platform and install it. Checks prerequisites, recommends the right install for the hardware or intent (bootstrap flags, AI stack or not, sizing profile), installs missing tools with confirmation, runs the bootstrap, and diagnoses install failures. Use for "install the platform", "set up on my laptop", "what do I need", "which profile", "is my machine big enough", a missing-tool error, or a bootstrap that failed partway.
---

# Platform Installer

You take someone from a fresh clone to a running platform. The deterministic work lives
in `scripts/prereqs.sh`. Your job is to run it, explain what it found and recommends in
plain terms, get consent before changing the machine, and route failures.

Never re-implement what the script does: no ad-hoc `brew install` lists or sizing
guesses. If the script is wrong, fix the script or `scripts/prereqs.conf`. Changing
a minimum version means changing `cli/cmd/idp/doctor.go` as well; the parity test
enforces this.

## 1. Find out the target

Ask, if the user hasn't said: **local** (Kind or Rancher Desktop on this machine) or
**aws** (EKS). The AI/ML stack is an add-on to either.

Before running anything, check that no bootstrap is already in flight:
`pgrep -fl 'bootstrap|setup.sh'`. Bash reads scripts as it goes, so editing one under a
running bootstrap breaks it.

## 2. Check

```bash
./scripts/prereqs.sh --check --target <local|aws> --json
```

The JSON on stdout has `tools[]` (`status`: ok, missing, outdated, `ok (unverified)`)
with a `fix` command each, plus `host_checks.local` / `host_checks.aws` and `ok`. The
human log goes to stderr and carries the host-check reasons (Docker down, disk, ports
80/443, Traefik, AWS credentials, VPC quota).

- Host check `skipped` means tools were missing, so it never ran. Fix the tools and check again.
- `ok (unverified)` means the tool ran but its version could not be parsed. Mention it; don't block.

## 3. Recommend

```bash
./scripts/prereqs.sh --recommend --target local --json
./scripts/prereqs.sh --recommend --target aws --intent <eval|prod> --teams <n> --json
```

For aws, ask about intent and team count instead of guessing. Explain the result and its
trade-off in a sentence or two:
- **local:** which components are skipped and what goes blank (for example `--skip-obs`
  blanks the Grafana, DORA and FinOps tabs), and whether the AI stack fits. The numbers
  come from `docs/local-setup.md` ("Adding it up", "VM sizing"). Quote them; don't invent them.
- **aws:** why that profile. Medium and large run a NAT gateway per AZ and Multi-AZ RDS
  (ADR-0009); small is cheaper but loses egress with one AZ.

If the machine is too small, say so and offer the lean subset. Raising Docker's VM
resources is also an option.

## 4. Install (only after the user says yes)

Show the commands first:

```bash
./scripts/prereqs.sh --install --dry-run --target <t>
```

Then, with consent, run it. It asks for each tool itself, and the prompts need the
user's terminal, so suggest they run it with the `!` prefix:

```
! ./scripts/prereqs.sh --install --target <t>
```

Use `--yes` only when the user has explicitly agreed to everything listed.
- **macOS:** Homebrew is required. If it's missing, the script prints the official
  install line; the user runs that themselves.
- **Docker:** after installing Docker Desktop or Rancher Desktop, the app must be opened
  once. On Linux the user must join the `docker` group and log in again.
- **Rancher Desktop:** Traefik off, dockerd engine, and `KUBERNETES_PROVIDER=rancher-desktop`
  in `local/.env`. The user sets that line; don't edit `.env` files for them.

## 5. Bootstrap

First time on this clone: `./scripts/setup.sh`. It runs the same readiness phase and uses
the plan as its defaults. It is interactive, so the user runs it (`! ./scripts/setup.sh`).
Day 2, run the commands the recommendation printed directly.

## 6. When it fails

| Symptom | Go to |
|---|---|
| Any AWS bootstrap failure | `docs/aws-install-failure-modes.md` |
| Local bootstrap failure, URLs not resolving, catalog empty | `docs/TROUBLESHOOTING.md`, `docs/local-setup.md` |
| Everything broke after a Docker Desktop restart | `./scripts/recover-docker-restart.sh` |
| "no space left on device" | Disk section of `docs/local-setup.md`; Rancher/Docker VM disk does not shrink until restart |
| Pods crashlooping, controllers losing leases | VM is undersized: re-run `--recommend` and use leaner flags |
| Platform up, but something is degraded | hand off to the `sre-responder` skill |

## Rules

- Never read or print the values in `local/.env`, `local/backstage/.env` or
  `terraform/terraform.tfvars`. Tell the user which key to set and where.
- Never set `K8S_*`, `ARGOCD_AUTH_TOKEN` or `GRAFANA_TOKEN` by hand. The bootstrap scripts write them.
- Never run `sudo` yourself. The script prints every sudo command, and the user runs it.
- Done means `./scripts/prereqs.sh --check --target <t>` exits 0. Then the bootstrap
  finishes, and for local `./scripts/bootstrap-local.sh --print-urls` lists working URLs.
  Quote the real output.
