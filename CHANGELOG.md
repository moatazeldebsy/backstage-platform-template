# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
This project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Security

- **Agents need a signed token for MCP tools (ADR-0011).** The AI Gateway refuses
  MCP calls without one, limits each agent to its own tools, and takes `X-Agent-ID`
  from the token instead of the caller. The MCP servers refuse `/mcp` calls that
  don't come from the gateway.
  - Existing clusters: run `bootstrap-ai.sh` right after deploying. Agents have no
    tools until then. It also covers agents scaffolded earlier.
  - LangGraph apps already deployed need a token by hand. MCP servers in staging
    and prod refuse every `/mcp` call.
  - Contract hooks in `helm/service-template` use the contract server's REST API.
    Deploy the new contract server first. A PreSync check that can't run now fails.
  - Only the platform team can use Backstage's Kubernetes proxy. Others lose pod
    logs in the Kubernetes tab.
- **Dependency alerts.** Patched `node-forge`, `ws`, `js-yaml`, `glob`, `minimatch`,
  `@grpc/grpc-js`, `semver` and `ip-address` across Backstage, the Node services, the
  docs site and the templates. `tar` 7.x and `html-minifier-terser` remain as accepted
  risks; see `SECURITY.md`.
- **Decommissioning an agent removes it from the cluster.** `decommission-service`
  deletes the KAgent Agent scaffolded into the same repo, and Kubernetes deletes its
  gateway token with it. For anything it leaves, the result says what to delete.
  - Before Backstage creates an agent, it clears the consent and unused approvals of
    an earlier agent of that name. Update `approval-service` together with Backstage:
    with an old one, scaffolding an agent fails before anything is published.
- **AI Gateway console needs a login.** agentgateway is upgraded from 1.5.0 to
  1.9.0. The console, whose API can change the gateway's config, moves off the
  port agents use to port 15001, and the admin port is localhost-only.
  `bootstrap-ai.sh` creates the password in the `ai-gateway-console` Secret.
  Before this, any pod that could reach the gateway could change its config
  without a login. Models added in the console need `/v1` at the end of their
  LiteLLM base URL after the upgrade.
- **MCP server hardening.**
  - The staging and prod values of the `idp`, `qa`, `contract`, `argocd` and
    `github` MCP servers no longer create ALBs. `/mcp` has no authentication, and
    three of them were internet-facing.
  - Approvals now cover the revision and prune flag (`sync_app`), the revision
    (`rollback_app`) and the head commit (`approve_pr`, which now needs
    `head_sha`). `sync_app` only accepts a full commit SHA as revision. Apps named `*-prod`, and any sync with a revision or prune, need
    a human.
  - `scaffold_test_suite` goes through consent and approval like
    `scaffold_service`.
  - `fetch_service_contract` and `auto_discover_contracts` only reach
    `services*` and `team-*` namespaces, and don't follow redirects (SSRF).
    `repo` and `namespace` arguments can't change the API path.
  - Existing clusters: rebuild `approval-service` together with the policy
    ConfigMap. The old image doesn't understand the new patterns.
- **LLM-app templates mint their own LiteLLM key.** `llm-app-langfuse` and
  `langgraph-agent` now run `idp:provision-litellm-key` (on by default, monthly
  budget `budgetUsd`, default $50) and mount the key as `ANTHROPIC_API_KEY` from
  the `<name>-litellm-key` Secret. Since ADR-0010 the AI gateway forwards each
  caller's key, so without this their model calls got 401. On AWS the platform PR
  also adds an ExternalSecret (`services/<name>/secrets/litellm-key.yaml`) that
  syncs the key from Secrets Manager. LangGraph's Ollama backend skips the key.
  `validate-platform-outputs.py` now renders both templates for AWS, so CI checks
  the ExternalSecret too.
- **Model calls carry the caller's own LiteLLM key (ADR-0010).** The AI gateway
  replaced every caller's key with LiteLLM's master key, so per-agent budgets were
  never applied and any pod that could reach the gateway could spend with no key.
  The gateway now forwards the caller's key unchanged and LiteLLM authenticates it:
  no key gets 401, an over-budget key 429. The built-in agents use a platform key
  that `bootstrap-ai.sh` mints into the `kagent-litellm` Secret (optional cap
  `KAGENT_AGENTS_BUDGET_USD`), and the gateway pod holds no credentials any more.
  Apps scaffolded from `llm-app-langfuse` and `langgraph-agent` mint their own key:
  see the next entry.

### Added

- **Model spend per service.** LiteLLM now exports Prometheus metrics
  (`callbacks: ["prometheus"]`, OSS, no licence), scraped by a new `litellm`
  ServiceMonitor. High-cardinality labels are dropped. The AI Platform Grafana
  dashboard gets a **Model spend by key** row with a `key` variable: spend per
  hour, budget used, requests and tokens by key and model, and rejected calls.
  Services and agents with a LiteLLM key get a **Model spend** card on their
  Langfuse tab, which reads `/key/info` through the GET-only `/litellm` proxy:
  spend against budget, reset date and expiry, with links to Grafana and the
  LiteLLM Spend page. The tab now also shows for entities that have only the key
  annotation, such as KAgent agents. `llm-app-langfuse` and `langgraph-agent`
  write the `backstage.io/litellm-virtual-key-id` and `idp.io/litellm-budget-usd`
  annotations when they mint a key, which also turns on the
  `has-litellm-virtual-key` / `has-budget-configured` scorecard checks for them.
- **NetworkPolicies for `kagent` and `ml-platform`.** Any pod in the cluster
  could call an agent, which trusts its identity headers, or the AI gateway and
  LiteLLM, which hold the model credentials and have no inbound auth. Both
  namespaces are now default-deny ingress with explicit allows (see
  `docs/security.md` → Network policies). Outside `kagent`, only the kagent UI and
  controller are reachable, and workloads reach `ml-platform` only on port 3000
  (gateway, Langfuse). `bootstrap-ai.sh` applies them, and CI now runs kubeconform
  on `kubernetes/network-policies/`. EKS doesn't enforce NetworkPolicies yet,
  because the VPC CNI policy agent is off. That's documented, and enabling it is
  a separate change.
- **Mobilewright mobile test-suite template.** `mobilewright-mobile-suite`
  scaffolds a [Mobilewright](https://mobilewright.dev) suite (Playwright-style
  TypeScript for iOS and Android) as a new repo or a PR on an existing one. The
  platform can be Android, iOS or both, and devices are an emulator/simulator
  booted in CI or Mobile Next Cloud. Added to an existing repo, CI can build
  the app itself from a given build command; otherwise each platform skips with
  a notice until `ANDROID_APP_PATH` / `IOS_APP_PATH` is set. It is also
  available as `idp scaffold test-suite --type mobilewright` (Backstage API
  only) and from the QA agent, and the `mobilewright` tag counts toward
  `has-e2e-tests` and `has-mobile-ui-tests`. BrowserStack is not offered
  yet: `@browserstack/mobilewright` 0.1.1 lacks driver methods Mobilewright
  0.0.72 calls.
- **Golden-path chart spreads replicas across AZs by default.** The
  `helm/service-template` anti-affinity only separated nodes, so a service's two
  replicas could share an AZ and go down together. `zoneSpread` (on by default,
  `ScheduleAnyway`) adds a zone `topologySpreadConstraints` to both the
  Deployment and the Rollout. It never blocks scheduling, including on Kind.
- **Cheaper AWS runs: one shared ALB and spot nodes.** Every platform UI
  Ingress (ArgoCD, Grafana, hello-service, and on the AI stack
  agent-event-router, KAgent UI, IDP Assistant, MLflow, Langfuse, Argo
  Workflows) now joins one internet-facing ALB, IngressGroup `idp-platform`,
  on its own listener port. That replaces ~9 ALBs, each ~$0.0375/h with its
  public IPv4s. URLs become `http://<shared-alb>:<port>`. `bootstrap.sh`
  prints them, and `scripts/lib.sh alb_ingress_url` reads one.
  `validate-deployment.sh` flags any internet-facing Ingress left outside the
  group. The platform node group runs **spot** unless `environment = "prod"`
  (`node_capacity_type` overrides), with same-size alternative instance types
  so a single spot pool running dry cannot block node launches. Backstage keeps
  its NLB.
- **Grafana on Postgres, and HA on `--profile medium|large`.** A dedicated
  RDS instance (`terraform/grafana.tf`, `enable_grafana_db`, on by default,
  Multi-AZ with the profile) holds Grafana's users, sessions and
  service-account tokens. It is synced through its own least-privilege ESO role
  and SecretStore (`aws/observability/grafana-db-external-secret.yaml`) and
  wired in by `aws/observability/grafana-db-values.yaml`. On medium/large,
  `grafana-ha-values.yaml` runs 2 zone-spread replicas with a PDB and
  unified-alerting gossip, so Grafana-managed alerts are not sent twice.
- **Regional Rebuild runbook** (`docs/runbooks/regional-rebuild.md`) for the
  recovery path ADR-0009 accepts: rebuild from IaC in another region. Writing it
  turned up three same-account blockers, now handled. `s3_bucket_suffix` (the
  platform bucket names are global and region-less). Importing the
  account-wide GitHub OIDC provider. `cleanup.sh --replaced-stack`, which tears
  an old stack down without deleting `services/*` from git, clearing the repo's
  `AWS_ROLE_ARN`, or destroying the shared OIDC provider. ADR-0009 gains an
  addendum recording that second-region backups were considered and declined.
- **Platform HA on `--profile medium|large`.** ArgoCD installs with a new
  overlay, `aws/argocd/argocd-ha-values.yaml`: Redis HA (3-node Sentinel behind
  HAProxy) replaces the single Redis, server / repo-server / applicationset run
  2 replicas with PDBs, and every component is zone-spread. Backstage runs 2
  replicas with zone + node spread and a `maxUnavailable: 1` PDB. `small` and
  no-profile installs are unchanged (single replica), since Redis HA's hard
  anti-affinity needs at least 3 nodes.
- **Terraform reliability hardening** (on in `profiles/medium` and `large`):
  - Langfuse and LiteLLM RDS follow `rds_multi_az` (were hard-coded single-AZ;
    LiteLLM is on every model call's path).
  - All RDS instances: gp3 storage, `copy_tags_to_snapshot`, explicit backup
    (03:00–04:00 UTC) and maintenance (Sun 04:30–05:30 UTC) windows. Backstage
    also gets storage autoscaling (`rds_max_allocated_storage`, default 100 GB)
    and optional Performance Insights (`rds_performance_insights_enabled`).
  - VPC endpoints: S3 gateway (free) always; ECR api/dkr, STS, Secrets Manager
    and CloudWatch Logs interface endpoints behind `enable_vpc_interface_endpoints`
    (~$110/month for 5 endpoints × 3 AZs).
  - `secret_recovery_window_days` (default 0, 7 on medium/large) for every
    Terraform-owned secret; `cleanup.sh` purges secrets pending deletion after
    `terraform destroy` so a rebuild within the window still works.
- **`bootstrap.sh --profile small|medium|large`.** Applies
  `terraform/profiles/<p>.tfvars` on top of `terraform.tfvars` — the profiles were
  where per-AZ NAT and RDS Multi-AZ live (ADR-0009), but nothing applied them, so
  every scripted AWS install ran a single NAT gateway. The profile is remembered in
  `terraform/.idp-profile` so a later plain re-run doesn't silently drop Multi-AZ;
  `--profile none` clears it, and `cleanup.sh` destroys with it and then forgets it.
- **One AI Gateway in front of every MCP server and every model call.**
  [agentgateway](https://agentgateway.dev/) v1.5.0 in standalone mode
  (`kubernetes/ml-platform/ai-gateway.yaml`), on by default — `--skip-gateway`
  opts out. Tools: the eight MCP servers multiplex behind one `/mcp` endpoint
  with names left **unprefixed** (`prefixMode: never`), so the eight
  `RemoteMCPServer` CRs collapse into one and no agent's `toolNames:` allowlist
  or systemMessage changes. Models: `/v1/messages` is served natively, so every
  `ModelConfig` just points `anthropic.baseUrl` at the gateway — no protocol
  translation and no model id changes. Unreachable targets are skipped rather
  than failing the session (`failureMode: failOpen`), which means a Ready
  gateway can serve fewer tools than expected; the bootstrap and
  `validate-deployment.sh` both report how many resolve. Verified on a live
  cluster: 54 tools federated unprefixed, 44 with two targets down, and a real
  `/v1/messages` round trip. See
  [ADR-0007](docs/design/adr-0007-ai-gateway.md).
- **The AI Gateway has a UI.** agentgateway's admin listener serves `/ui` (routes,
  MCP targets, model list) and `/config_dump`, published locally at
  `http://ai-gateway.idp.local` alongside kagent, mlflow and langfuse. It is
  deliberately **not** ingressed on AWS — an ALB in front of an unauthenticated
  admin interface is the pattern this release removes from the MCP servers — so
  on EKS the port stays reachable in-cluster only. No credential exposure:
  `/config_dump` renders provider keys as `{"key":{"value":"<redacted>"}}`.
- **Scaffolded LLM apps no longer need their own Anthropic key.** The gateway
  holds the provider credential, so `llm-app-langfuse` and `langgraph-agent`
  ship with none — deleting the "create your own `sk-ant-` secret" step from
  their READMEs and runbooks. `ANTHROPIC_BASE_URL` points at the gateway by
  default and can be set to `https://api.anthropic.com` to bypass it when
  running outside the cluster.

### Changed

- **EKS 1.32 → 1.35, and the control plane can no longer slide into extended
  support.** 1.32 left EKS standard support on 2026-03-23, and from then every
  cluster hour billed $0.60 instead of $0.10. That was ~$70 of a ~$300 August
  bill. `cluster_version` now defaults to 1.35, and
  `cluster_upgrade_policy = { support_type = "STANDARD" }` makes EKS upgrade
  the cluster at end of standard support rather than bill extended support.
  **A local `terraform.tfvars` that sets `cluster_version = "1.32"` overrides
  this. Change it there too.**
- **Karpenter now works on v1 at all** (medium/large). The chart was pinned
  at 1.0.6, which supports Kubernetes only up to 1.31. The module attached the
  v0.33–v0.37 IAM policy (`enable_v1_permissions` was unset). The
  `EC2NodeClass` lacked the required `amiSelectorTerms`, and the `NodePool`
  set a `kubelet` field the v1 API does not have. Now: chart 1.14.1 (supports
  Kubernetes 1.35 and 1.36), v1 IAM permissions,
  `amiSelectorTerms: [{alias: al2023@latest}]`, and `kubelet.maxPods` moved to
  the `EC2NodeClass`. Both manifests validate against the 1.14.1 CRD schemas.

### Removed

- **Multi-region (active-standby) AWS topology.** `scripts/bootstrap-multiregion.sh`,
  `terraform/global/`, the hub-spoke ArgoCD files, Thanos, the Aurora Global /
  DynamoDB Global / S3 MRAP / MSK Replicator / Global Accelerator / Route 53
  failover pieces, the four multi-region templates and the DR failover runbook are
  gone. AWS is now single-region, multi-AZ — see
  [ADR-0009](docs/design/adr-0009-single-region-multi-az.md). Crossplane claims that
  set `crossRegionReplication`, `globalTable`, `replicaRegions`, `globalDatabase`
  or `multiRegionAccessPoint` must drop those fields.

### Fixed

- **Locally scaffolded services get a placeholder image again.** `idp:seed-image`
  ran `docker pull/tag/push` inside the Backstage container, which cannot use the
  Docker socket on Docker Desktop (root-owned, and Backstage runs as `node`). It
  also pushed `<service>:latest`, while every template deploys `:local`. So each
  new service sat in `ImagePullBackOff`. It now copies the placeholder to
  `<service>:local` with the registry API (cross-repo blob mounts, then the
  manifests unchanged), with no Docker access, and never replaces an existing
  `:local` image.
- **LLM-app templates scaffold on local Kind again.** `idp:provision-litellm-key`
  stores the key as a Secret in `services-dev`, which Backstage's read-only
  ClusterRole could not write ("cannot get resource secrets"). `bootstrap-ai.sh`
  now applies `local/backstage/rbac-litellm-keys.yaml` (get/create/patch Secrets
  in `services-dev`, local only; AWS uses Secrets Manager). Catalog registration
  also failed because the budget annotation rendered as a number; both LiteLLM
  annotations are now forced to strings.
- **A failed key store no longer strands the service without a key.** If
  `idp:provision-litellm-key` minted a key but could not store it, the key was
  left in LiteLLM with its raw value lost. A retry then hit the duplicate-alias
  path, reused that key and succeeded without writing a Secret, so the
  service's model calls got 401. The action now deletes the key it just minted
  when storing fails, so a retry mints a fresh one. If the delete fails too, the
  error names the key to remove by hand.
- **LiteLLM key budgets reset monthly.** Keys were minted with a one-off
  `max_budget`, though the templates call it a monthly budget. They now carry
  `budget_duration: 30d`, so the Model spend card shows the reset date.
- **Template model choices match what LiteLLM serves.** `llm-app-langfuse` and
  `langgraph-agent` offered `claude-opus-5`, `claude-sonnet-5` and
  `claude-haiku-4-5`, none of which are in LiteLLM's `model_list`, so every
  scaffolded app's model calls would have been rejected. `ai-agent-kagent`
  offered `claude-opus-4-7`. All three templates now offer `claude-opus-4-8`,
  `claude-sonnet-4-6` and `claude-haiku-4-5-20251001`. The `effort` choice drops
  `xhigh`, because Sonnet 4.6 rejects it with 400 (measured live through the
  gateway). The ai-agent-kagent skeleton's `agent.yaml` now maps the model to a
  ModelConfig by substring, as `idpDeployAgent.ts` does. Before, an exact
  `claude-opus-4-7` match would have sent every new Opus agent to Haiku. A new
  check in `validate-catalog-templates.py` (check 11) fails CI when a template
  offers a model LiteLLM doesn't serve, or an effort level not every served
  model accepts.
- **Agent approvals are single-use.** The approval gates checked only that an
  approval was `approved` for the same action and target, so one approved
  `sync_app my-app` allowed any number of syncs, and the same held for
  `approve_pr` and `scaffold_service`. Each gate now consumes the approval
  through approval-service's new `POST /approvals/:id/consume`, an atomic
  conditional UPDATE, right before it acts. A reused approval is refused with
  "has already been used" and audited. A retry after a failed action needs a new
  approval.
- **The LLM eval gate fails closed.** `eval.yml` and the `deepeval-llm-eval-suite`
  skeleton workflows used to pass when `ANTHROPIC_API_KEY` was missing, so a green
  check didn't mean anything had been evaluated. A missing key now fails the job.
  Fork PRs, which get no secrets, and repos that set the `EVAL_REQUIRED=false`
  variable skip the job instead, and it shows grey. New repos from the template
  start with `EVAL_REQUIRED=false`. This repo sets it too, because it has no key.
- **LiteLLM's ExternalSecret never synced on AWS.** `litellm-keys` used the
  shared `aws-secretsmanager` ClusterSecretStore, which authenticates as the
  Backstage IRSA role, and that role can read neither `idp-mvp/kagent` nor
  `idp-mvp/litellm`. LiteLLM still started because `bootstrap-ai.sh` writes the
  Secret imperatively first, but a key rotated in Secrets Manager never reached
  it. It now has its own SecretStore and `litellm-eso` IRSA role scoped to those
  two secrets. The Backstage role was deliberately not widened: Backstage pods
  share it, and would then have been able to read the Anthropic key.
- **Cost optimizer scale-up lifted the platform node group cap.** It restored
  `maxSize` from `node_group_max_size` rather than the effective max in
  `eks.tf`. With Karpenter on, those differ.
- **Grafana lost its state on every restart on AWS.** It ran on in-pod SQLite
  with persistence disabled, so users, UI-made dashboards and service-account
  tokens (including Backstage's `GRAFANA_TOKEN`) vanished whenever the pod was
  rescheduled. Mint `GRAFANA_TOKEN` once more after upgrading; from then on it
  persists.
- **`cleanup.sh` could not tear down prod installs with Langfuse or LiteLLM.**
  Phase 2 only lifted deletion protection on the Backstage RDS instance, so
  `terraform destroy` failed on the others. It now covers every Terraform-owned
  instance (backstage, langfuse, litellm, grafana).
- **`--profile large` could not apply.** `profiles/large.tfvars` set
  `vpc_cidr = "10.0.0.0/8"`, which `CreateVpc` rejects (AWS allows /16–/28), and
  the platform node group was capped at `max_size = 6` whenever Karpenter is on —
  below large's min (8) and desired (12), so EKS would have rejected it after the
  control plane was already up. Large now uses `10.0.0.0/16`; the Karpenter cap
  never drops below the profile's min/desired. `vpc_cidr` has a /16–/24
  validation and a precondition enforces min ≤ desired ≤ max, so both fail at
  `terraform plan` instead of mid-apply. Small and medium are unchanged.
- **Engineering Intelligence views went stale on all but one Backstage
  replica.** The Platform / AI cost / evaluation / AI readiness views live in
  process memory and only the replica holding the scheduler lock refreshed them;
  any other replica collected once on its first request and then served that
  result indefinitely. Views now re-collect on demand once they are older than
  1.5× `refreshMinutes` (concurrent requests share one collection), and those
  on-demand collections do not write trend snapshots.
- **Build and Deploy no longer fails on every `main` push after an AWS teardown.**
  `cleanup.sh` destroyed the GitHub OIDC role but left the repo's `AWS_ROLE_ARN`
  secret pointing at it, so the workflow's "secret is set" guard passed and the ECR
  push failed with "web identity token could not be validated". `bootstrap.sh` now
  sets the secret from `terraform output github_actions_role_arn` and `cleanup.sh`
  deletes it after `terraform destroy` (`sync_actions_role_secret` in `scripts/lib.sh`).
- **Single-region AWS installs no longer replicate six Secrets Manager secrets to
  us-east-1** on every `terraform apply` (and no longer fail when `aws_region` is
  us-east-1). The next apply on an existing stack deletes those replicas.
- **Crossplane claims no longer render cross-region replica resources** — every
  DynamoDB table claim was getting a us-east-1 replica by default.
- **Per-AZ NAT is on for the `medium` and `large` profiles.** It was only ever set
  by the multi-region tfvars, so every single-region install ran one NAT gateway —
  an AZ-level single point of failure for all private-subnet egress.

- **A missing ServiceMonitor CRD took down every service deploy.** The
  golden-path chart rendered `kind: ServiceMonitor` whenever `metrics.enabled`
  was set, and Helm validates every rendered object against the API server — so
  on a cluster with no prometheus-operator the *whole release* failed with
  `no matches for kind "ServiceMonitor"`. A monitoring resource took the service
  down with it. Observed on a `bootstrap-local.sh --skip-obs` cluster, where all
  seven MCP servers failed this way. The template now also checks
  `.Capabilities.APIVersions.Has "monitoring.coreos.com/v1"`; `metrics.enabled`
  remains the intent switch, and skipping the object when nothing can consume it
  loses nothing.
- **`bootstrap-ai.sh` reported success over a total deploy failure.** It warns
  per service and carries on — deliberately, so one failure cannot kill the run —
  but then printed "AI/ML Platform Bootstrap Complete" with an empty
  `services-dev`. It now summarises: a partial failure explains that the gateway
  will serve fewer tools (`failOpen`), and an all-services failure is called out
  as systemic, points at the *first* error rather than the last, and exits
  non-zero rather than claiming success.
- **Three internet-facing MCP ALBs closed.** `idp`, `qa` and `contract`
  MCP servers carried `scheme: internet-facing` with `host: ""` (match any
  hostname), no TLS and no authentication on `POST /mcp` — `idp` exposing
  `scaffold_service` and `set_user_memory`. `ingress.enabled: false` on all
  three, matching the other five.
- **`qa-mcp-server` was invisible to the reliability scorer.** Its
  `mcp_tool_calls_total` omitted the `outcome` label, so the Engineering
  Intelligence `{outcome="success"}` query and the error-rate alert both
  silently skipped it. Both AI dashboards separately queried a `status` label
  that no server has ever emitted, so those panels always read 0.
  `scripts/validate-mcp-metrics.py` now fails CI on either mistake, and
  `scripts/validate-mcp-tool-names.py` guards the tool-name uniqueness that
  `prefixMode: never` depends on.
- **NetworkPolicy allowed six MCP ports, not eight.** Ports 3008 (incident) and
  3010 (security) were never added, leaving the two ADP-phase servers outside
  the allowlist.
- **Gatekeeper installed five policies that enforced nothing.** `kubectl wait`
  returns `NotFound` immediately for a CRD that does not exist *yet*, so the
  wait raced Gatekeeper's asynchronous CRD generation and lost; under `set -e`
  that skipped the apply which actually creates the Constraints. Clusters came
  up with five ConstraintTemplates, five CRDs and **zero Constraints** — a
  violating Deployment was admitted — behind a single warning line.
- **Probes across the platform inherited the implicit 1s timeout.** Kubernetes
  defaults `timeoutSeconds` to 1 when it is omitted, and the default is never
  written in the manifest. A CPU-starved node liveness-killed a perfectly
  healthy AI Gateway this way (exit 0 / `Completed` — a probe kill, not a
  crash), which is the same failure MLflow had before efccde6. Fixed on the
  gateway and swept: `aws/backstage/deployment.yaml`,
  `aws/backstage/deployment-standby.yaml` and `kubernetes/ml-platform/ollama.yaml`
  carried six more. All 14 probes in the repo now set it explicitly, and none
  exceeds its own `periodSeconds`.

- **`mobile-device-farm` is provider-agnostic.** A `provider` parameter picks
  Firebase Test Lab, LambdaTest, BrowserStack App Automate or Sauce Labs, with the
  Firebase path unchanged as the default. Each provider uses its own native,
  supported mechanism rather than a lowest-common-denominator wrapper: `gcloud` for
  Firebase, REST upload/trigger/poll for LambdaTest and BrowserStack, and the
  `saucectl` CLI for Sauce Labs. Device matrices live per provider under
  `device-matrix/<provider>/`, except Sauce Labs whose devices belong in the
  `.sauce/config.yml` its CLI actually reads. The LambdaTest path builds the app,
  uploads the app and test binaries, triggers a build across the device matrix and
  polls it to completion, then links the build from the PR comment. A `hyperexecute`
  execution mode is available as an alternative to the device grid, adding a
  `hyperexecute.yaml` the LambdaTest CLI drives. Device matrices moved to
  `device-matrix/firebase/*.yml` and `device-matrix/lambdatest/*.json`.
- **Cloud grids across the existing suites.** `appium-mobile-suite` gains a fourth
  `deviceFarm` choice; `playwright-e2e-suite` and `visual-regression-suite` gain a
  `cloudGrid` parameter offering LambdaTest, BrowserStack or Sauce Labs. LambdaTest
  and BrowserStack connect over a Playwright CDP endpoint (each with its own
  capability shape and query parameter); Sauce Labs has no such endpoint and runs
  through `saucectl` against a generated `.sauce/config.yml`, so its Playwright
  config stays in the plain local-runner form. The `idp` CLI gains
  `--device-farm` for appium and `--cloud-grid` for the two Playwright suites,
  both validated up front and honoured by the offline `--local` generators.
- **Credential plumbing for every device farm** — `LT_*`, `BROWSERSTACK_*` and
  `SAUCE_*` — following the
  `GCP_SERVICE_ACCOUNT_KEY` pattern: `.env.example`, docker-compose, the
  `idp:repo:set-secrets` auto-inject list, and the AWS Backstage deployment. Scaffolded
  repos authenticate on first push with no manual step.

### Fixed

- **BrowserStack and Sauce Labs had no credential plumbing at all.** They were
  selectable in `appium-mobile-suite`, but nothing on the platform ever supplied
  their credentials, so a generated suite could not authenticate on first push even
  once its workflow wiring was fixed. Both now auto-inject like every other
  integration.
- **The cloud device farms in `appium-mobile-suite` had never worked.** Selecting
  BrowserStack or Sauce Labs produced a `wdio.config.ts` pointing at the vendor's hub,
  but the generated workflow unconditionally started a local Appium server and never
  exported `BROWSERSTACK_*` / `SAUCE_*`, so every run authenticated with `undefined`.
  The workflow now starts a local Appium server only for `local-emulator`, exports the
  selected vendor's credentials, and runs on pull requests as well — the weekly-cron
  restriction existed because hosted runners have no device grid, which is exactly what
  a cloud farm supplies.
- **The `add-to-existing` variant of `appium-mobile-suite` ignored the device farm
  entirely.** Its `wdio.config.ts` was a stale copy: local-emulator only, using the
  wdio 8 `Options.Testrunner` type, with no `deviceFarm` or `deviceMatrix` handling. It
  is now the same file as the standalone skeleton.
- **The documented LambdaTest path in `playwright-e2e-suite` was a no-op.** The
  commented-out `e2e-lambdatest` job ran bare `npx playwright test` with two env vars;
  Playwright reaches a remote grid through `connectOptions.wsEndpoint`, not environment
  variables, so following the docs would have silently run the suite locally. Replaced
  with real `connectOptions` wiring in `playwright.config.ts` and a job generated only
  when the grid is selected.
- **`GCP_SERVICE_ACCOUNT_KEY` never reached the Backstage container locally.** It was
  documented in `.env.example` and read by `idp:repo:set-secrets`, but missing from the
  `docker-compose.yml` environment list — Compose reads `.env` for interpolation only —
  so the action silently skipped it on every local scaffold.
- **The Firebase iOS device matrices could not have worked.** `gcloud firebase test ios
  run --device-spec` reads `iosDevices`, and the matrix files defined only
  `androidDevices`. All three tiers now carry both.

- **Terraform backend was unusable by anyone but the maintainer.** `terraform/main.tf`
  pinned the S3 backend to a specific bucket and account id. It was not a `YOUR_*`
  placeholder, so `setup.sh` never rewrote it and any other user's first
  `terraform init` failed with AccessDenied about thirty seconds into a forty-minute
  script. `terraform/global/` was worse — its bucket name had a shape nothing in the
  repo creates, so that module could never have initialised. Both now use a partial
  backend generated by `setup.sh`, which also creates the bucket and lock table.
- **Alertmanager never routed anything to the incident pipeline.** Routing stops at
  the first matching route whose `continue` is false, and false is the default; the
  critical and warning Slack routes omitted it. No alert had ever reached
  `agent-event-router`, so no incident issue had ever been created automatically, and
  the SLO routes below were unreachable too.
- **The scaffolder was dead on AWS.** Datadog APM set `NODE_OPTIONS` on the
  deployment, which *replaces* the image's `ENV` rather than appending, dropping the
  `--no-node-snapshot` the scaffolder backend requires on Node 20+.
- **Guest auth was enabled in the production AWS config**, beneath a comment reading
  "DEMO ONLY — not committed". It was committed, so every adopter got anonymous read
  access to their whole catalog over plain HTTP.
- **Re-running `bootstrap.sh` clobbered a live cluster's config.** Applying the repo
  file verbatim reset the ALB URLs (including `app.baseUrl`, breaking sign-in), and
  flipped the AI stack back to disabled while it was still installed and running.
- The DR failover Workflow and its RBAC targeted namespace `argo`; the controller
  installs into `argo-workflows`, and nothing in the repo creates `argo`.
- Entity tabs rendered for every Component regardless of type, so mobile SDKs,
  Terraform modules and test suites all showed Kubernetes, DORA, on-call and SLO tabs
  full of empty states.
- 71 template files hardcoded `*.idp.local`, so services scaffolded on AWS received
  catalog, runbook and README links that only resolve on a laptop.
- Scaffolder templates asked for an AWS IAM role ARN even when Local was selected, and
  wrote an empty `AWS_ROLE_ARN` secret into locally-scaffolded repos.
- CI reported green on paths that ran no jobs: `agent-event-router` and
  `approval-service` matched no filter despite having full test suites, and five
  CRD-backed directories were never validated.

### Added

- Incident management: durable GitHub-issue-backed records surviving a router restart,
  one P1/P2/P3 vocabulary replacing four, PagerDuty correlation, automatic postmortem
  drafts consuming the `incident:needs-postmortem` label, and an Incidents page and
  entity tab in Backstage.
- Progressive delivery: `blueGreen` alongside `canary`, per-service analysis
  thresholds that actually reach the chart, and a `values.schema.json` that rejects an
  invalid strategy at lint time.
- Argo Workflows ML training and LLM evaluation pipelines, with a Job fallback when the
  CRD is absent.
- `idp:platform-urls` scaffolder action, so generated links target the cluster the
  service actually runs on.
- Demo-data fallbacks for the Datadog and Langfuse entity tabs, shaped like the real
  API responses and labelled as demo.
- ADRs for [batch orchestration](docs/design/adr-0001-batch-orchestration.md),
  [delivery](docs/design/adr-0002-delivery-model.md),
  [incident management](docs/design/adr-0003-incident-management.md) and
  [identity](docs/design/adr-0004-identity-and-access.md).
- `docs/aws-install-failure-modes.md`, and a published per-component AWS cost table —
  measured, not estimated, and roughly 3× the previously quoted figure.

### Changed

- **The AI/ML stack is opt-in on AWS** (`--with-ai` / `--adp`), matching local.
  `enable_ai` and `enable_langfuse` gate the infrastructure too, so skipping it is a
  real cost saving rather than only skipping workloads — previously `--skip-ai` still
  provisioned a second RDS instance and two S3 buckets.

### Changed

- Removed `docs/roadmap.md`. The [GitHub Project board](https://github.com/users/moatazeldebsy/projects/5) is now the single source of truth for roadmap status — the static doc and the board had drifted out of sync in both directions and could no longer be trusted together. README and docs cross-references updated to point at the Project instead.

---

## [0.5.0] — 2026-06-16

### Added

#### V2 Multi-Region Architecture — now on `main` (opt-in)

Active-standby multi-region topology: **eu-central-1 (primary)** + **us-east-1 (standby)**.
Merged from `feat/v2-multi-region`. Single-region local (Kind) and single-region AWS deployments are fully unaffected — multi-region is opt-in via `./scripts/bootstrap-multiregion.sh`.

**Phase 1 — Foundation**
- `terraform/global/` — Route 53 hosted zones, Global Accelerator, CloudFront distribution, ECR replication, Transit Gateway, KMS multi-region CMKs, Secrets Manager CRR
- ArgoCD hub-spoke ApplicationSet matrix generator (eu-central-1 hub → both clusters)
- Route 53 latency-based routing + health-check failover

**Phase 2 — Data Replication**
- Aurora Global Database (primary writer eu-central-1, read replica us-east-1, RPO < 1 s)
- DynamoDB Global Tables V2 across both regions
- S3 CRR for all team buckets + S3 Multi-Region Access Points

**Phase 3 — Traffic & Resilience**
- AWS Global Accelerator in front of regional ALBs (sub-30 s failover, no DNS TTL lag)
- CloudFront distribution with WAF + Shield Advanced + origin failover
- Argo Rollouts progressive delivery: eu-central-1 → health gate → us-east-1 (sync-wave)
- DR runbook (`docs/runbooks/dr-region-failover.md`) — Aurora promote → Crossplane ProviderConfig flip → ArgoCD sync

**Phase 4 — Observability & Security**
- Thanos sidecar per Prometheus + S3 object storage + global Thanos Query layer
- Security Hub aggregator (eu-central-1 aggregates findings from us-east-1)
- GuardDuty enabled in both regions
- CloudTrail organization trail → S3 CRR for immutable audit logs
- Backstage multi-cluster Kubernetes plugin (both clusters in entity page)

**Phase 5 — Platform Wiring**
- Platform S3 buckets + Transit Gateway inter-region peering
- Failover IRSA roles + Crossplane ProviderConfig per region
- `scripts/bootstrap-multiregion.sh` — full multi-region setup script
- `scripts/setup-v2-multiregion.sh` — post-deploy failover wiring script

**Phase 6 — Karpenter + Backstage HA**
- Karpenter spot-aware node autoscaling (EC2NodeClass + NodePool per region)
- Backstage warm-standby DB wiring (Aurora Global read replica in us-east-1)

**New Crossplane XRDs**
- `XECRReplicationRule` / `ECRReplicationRule` — account-level ECR cross-region replication
- `XRoute53HealthCheck` / `Route53HealthCheck` — Route 53 health check + DNS failover record
- `XGlobalAcceleratorEndpointGroup` / `GlobalAcceleratorEndpointGroup` — GA endpoint group per region (supports `trafficDialPercentage: 0` for warm standby)

**Crossplane XRD extensions (existing XRDs)**
- `XS3Bucket` — added `crossRegionReplication`, `replicaRegion`, `multiRegionAccessPoint`
- `XRDSInstance` — added `globalDatabase`, `replicaRegion`, `globalWriteForwarding`
- `XDynamoTable` — added `globalTable`, `replicaRegions[]`
- `XKafkaTopic` — added `crossRegionReplication`, `replicaRegion`

**New Backstage V2 Templates**
- `aurora-global-cluster` — provision Aurora Global Database via Terraform PR
- `dynamodb-global-table` — provision DynamoDB Global Table via Crossplane claim
- `s3-multiregion-access-point` — provision S3 MRAP + CRR via Crossplane claim
- `eks-multi-region` — scaffold ArgoCD ApplicationSet for hub-spoke multi-region deployment

### Fixed

#### Security — Dependabot alerts (0 open)
- Resolved all 31 open Dependabot alerts via PRs #65–68, #59, #61–64, #72, #74:
  - Bumped `esbuild` ≥ 0.28.1 across all services (cost/idp/qa/contract/github/argocd/agent-event-router MCP servers and `backstage/app`)
  - Bumped `react-router` ≥ 6.30.4, `@grpc/grpc-js` ≥ 1.14.4, `shell-quote` ≥ 1.8.4, `hono` (idp/qa MCP servers)
  - Bumped transitive deps via yarn `resolutions` / npm `overrides`: `tar`, `form-data`, `protobufjs`, `dompurify`, `js-yaml`, `@babel/core`, `launch-editor`, `markdown-it`

#### Local bootstrap (`bootstrap-local.sh`)
- **Pushgateway admin wipe**: corrected HTTP method from `DELETE` to `PUT` — eliminates the spurious pod restart on every fresh install
- **QA metrics seed race condition**: added ingress readiness retry loop (15 × 2 s) after Pushgateway restart before calling `seed-qa-metrics.sh`
- **`monitoring` namespace PodSecurity**: changed `enforce` level from `baseline` to `privileged` — `prometheus-node-exporter` (requires `hostNetwork`/`hostPort`) and `promtail` (requires `hostPath`) were being blocked from re-creation under the previous policy

#### KAgent — contract-mcp-server RemoteMCPServer registration
- `scripts/bootstrap-ai.sh` now applies `kubernetes/kagent/contract-toolserver.yaml` on every install — fixes `idp-assistant` and `platform-assistant` agents reporting `Accepted: False` / `Ready: Unknown` because the `contract-mcp-server` RemoteMCPServer they reference was never registered

### Changed
- `README.md`, `docs/multi-region.md`, `docs/roadmap.md` — removed stale `feat/v2-multi-region` branch references; updated opt-in instructions to point to `bootstrap-multiregion.sh`

---

## [0.4.0] — 2026-06-05

### Added

#### Team isolation & multi-tenancy (scales to 25+ teams)
- **Per-team ArgoCD ApplicationSet** — each team namespace now scaffolds an `applicationset.yaml` that scans `teams/<teamName>/services/*`; isolated from the global `services/*` ApplicationSet to prevent cross-team sync interference. Path convention: legacy/platform services stay under `services/`, team-owned services go under `teams/<teamName>/services/`.
- **Per-team SecretStore** — `team-namespace` scaffold generates a namespace-scoped `SecretStore` + IRSA `ServiceAccount`; secrets are scoped to `/<teamName>/*` in AWS Secrets Manager. `terraform/iam-team-secret-store.tf` provisions per-team IAM roles.
- **Per-team Grafana folder** — scaffold creates a `monitoring`-namespace ConfigMap labeled `grafana_folder: "Team — <name>"`, picked up by the Grafana sidecar to provision an isolated dashboard folder per team.
- **services-dev / staging / prod ResourceQuota + LimitRange** — `kubernetes/namespaces/services-quota.yaml`; prevents runaway pods in shared namespaces before teams migrate to team-* namespaces.

#### Crossplane cost governance
- **Kyverno team label injection** — `kubernetes/policies/kyverno/crossplane-team-label-policy.yaml`: mutate policy auto-injects `idp:team` on all Crossplane claims in `team-*` namespaces; validate policy blocks claims with no `owner` or `costCenter`.
- **`team` field on all XRDs** — S3Bucket, RDSInstance, DynamoTable, SQSQueue, KafkaTopic XRDs and compositions updated to propagate `idp:team` AWS tag (Kafka uses K8s labels as MSK topics don't support AWS resource tags).
- **Kyverno install** — `bootstrap-local.sh` (Step 9b) and `bootstrap.sh` (Phase 3.8) now install Kyverno 3.2.7 and apply team policies automatically.

#### GitHub App (replaces GH_PAT)
- **`auto-merge-onboarding.yml`** — uses `actions/create-github-app-token@v2` to generate a short-lived token from `APP_ID` + `APP_PRIVATE_KEY` secrets; falls back to `GH_PAT` for backward compatibility.
- **`app-config.aws.yaml`** — added `integrations.github.apps` block; Backstage uses the App for all catalog fetching and scaffolding API calls (higher rate limits, no rotation needed).
- Works on personal GitHub accounts and organisations.

#### DORA metrics team dimension
- `dora-exporter.py` — all Prometheus metrics now carry a `team=` label; team derived from `TEAM_MAP` env var (JSON map) or `team:<name>` GitHub repo topic.
- CloudWatch dimensions include `{"Name": "Team", "Value": "<team>"}` on every metric.
- `aws/observability/dora/dora-cronjob.yaml` — `TEAM_MAP` wired from Secrets Manager (optional key).
- `local/observability/dora/dora-cronjob.yaml` — commented-out `TEAM_MAP` ConfigMap example.

#### Catalog consolidation
- `backstage/catalog/all-templates.yaml` — single Location file indexing all 49 templates by tier (blessed / advanced). `app-config.aws.yaml` reduced from 49 URL entries to 1. Adding a template now requires one line in `all-templates.yaml` only.

#### Template versioning & curation
- All 50 `template.yaml` files tagged `v1`. Core service + platform templates tagged `blessed`; everything else tagged `advanced`. Teams can filter in Backstage by tier.

#### Backstage permission framework
- `app-config.aws.yaml` — `permission.enabled: true` added with inline scaffold instructions for the backend policy plugin (blocks unauthenticated scaffolder access by default).

### Changed
- `bootstrap-local.sh` and `bootstrap.sh` — apply `kubernetes/namespaces/services-quota.yaml` during Phase 3 / Step 3.
- `bootstrap.sh` Phase 3.7 — Secrets Manager population now includes `GITHUB_APP_*` and `TEAM_MAP` keys.
- `terraform/terraform.tfvars.example` — documents the new `team_eso_roles` variable.
- `local/.env.example` and `local/backstage/.env.example` — document GitHub App credentials and `TEAM_MAP`.
- Global ApplicationSets (`aws/argocd/app-of-apps.yaml`, `local/argocd/app-of-apps-local.yaml`) — added path convention comments to prevent team dirs being accidentally scanned.
- `observability/grafana/grafana-helm-values.yaml` — sidecar enabled (`searchNamespace: ALL`, `folderAnnotation: grafana_folder`).

---

## [0.3.0] — 2026-06-03

### Added

#### Mobile golden-path platform (7 templates + testing + scorecard)
- **`android-app`** — Kotlin + Jetpack Compose golden-path template; GitHub Actions CI (lint → test → build APK); Fastlane `Fastfile` (`test`, `build_debug`, `build_release`, `distribute`); SonarCloud + Snyk; configurable `minSdkVersion`; optional Firebase Crashlytics.
- **`ios-app`** — Swift + SwiftUI golden-path template; Xcode CI (SwiftLint → unit tests → archive); Fastlane lanes; SonarCloud + Snyk; configurable minimum iOS version (15.0–17.0); optional Firebase Crashlytics.
- **`flutter-app`** — Dart multi-platform template (Android / iOS / Web); optional Flutter Web K8s deploy (Dockerfile + `helm-values-local.yaml`); GitHub Actions CI; Firebase integration optional.
- **`mobile-sdk`** — Shared SDK library scaffold for Android (Kotlin / GitHub Packages), iOS (Swift Package Manager), Flutter (pub.dev), or Kotlin Multiplatform; publish workflow on version-tagged releases.
- **`mobile-code-signing`** — Automated code signing add-on: Fastlane Match (S3) for iOS; keystore + AWS Secrets Manager for Android. Opens a PR on the target repo.
- **`mobile-app-store-deploy`** — Fastlane `deliver` (App Store) and `supply` (Google Play) release pipeline; `workflow_dispatch` + `release/**` triggers; version bump step.
- **`mobile-device-farm`** — Firebase TestLab add-on with configurable device matrix (low=1, medium=3, high=5 devices); `gcloud firebase test` integration; results to GCS.
- **`flutter-integration-test-suite`** — Flutter integration test scaffold; local emulator or Firebase TestLab mode; opens a PR on the target Flutter app repo.
- **5 mobile Tech Insights checks** — `has-min-sdk-version` (≥24 Android / ≥16.0 iOS), `has-crashlytics-enabled`, `has-accessibility-tests`, `has-app-size-budget`, `has-code-signing`; pushed to Prometheus + visible in Grafana QA dashboard.
- **Tech Radar** — 6 new entries: Kotlin (ADOPT), Swift/SwiftUI (ADOPT), Flutter/Dart (TRIAL), Fastlane (ADOPT), Firebase TestLab (TRIAL), AWS Device Farm (ASSESS).
- **Documentation** — `docs/mobile-platform.md` (full template reference), `backstage/catalog/docs/mobile-developer-guide.md` extended with iOS, code-signing, device-farm, and SDK sections.

#### DORA entity tab + enhanced FinOps cost overview
- **DORA tab** — Available at `/catalog/default/component/<name>/dora` on every Component entity. Four stat cards (Deploy Frequency, Lead Time, Change Failure Rate, MTTR) with Elite/High/Medium/Low performance band badges and 7-day SVG sparklines. Queries Prometheus via `/api/proxy/prometheus`; falls back to demo data with yellow banner when Prometheus is unreachable.
- **FinOps cost overview (enhanced)** — Date-range selector (24 h / 7 d / 30 d); breakdown by namespace, team, or container; stacked bar chart per time bucket (SVG); cost table with PV cost column, efficiency % badge (green ≥ 80%, amber, red), per-row mini stacked bar, and totals row.
- Both implemented in `backstage/app/packages/app/src/extensions.tsx`; Prometheus proxy added to `backstage/app-config.local.yaml`.
- **Documentation** — `docs/dora-finops.md`.

#### `recover-docker-restart.sh` — post-Docker-restart Kind recovery
- Patches `kubelet.conf` with the new API server IP, restarts `kindnet`/`kube-proxy`, replaces `ingress-nginx` pods, fixes Grafana PVC permissions (`chmod 700`), patches Prometheus operator liveness probe, restarts Backstage Docker Compose, and smoke-tests all 9 service URLs.
- Flags: `--skip-backstage`, `--dry-run`.
- **Documentation** — `docs/docker-recovery.md`.

### Changed

#### Template annotation standardisation (20 templates)
- All 15 test-suite templates, 3 AI/ML templates, and `terraform-module` updated to include optional `spec.owner` parameters and `catalog-info.yaml` annotations for: `grafana/alert-label-selector`, `pagerduty.com/service-id`, `idp.io/quality-gates: "coverage"`, `jira/project-key`, `sonarcloud.io/project-key`, `snyk.io/org-name`.
- An optional **Integrations** step added to test-suite templates prompting for PagerDuty service ID and Jira project key.

### Security

#### Production Backstage hardening (commit `e4e00dc`)
- **Guest auth removed** — `backstage/app-config.aws.yaml` no longer includes the `dangerouslyAllowOutsideDevelopment` guest provider; production requires GitHub OAuth.
- **Session secret from Secrets Manager** — `AUTH_SESSION_SECRET` injected via External Secrets Operator; no static fallback value.
- **TLS cert validation enabled** — `rejectUnauthorized: true` for the PostgreSQL connection in `kubernetes/backstage/configmap.yaml`.
- **No hardcoded AWS Account ID** — `aws/backstage/deployment.yaml` uses `${AWS_ACCOUNT_ID}` and `${AWS_REGION}` placeholders.
- Changes mirrored in `kubernetes/backstage/configmap.yaml`.

#### Dependabot: dompurify + tmp (commit `2536282`)
- `dompurify` pinned to `^3.2.5` (XSS fix); `tmp` to `^0.2.3` in `backstage/app/package.json` resolutions.
- `yarn.lock` regenerated.

### Fixed

#### Local/AWS parity
- **Prometheus proxy path** — `app-config.aws.yaml` and `kubernetes/backstage/configmap.yaml` had `/prometheus/api` as the proxy key. The DORA tab frontend requests `/api/proxy/prometheus/api/v1/query`, so Backstage was forwarding `/v1/query` to Prometheus instead of `/api/v1/query`, causing a 404 on AWS only. Renamed to `/prometheus` and added `pathRewrite: '^/api/proxy/prometheus': ''` in both files.
- **flutter-app missing `awsRoleArn` parameter** — The `set-repo-secrets` step referenced `${{ parameters.awsRoleArn }}` but the parameter was never declared. Any user who enabled Flutter Web deploy targeting AWS would hit a silent scaffold crash. Added `awsRoleArn` to the Deployment Target parameters section and wired it into `fetch:template` values.

#### CLI
- **`flutter-integration` and `deepeval` types silently rejected** — Both were missing from `templateRef` in `cli/cmd/idp/testsuite.go`; `idp scaffold test-suite --type flutter-integration` returned "unknown --type" error. Added both mappings.
- **API-only types gave generic error on `--local`** — `unit`, `component`, `iac`, `flutter-integration`, `deepeval` now return a clear actionable message instead of "unknown test suite type".
- **`cli-install` ldflags missing** — `make cli-install` always produced `idp --version` → `dev`. Added the same `-ldflags "-X main.version=..."` used by `cli-build`.

---

## [0.2.0] — 2026-05-31

### Added

#### Crossplane alongside Terraform (per-service AWS provisioning)
- **`terraform/iam-crossplane.tf`** — IRSA role assumed by Crossplane's upbound AWS providers (`StringLike` on `system:serviceaccount:crossplane-system:provider-aws-*`), with AWS-managed `*FullAccess` policies attached for S3, RDS, MSK, DynamoDB, SQS plus a tagging policy. New TF output `crossplane_aws_role_arn`.
- **`kubernetes/crossplane/`** — in-cluster Crossplane stack:
  - `providers/` — `provider-aws-{s3,rds,kafka,dynamodb,sqs}` pinned to v1.18.0, shared `DeploymentRuntimeConfig` for IRSA annotation, default `ProviderConfig` with `source: IRSA`.
  - `compositions/` — XRDs + Compositions for `XS3Bucket`, `XRDSInstance`, `XKafkaTopic`, `XDynamoTable`, `XSQSQueue`. Opinionated defaults: encryption on, public-access blocked, PITR on, `idp:provisioner/owner/cost-center` tags.
  - Reference `example-claim.yaml` per resource for hand-rolled testing.
- **`kubernetes/argocd/crossplane.yaml`** — three ArgoCD Applications ordered by sync-wave: core Helm chart (-10), providers (-5), compositions (0).
- **`scripts/bootstrap.sh` Phase 4.6a** — substitutes the TF-output IRSA role ARN into `deployment-runtime-config.yaml` and hands the stack to ArgoCD. Skips gracefully if TF state isn't present.
- **Backstage scaffolder templates** (parallel to existing TF-PR templates):
  - `s3-bucket-crossplane`, `rds-database-crossplane`, `kafka-topic-crossplane`
  - `dynamodb-table-crossplane`, `sqs-queue-crossplane` (no TF equivalent; new resource types)
  - Each opens a PR adding a single Claim YAML at `services/<ownerService>/claims/<name>.yaml`; ArgoCD's existing `idp-services` ApplicationSet picks them up automatically.
- **Documentation** — `docs/crossplane.md` (end-to-end flow + bootstrap), `docs/crossplane-vs-terraform.md` (decision matrix and tool-boundary rationale), `CLAUDE.md` architecture section, `README.md` infrastructure summary, `docs/architecture.md` IaC subsection + component inventory, `docs/golden-path.md` template list, `docs/getting-started.md` verification steps, `docs/readiness-checklist.md` Crossplane checks.

#### Shift-Left Quality Engineering programme
- **Skeleton CI hardening** — `nodejs-service`, `go-service`, `python-service`, and `react-frontend` templates now ship with a parallel `quality` job (lint + type-check, dependency vuln scan via `govulncheck`/`npm audit`/`pip-audit`, and Trivy filesystem scan for CVEs + secrets + misconfig), a 70% coverage threshold gate on the `test` job, JUnit + coverage artifact upload (7-day retention), and a `publish` job that requires both gates to pass.
- **Scorecard expansion (v0.2.0)** — `idpTechInsights.ts` retires the 6-check scorecard for an 11-check Bronze/Silver/Gold tier model. New facts: `has-coverage-gate`, `has-static-analysis`, `has-vuln-scan`, `has-contract-tests`, `has-e2e-tests`. Driven by the new `idp.io/quality-gates` annotation on every language skeleton's `catalog-info.yaml`.
- **Per-tier exporter metrics** — `observability/tech-insights-exporter/exporter.py` now publishes `idp_scorecard_tier_{bronze,silver,gold}` (nested) and `idp_scorecard_check_passed{check}` to Pushgateway + CloudWatch.
- **Flaky-test exporter** — `observability/flaky-test-exporter/` is a new K8s CronJob that pulls the last 10 GitHub Actions workflow runs per service repo, parses JUnit XML from the `test-results` artifact, and classifies tests as flaky (`passes > 0 AND fails > 0`). Publishes `idp_test_flaky_count`, `idp_test_flakiness_ratio`, `idp_test_pass_total`, `idp_test_fail_total` to Pushgateway / CloudWatch. Wired into both `bootstrap-local.sh` (Step 11a) and `bootstrap.sh` (Phase 4.4a2).
- **QA Grafana dashboard panels** — three new panels in `observability/grafana/dashboards/qa/qa-metrics.json`: flaky-test stat, top-15 flaky-test table, pass/fail stacked timeseries.
- **Programme documentation** — `docs/shift-left.md` (programme overview, tier model, adoption playbook, gates reference, success metrics), `docs/shift-left-pilot-kickoff.md` (one-page team brief, 2-hour kickoff agenda, 4-week cadence, week-4 retro format), and `docs/shift-left-demo-cheatsheet.md` (4-beat presenter script with template-to-stage Q&A map and live-failure recovery moves).
- **Pyramid-completion test-suite templates** — three new scaffolder templates closing previously-implicit pyramid layers, all "add-to-existing repo" (open a PR):
  - `unit-test-suite` — language-aware (Go / Node-Vitest / Python-pytest) with a configurable coverage gate (default 70%) and JUnit output for the flaky-test exporter. For brownfield repos that aren't using the platform's language skeletons.
  - `component-test-suite` — service-under-test as a black box with external HTTP dependencies stubbed by a WireMock sidecar in CI. Faster than `testcontainers-suite`, more realistic than unit tests.
  - `iac-test-suite` — `terraform fmt`/`validate` + tflint + Checkov (with SARIF upload to GitHub Security tab) + optional Terratest (real `terraform apply` against ephemeral AWS resources, OIDC-gated).
- **CLI parity** — `idp scaffold test-suite --type` now accepts `unit`, `component`, and `iac` (Backstage API mode; `--local` not yet supported for these three).

### Security

#### Dependabot remediation — 90 of 91 alerts fixed (May 2026)
- Bumped Backstage core to **v1.50.4** via `yarn backstage-cli versions:bump` (104+ `@backstage/*` packages and transitives).
- Bumped `@backstage/plugin-scaffolder-node` `^0.9.0` → `^0.13.2`.
- Added 27 yarn `resolutions` to pin patched versions of `axios`, `tar`, `undici`, `minimatch`, `protobufjs`, `jsonpath-plus`, `form-data`, `lodash`, `koa`, `dompurify`, `postcss`, `fast-uri`, `uuid`, `@octokit/*`, `qs`, `cookie`, `fast-xml-parser` (`^5.7.0`), `@tootallnate/once` (`^3.0.1`), and others.
- **Replaced abandoned `vm2`** with a local shim at `backstage/app/vm2-shim/` (thin wrapper over Node's built-in `vm` module). Pulled in transitively via `typescript-json-schema` ← `@backstage/config-loader`; no upstream fix existed.
- `services/idp-mcp-server`: `hono` → 4.12.19, `ip-address` → 10.2.0.
- `react-frontend` scaffold: `vite` `^5.4.0` → `^6.4.2`.
- Dismissed `elliptic` (no upstream fix) and `request` (deprecated, not used).
- See `docs/security.md` for the full posture write-up.

### Changed
- `.github/dependabot.yml`: disabled automated version-update PRs (`open-pull-requests-limit: 0` for npm and Docker). Two prior auto-bumps (`uuid` v9→v10, `scaffolder-node` `/alpha` move) broke working configs. Security alerts still surface.

### Fixed

#### First-install / local-setup stabilisation (commit `1bde323`)
- **Backstage**: imported `scaffolderActionsExtensionPoint` from `@backstage/plugin-scaffolder-node` main package (was `/alpha`, undefined) — the crash had blocked the catalog refresh loop and left `final_entities` at 0 on first install.
- **Backstage**: registered `@backstage/plugin-notifications-backend` in `packages/backend/src/index.ts` (was installed but never `backend.add()`-ed, causing 404 on `/api/notifications`).
- **Backstage**: yarn patch for `@material-table/core` v3 — rewrites `_uuid["default"].v4()` to `(_uuid["default"] || _uuid).v4()` so the catalog, api-docs, and techdocs pages don't crash on `uuid` v10.
- **Backstage**: swapped the Backstage `Table` for `@material-ui/core` `Table` on the FinOps page (same uuid-default issue).
- **Backstage**: added `dangerouslyDisableDefaultAuthPolicy: true` to `app-config.local.yaml` to prevent a 401 flash before guest sign-in completes (Backstage v1.29+).
- **Backstage**: disabled standalone `/kubernetes` and `/catalog-graph` pages (both crash with "Entity context is not available"); entity-tab versions still work. Re-added `page:catalog` at `/` so the root is not a 404.
- **idp-mcp-server**: implemented the `get_template_params` tool that was referenced in `idp-agent.yaml` `toolNames` but never implemented (caused "No description available" in the KAgent UI).
- **`scripts/setup.sh`**: replaced `xargs -I{} _sed` with a `while`-read loop — `xargs` spawns subprocesses that can't see shell functions, so `moatazeldebsy` was never replaced in `local/argocd/app-of-apps-local.yaml`. Also narrowed the find scope from 258k files (including `node_modules`) to 542 targeted files.
- **`scripts/bootstrap-local.sh`**: same `xargs`/`_sed` fix in `_apply_personalization`; also uninstall the stray `hello-service` from the `services` namespace after the ArgoCD ApplicationSet is applied so the nginx admission webhook stops rejecting the `services-dev` ingress.
- **`scripts/bootstrap-ai.sh`**: fall back to direct Helm for `idp-mcp-server` and `qa-mcp-server` when the ArgoCD app doesn't exist yet (first-time install before app-of-apps runs).
- **Grafana**: bumped memory limit 256Mi → 512Mi (request 128Mi → 256Mi) — pod was OOMKilled at ~326Mi on dashboard load. Added `proxy-next-upstream: http_503` and relaxed readiness/liveness probes (`failureThreshold` 3 → 10, `timeoutSeconds` 1 → 5).

#### Docker & CI
- `backstage/Dockerfile`: copy `vm2-shim/` **before** `yarn workspaces focus` so the focus step resolves the local shim instead of trying to fetch abandoned `vm2` (commit `b98c924`).
- `.github/workflows/ci.yml`: suppress the harmless `protobufjs` dynamic-require warning that was failing the Backstage build under stricter Node settings (commit `dd4cd3b`).

#### AWS bootstrap
- `scripts/bootstrap.sh`: added the missing `fi` for the `SKIP_POLICIES` conditional opened at Phase 3.8. Without it the script failed `bash -n` and every phase after OPA install ran inside the conditional — meaning `--skip-policies` silently turned the entire AWS bootstrap into a no-op past Phase 3.7.
- `scripts/bootstrap.sh`: dropped redundant host-side `yarn install --frozen-lockfile && yarn build:backend` from Phase 5.5 — the multi-stage `backstage/Dockerfile` does this inside the builder image.
- `kubernetes/argocd/app-of-apps.yaml` + 10 other files: rewrote stale `backstage-idp-starter` repo URL to `backstage-platform-template` so the AWS ArgoCD ApplicationSet can actually clone the repo.
- `services/contract-mcp-server/helm-values-dev.yaml`: new — unblocks the AWS deployment loop in `bootstrap-ai.sh:448`, which already iterates `contract-mcp-server` but had no values file to substitute the ECR placeholder into.
- `observability/prometheus-stack-values-aws.yaml`: bumped Grafana to `replicas: 2`, disabled persistence (gp2 is RWO; can't share PVC), added lenient probes and ALB health-check config so dashboard reload no longer surfaces 503s.

#### Runbooks
- Added `docs/runbooks/kind-node-ip-mismatch.md` (commit `aaeee62`) — recovery procedure for the Docker/Rancher-crash failure mode where the Kind node IP drifts and `*.idp.local` stops resolving.

### Added

#### Contract Testing with MCP — Self-Describing, Self-Testing APIs

- `services/contract-mcp-server/` — TypeScript MCP server (port 3003) with 9 tools:
  - `fetch_service_contract` — pull `/openapi.json` from a live service and auto-register (self-describing pattern)
  - `auto_discover_contracts` — scan an entire Kubernetes namespace, register every service that exposes a spec (one call makes the platform self-describing)
  - `register_contract` — manually push an OpenAPI 3.x spec (JSON or YAML)
  - `get_contract` / `list_contracts` — retrieve stored contracts
  - `generate_contract_tests` — produce Pact V3 JSON + TypeScript test code from a provider spec
  - `validate_compatibility` — check if a provider satisfies all consumer-expected paths
  - `detect_breaking_changes` — diff two spec versions; surfaces removed paths, methods, and new required params
  - `get_compatibility_report` — full consumer/provider compatibility matrix for a service
- `kubernetes/kagent/contract-toolserver.yaml` — KAgent `RemoteMCPServer` pointing to the contract-mcp-server in-cluster endpoint
- `kubernetes/kagent/contract-agent.yaml` — KAgent `contract-assistant` Agent with all 9 contract tools plus `catalog_search` and `list_deployments` from idp-mcp-server
- `backstage/catalog/templates/contract-testing-suite/` — Backstage scaffolder template (new-repo and add-to-existing modes) that generates: consumer contract spec (`contract/openapi.yaml`), Pact V3 consumer tests, CI workflow with auto-registration, and catalog entity
- `backstage/catalog/services/contract-mcp-server/catalog-info.yaml` — Backstage catalog entity for the contract-mcp-server component
- `helm/service-template/templates/contract-hook-job.yaml` + `contractCheck` values — opt-in ArgoCD PostSync (auto-describe + compatibility report after every deploy) and PreSync (break deploy if breaking changes detected) hooks for any service using the golden-path Helm chart
- `services/hello-service/src/main.go` — added `GET /openapi.json` handler so hello-service is self-describing out of the box; returns live OpenAPI 3.0 spec including the running binary version
- `docs/contract-testing.md` — full how-to guide: making services self-describing, agent prompts, Helm hook configuration, MCP tool reference, troubleshooting
- `local/hosts-append.txt` and `local/backstage/docker-compose.yml` — added `contract-mcp-server.idp.local` hostname and extra_hosts entry
- `backstage/app-config.local.yaml` — added `/contract-mcp` Backstage proxy endpoint
- `.github/workflows/ci.yml` — added `contract-mcp-server-build` job (TypeScript compile on every PR touching `services/contract-mcp-server/`)



#### Local ↔ AWS environment parity (gap-fix)
- `kubernetes/external-secrets/cluster-secret-store.yaml` — ClusterSecretStore backed by AWS Secrets Manager; required by all ExternalSecrets in the repo. ESO ServiceAccount is annotated with the Backstage IRSA role ARN at deploy time.
- `observability/prometheus-stack-values-aws.yaml` — kube-prometheus-stack Helm values for AWS (ALB ingress, gp2 storage, 15-day retention, CloudWatch datasource, Grafana IRSA annotation, all three dashboard ConfigMap providers).

### Fixed
- `scripts/bootstrap.sh`: replaced standalone Grafana install (Phase 4) with `kube-prometheus-stack` so AWS now has Prometheus + AlertManager + Grafana at parity with local.
- `scripts/bootstrap.sh`: added Prometheus Pushgateway Helm install (Phase 4a) — both `apply-catalog-exporter.sh` and `seed-qa-metrics.sh` now work on AWS.
- `scripts/bootstrap.sh`: added OpenCost Helm install (Phase 4b) via `opencost/opencost` chart — was previously only applying a namespace manifest.
- `scripts/bootstrap.sh`: added Phase 3.6a to create ClusterSecretStore and annotate the ESO ServiceAccount with the Backstage IRSA role ARN immediately after ESO Helm install.
- `scripts/bootstrap.sh`: added `require-cost-tags.yaml` to both OPA policy apply passes (Phase 3.8) — was missing from AWS but present in local bootstrap.
- `scripts/bootstrap.sh`: replaced two `sleep 30` waits in Phase 3.8 with `kubectl wait crd ... --for=condition=Established --timeout=120s` for all five Gatekeeper ConstraintTemplate CRDs.
- `scripts/bootstrap.sh`: added Phase 4.4 to deploy tech-insights-exporter CronJob (ConfigMap + CronJob) — was never deployed on AWS despite the manifest existing.
- `scripts/bootstrap-local.sh`: added Step 11 to deploy tech-insights-exporter CronJob — was never deployed locally despite the manifest existing.
- `scripts/apply-catalog-exporter.sh`: corrected Backstage in-cluster URL from `http://backstage.default.svc.cluster.local:7007` to `http://backstage.backstage.svc.cluster.local:7007` (Backstage Service lives in the `backstage` namespace, not `default`).

#### QA Platform — 13 golden-path testing scaffold templates
- `playwright-e2e-suite` — Playwright TypeScript E2E with LambdaTest cloud option and HTML report upload
- `k6-performance-suite` — k6 smoke/load/stress scenarios with configurable VUs, duration, p95 threshold, and Prometheus Pushgateway push
- `pact-contract-suite` — Pact consumer-driven contracts with PactFlow broker publishing and provider verification CI
- `newman-api-suite` — Postman/Newman API test collections with JUnit + HTMLextra reporting
- `zap-dast-suite` — OWASP ZAP dynamic security scanning (baseline / full / API modes) with weekly schedule and false-positive suppression
- `datadog-synthetic-suite` — Datadog API and browser synthetics via `@datadog/datadog-ci`, multi-region, live and paused test definitions
- `visual-regression-suite` — Playwright screenshot pixel-diff with configurable threshold; diff artifacts uploaded on failure
- `accessibility-suite` — axe-core + Playwright enforcing WCAG 2.0/2.1 A / AA / AAA
- `bdd-cucumber-suite` — Cucumber.js Gherkin feature files with TypeScript step definitions and JUnit reporting
- `appium-mobile-suite` — Appium 2 + WebdriverIO for iOS and Android with configurable platform
- `chaos-mesh-suite` — Chaos Mesh pod failure, network latency, CPU stress, and memory stress experiments; manual trigger + weekly schedule
- `mutation-testing-suite` — Stryker mutation testing with configurable score threshold, per-test coverage analysis, HTML + JSON reports; weekly CI schedule
- `testcontainers-suite` — Testcontainers integration tests spinning up real Postgres, Redis, Kafka, etc. in CI with no mocks

#### CLI golden path for QA
- `scripts/create-test-suite.sh` — Mirrors all 13 Backstage QA templates from the terminal; supports all type-specific flags (`--vus`, `--duration`, `--wcag`, `--scan-type`, `--score`, `--containers`, etc.); generates files in `test-suites/<name>/`, writes `catalog-info.yaml`, and commits to git

#### Documentation
- QA Platform TechDocs (`backstage/catalog/docs/index.md`) updated with full template table and CLI usage guide
- `README.md` updated: template count, Scripts Reference, Golden Path section
- `CLAUDE.md` updated: `create-test-suite.sh` added to day-2 commands

### Planned
- Phase 6: Multi-environment GitOps promotion (staging + prod ArgoCD app-of-apps)
- Phase 7: AI/ML templates (ai-agent-service, model-serving-api, ml-training-job, mlflow-experiment)
- Phase 8: DORA metrics Backstage homepage widget, platform CLI

---

## [0.1.0] — 2026-04-29

Initial open-source release of the backstage-platform-template template.

### Added
- Backstage v1.49.1 developer portal with catalog, TechDocs, Kubernetes plugin
- 7 golden-path software templates: Node.js, Python, Go, React, Terraform, Deploy-to-Kind, Team namespace
- Custom scaffolder actions: `idp:deploy-local`, `idp:provision-secret`, `idp:set-repo-secrets`
- Tech Insights scorecard module (`idpTechInsights`) — Bronze/Silver/Gold maturity model
- Single Helm chart (`helm/service-template`) for all service workloads
- GitHub Actions CI/CD: multi-language test detection, ECR push via OIDC, Trivy scan, Cosign signing
- ArgoCD GitOps: app-of-apps pattern for local (Kind) and AWS (EKS)
- OPA/Gatekeeper admission policies: deny-latest-tag, require-health-probes, require-resource-limits, require-labels, require-cost-tags
- Prometheus + Grafana observability with DORA metrics exporter (CloudWatch + Pushgateway)
- SLO definitions (Sloth) for hello-service: 99.5% availability, p99 < 500ms
- Tech Insights scorecard exporter CronJob → Prometheus Pushgateway
- AWS FinOps: Cost Anomaly Detection, Budgets with Slack alerts via SNS + Lambda
- OpenCost in-cluster cost visibility
- Terraform modules: EKS, VPC, ECR, IAM (OIDC + IRSA), RDS, S3, Secrets Manager
- `./scripts/setup.sh` guided personalisation (placeholder substitution + bootstrap dispatch)
- `./scripts/bootstrap-local.sh` one-command local Kind cluster setup
- MkDocs documentation site deployed to GitHub Pages
- SECURITY.md vulnerability disclosure policy
- Dependabot config for GitHub Actions, npm, and Go dependencies

### Fixed
- `Moataz Nabil` placeholder restored in catalog-info.yaml (was hardcoded)
- `moatazeldebsy`/`backstage-platform-template` documentation tokens now substituted by setup.sh
- build-and-deploy.yml: graceful skip when `AWS_ROLE_ARN` secret is not set

[Unreleased]: https://github.com/moatazeldebsy/backstage-platform-template/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/moatazeldebsy/backstage-platform-template/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/moatazeldebsy/backstage-platform-template/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/moatazeldebsy/backstage-platform-template/releases/tag/v0.1.0
[0.1.0]: https://github.com/moatazeldebsy/backstage-platform-template/releases/tag/v0.1.0
