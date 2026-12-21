# Verification Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every container image CI publishes carries a keyless Cosign signature and a signed "quality evidence" attestation (tests, coverage gate, image scan). On AWS, Kyverno verifies both before a pod is admitted to `services-*`.

**Architecture:** A composite GitHub Action in this repo (`.github/actions/quality-evidence/`) scans the pushed image with Trivy, builds an evidence JSON from JUnit and the Trivy report, signs every pushed ref, attests the evidence, and verifies its own output. The platform's `build-and-deploy.yml` and the 8 container service skeletons call it from their publish jobs. A Kyverno `verifyImages` ClusterPolicy (AWS only) checks the signer identity and the evidence conditions. It starts as Audit everywhere and switches to Enforce in `services-prod` only after a live check.

**Tech Stack:** GitHub Actions (composite), Cosign keyless (Fulcio/Rekor via GitHub OIDC), Trivy, Python 3 (stdlib only) + pytest, Kyverno 1.12 (chart 3.2.7), Terraform (IRSA).

**Spec:** No separate spec. This plan implements gap #1 ("Governance: verification evidence") from the 2026-12-08 gap analysis against the *Quality Engineering as a Platform* blueprint. The design decisions are recorded here under Global Constraints.

## Global Constraints

- Keyless signing only: no keys, no new secrets. OIDC issuer `https://token.actions.githubusercontent.com`. Signer subject must match `https://github.com/<GITHUB_ORG>/*`.
- Pins, matching `build-and-deploy.yml`: `sigstore/cosign-installer@398d4b0eeef1380460a10c8013a76f728fb906ac # v3`, `aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0`.
- Predicate type: `https://idp.io/attestations/quality-evidence/v1`.
- Evidence JSON schema (exact keys): `{"schemaVersion":1,"commit":str,"workflowRun":str,"tests":{"total":int,"failed":int,"skipped":int},"coverageGate":{"threshold":int,"status":"passed"},"imageScan":{"scanner":"trivy","critical":int,"high":int,"criticalFixable":int}}`. `tests.failed` = JUnit failures + errors.
- Admission conditions: `tests.total > 0`, `tests.failed == 0`, `coverageGate.status == "passed"`, `imageScan.criticalFixable == 0`.
- Kyverno rule: `mutateDigest: false` (otherwise ArgoCD selfHeal fights the mutation), `verifyDigest: false` (deploys are by tag), `required: true`, `webhookTimeoutSeconds: 15`.
- Rollout: `validationFailureAction: Audit`, with an Enforce override for `services-prod` added only in Task 5.
- Layout rule: the policy is AWS-only (`aws/policies/`, applied by `bootstrap.sh`). Kind runs `:local` images from the local registry, so a local copy would match nothing. `bootstrap-local.sh` is not touched.
- Mobile (`flutter-app`) is out of scope: it has no container image.
- Out of scope (follow-ups): a scorecard check for signed evidence, SBOM attestation, SLSA provenance via `actions/attest-build-provenance` (Kyverno 1.12 can't verify GitHub attestation bundles; the Fulcio cert already records repo, commit and workflow).

## Review Focus

1. **One image, two registries.** Skeletons push to GHCR *and* ECR. If only the GHCR ref is signed, prod admission blocks on ECR. → Task 2 attests every ref in `images`; Task 3's validator asserts the skeleton passes both refs when ECR is configured.
2. **Vacuous or double-counted JUnit.** Zero tests, or a `<testsuites>` root whose aggregate attributes get summed together with its children's. → Task 1 tests: only leaf `testsuite` elements are counted, and a missing or empty file gives `total: 0`, not an exception.
3. **Platform images without evidence.** `hello-service` runs in `services-*` and is signed today but not attested, so Enforce would block it. → Task 2 moves `build-and-deploy.yml` onto the action, and Task 5 checks `hello-service` in the PolicyReport before Enforce.
4. **Kyverno can't reach ECR, Rekor or TUF.** This produces webhook timeouts and every pod reports as failing. → Task 4 adds IRSA for ECR read; Task 5's live Audit check must show `pass` (not `error`) before the flip.
5. **Private service repo can't use an action from a private platform repo.** The `uses:` resolves but the job fails at setup. → Task 3 documents the org setting (Actions → General → Access → "Accessible from repositories in the organization") in the skeleton CI comment and in `docs/security.md`.

---

### Task 1: Evidence builder

**Files:**
- Create: `.github/actions/quality-evidence/build_evidence.py`
- Create: `.github/actions/quality-evidence/tests/test_build_evidence.py` (+ fixtures in `tests/fixtures/`)
- Modify: `.github/workflows/ci.yml:415-416` (add the new test dir to the existing pytest run)

**Interfaces:**
- Produces: `parse_junit(paths: list[str]) -> dict` returning `{"total","failed","skipped"}`; `parse_trivy(path: str) -> dict` returning `{"scanner":"trivy","critical","high","criticalFixable"}`; `build_evidence(junit_paths, trivy_path, coverage_threshold: int, commit: str, workflow_run: str) -> dict`; CLI `python3 build_evidence.py --junit-glob GLOB --trivy PATH --coverage-threshold N --commit SHA --workflow-run URL --out PATH`.

- [ ] **Step 1: Write the failing tests**

```python
def test_counts_leaf_suites_only():  # go-junit-report style: <testsuites tests="5"> wrapping two suites of 2 and 3
    assert parse_junit([fx("nested.xml")]) == {"total": 5, "failed": 1, "skipped": 0}

def test_single_testsuite_root():   # jest-junit / pytest style, failures=1 errors=1
    assert parse_junit([fx("flat.xml")])["failed"] == 2

def test_multiple_files_summed():   # JVM build/test-results/test/*.xml
    assert parse_junit([fx("a.xml"), fx("b.xml")])["total"] == 7

def test_no_files_means_zero_tests():
    assert parse_junit([]) == {"total": 0, "failed": 0, "skipped": 0}

def test_trivy_counts_fixable_criticals():  # 2 CRITICAL (1 with FixedVersion), 3 HIGH, one Result with no Vulnerabilities key
    assert parse_trivy(fx("trivy.json")) == {"scanner": "trivy", "critical": 2, "high": 3, "criticalFixable": 1}

def test_evidence_shape():
    ev = build_evidence([fx("flat.xml")], fx("trivy.json"), 70, "abc1234", "https://x/run/1")
    assert ev["schemaVersion"] == 1 and ev["coverageGate"] == {"threshold": 70, "status": "passed"}
    assert set(ev) == {"schemaVersion", "commit", "workflowRun", "tests", "coverageGate", "imageScan"}
```

- [ ] **Step 2: Run the tests and confirm they fail.** `python -m pytest .github/actions/quality-evidence/tests -q` → FAIL (module not found).
- [ ] **Step 3: Implement `build_evidence.py`.** Use stdlib only (`xml.etree`, `json`, `glob`, `argparse`). A "leaf" suite is a `testsuite` element with no descendant `testsuite`. `coverageGate.status` is always `"passed"`: the action runs only in publish jobs that `need` the blocking test job.
- [ ] **Step 4: Run the tests and confirm they pass.** Same command → all PASS. Then add the dir to the `ci.yml` pytest line and run `python -m pytest observability/tests .github/actions/quality-evidence/tests -q` → PASS.
- [ ] **Step 5: Commit.** `feat(ci): quality-evidence builder for signed image attestations`

### Task 2: Composite action, adopted by the platform build

**Files:**
- Create: `.github/actions/quality-evidence/action.yml`
- Modify: `.github/workflows/build-and-deploy.yml:326-466` (replace the bare `cosign sign` step; make sure `test` uploads `test-results-${{ matrix.service }}` and `build-and-push` downloads it)

**Interfaces:**
- Consumes: Task 1 CLI.
- Produces: action inputs `images` (newline-separated `repo@sha256:…` refs, required), `junit-glob` (default `**/junit.xml`), `coverage-threshold` (default `70`). Steps in order: Trivy image scan of the first ref → `trivy.json` (`format: json`, `exit-code: 0`) → `build_evidence.py` → for each ref, `cosign sign --yes` and `cosign attest --yes --type https://idp.io/attestations/quality-evidence/v1 --predicate evidence.json` → for each ref, `cosign verify-attestation` with `--certificate-identity-regexp "^https://github.com/${GITHUB_REPOSITORY_OWNER}/"` and `--certificate-oidc-issuer https://token.actions.githubusercontent.com`. Requires the caller job to have `id-token: write`.

- [ ] **Step 1: Write `action.yml`.** It calls the script via `${{ github.action_path }}/build_evidence.py` and the pinned actions from Global Constraints.
- [ ] **Step 2: Lint.** `actionlint .github/workflows/build-and-deploy.yml` → no errors. `python3 -c "import yaml;yaml.safe_load(open('.github/actions/quality-evidence/action.yml'))"` → exit 0.
- [ ] **Step 3: Switch `build-and-deploy.yml`.** Pass `images: ${ECR_IMAGE}@${DIGEST}` from `steps.build-push.outputs.digest`. Keep the existing blocking "Fail on fixable CRITICAL" step: CI still fails fast, and the evidence records the same fact for admission.
- [ ] **Step 4: Live check (needs AWS).** Push a trivial `hello-service` change to a branch and run the workflow manually. The action's own verify step should exit 0, and `cosign verify-attestation --type https://idp.io/attestations/quality-evidence/v1 … | jq -r .payload | base64 -d | jq .predicate.tests` should show `total > 0`. If AWS isn't available, record this as owed in `project_pending_verifications`.
- [ ] **Step 5: Commit.** `feat(ci): sign and attest quality evidence for platform images`

### Task 3: Service skeletons

**Files:**
- Modify: the `publish` job in `backstage/catalog/templates/{go,nodejs,python,jvm,ruby}-service/skeleton/.github/workflows/ci.yml`, `react-frontend/…/ci.yml`, `langgraph-agent/…/ci.yml`, `llm-app-langfuse/…/ci.yml`
- Modify: `scripts/validate-catalog-templates.py` (new check, ~line 63 where skeleton workflows are already read)

**Interfaces:**
- Consumes: Task 2 action as `${{ values.githubOrg }}/backstage-platform-template/.github/actions/quality-evidence@main`.

- [ ] **Step 1: Write the failing validator check `check_skeleton_evidence()`.** For each of the 8 skeletons listed above: the publish job has `id-token: write`, has a `download-artifact` step for `test-results`, and uses `…/.github/actions/quality-evidence@main`. If the skeleton has an ECR push step, the `images` input references both `ghcr.io` and `ECR_IMAGE`. GitHub expressions in skeletons are escaped as `${{ '${{ … }}' }}`, so match on the action path string, not parsed YAML.
- [ ] **Step 2: Run it and confirm it fails.** `python3 scripts/validate-catalog-templates.py` → 8 failures naming each skeleton.
- [ ] **Step 3: Edit the 8 publish jobs.** After each `docker push`, capture the digest with `docker inspect --format '{{index .RepoDigests 0}}'` (escaped for the template). Call the action with `images` set to the GHCR ref and, when `AWS_ROLE_ARN` is set, the ECR ref at the same digest. Pass `junit-glob: 'build/test-results/test/*.xml'` for JVM and the default for the rest. Add a one-line comment about the private-repo Actions access setting (Review Focus #5).
- [ ] **Step 4: Run the validator again and confirm it passes.** → exit 0. Then `grep -rn "publish:" cli/internal/scaffold/` → confirm the CLI's local fallback copies the skeleton rather than generating its own `ci.yml`. If it generates one, apply the same change there and run `cd cli && go build ./... && go vet ./... && go test ./...`.
- [ ] **Step 5: Live check.** Scaffold a Go service locally (`idp scaffold service`), push to `main`, and confirm the publish job's verify step exits 0.
- [ ] **Step 6: Commit.** `feat(templates): attest quality evidence in service publish jobs`

### Task 4: Kyverno policy and IRSA on AWS

**Files:**
- Create: `aws/policies/verify-image-evidence.yaml`
- Create: `terraform/iam-kyverno.tf` (pattern: `terraform/iam-crossplane.tf`); add the role ARN to `terraform/outputs.tf`
- Modify: `scripts/bootstrap.sh:840-878` (annotate the admission controller SA with `--set admissionController.rbac.serviceAccount.annotations.eks\.amazonaws\.com/role-arn=…`; `envsubst` `GITHUB_ORG` into the policy and apply it after the existing Kyverno policies)

**Interfaces:**
- Consumes: the predicate type and conditions from Global Constraints.

- [ ] **Step 1: Write the IRSA role.** Trust `system:serviceaccount:kyverno:kyverno-admission-controller`. Inline policy: `ecr:GetAuthorizationToken` on `*`, and `ecr:BatchGetImage` plus `ecr:GetDownloadUrlForLayer` on `arn:aws:ecr:*:*:repository/${var.cluster_name}/*`. Gate: `cd terraform && terraform fmt -check -recursive && terraform init -backend=false && terraform validate` → Success.
- [ ] **Step 2: Write the policy.** `ClusterPolicy` with `validationFailureAction: Audit` and `webhookTimeoutSeconds: 15`. Match `Pod` in namespaces `services-dev`, `services-staging`, `services-prod`. `verifyImages` with `imageReferences: ["*.dkr.ecr.*.amazonaws.com/*"]`, `mutateDigest: false`, `verifyDigest: false`, `required: true`, `imageRegistryCredentials.providers: ["amazon"]`. Keyless attestor: `subject: "https://github.com/${GITHUB_ORG}/*"`, `issuer` as in Global Constraints. One `attestations` entry for the predicate type, whose `conditions.all` encodes the four admission conditions. Before writing, confirm the field names against the installed CRD with `kubectl explain clusterpolicy.spec.rules.verifyImages --recursive` (Kyverno 1.12).
- [ ] **Step 3: Validate.** Run `kubeconform` with the same flags the `kubernetes/` gate uses in `ci.yml`, plus the datree CRDs-catalog schema location for `kyverno.io`, → `aws/policies/verify-image-evidence.yaml` valid. Then `bash -n scripts/bootstrap.sh` → exit 0.
- [ ] **Step 4: Commit.** `feat(aws): Kyverno verifies signed quality evidence (Audit)`

### Task 5: Live Audit check, then Enforce in prod, then docs

**Files:**
- Modify: `aws/policies/verify-image-evidence.yaml` (add `validationFailureActionOverrides: [{action: Enforce, namespaces: [services-prod]}]`)
- Modify: `docs/security.md` (new "Image signing and verification evidence" section: what's attested, how to read a PolicyReport, the private-repo Actions setting, and the trade-off that public Rekor records private repo names)
- Modify: `docs/shift-left.md` (Deploy loop row: add "signed quality evidence verified at admission (prod: Enforce)")

- [ ] **Step 1: Live Audit check (needs EKS).** After `bootstrap.sh` and one run of Tasks 2 and 3 CI, `kubectl get policyreport -n services-dev -o json | jq '.items[].results[] | select(.policy=="verify-image-evidence") | {resource: .resources[0].name, result}'` shows `pass` for `hello-service` and the scaffolded service, and no `error`. An unsigned image (`kubectl run t --image=<ecr>/<cluster>/hello-service:<old-unsigned-tag> -n services-dev`) shows `fail`.
- [ ] **Step 2: Flip to Enforce for `services-prod`, then prove it.** Applying an unsigned-tag Deployment in `services-prod` is rejected with a message naming `verify-image-evidence`. The evidence-bearing tag is admitted.
- [ ] **Step 3: Write the docs above.** `python3 scripts/check-techdocs.py` → exit 0.
- [ ] **Step 4: Commit.** `feat(aws): enforce verification evidence in services-prod; docs`

If EKS isn't available, stop after Task 4. Leave the policy in Audit and add Task 5 to the pending-verifications list: Enforce must not ship without the Step 1 evidence.
