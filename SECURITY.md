# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| `main` branch | ✅ Active |
| Tagged releases (latest) | ✅ Active |
| Older tagged releases | ❌ No backports |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Report vulnerabilities privately via one of these channels:

1. **GitHub Private Advisory** (preferred) — open a
   [Security Advisory](../../security/advisories/new) directly on this repository.
2. **Email** — send details to `security@idp.platform` with subject line
   `[backstage-platform-template] <short description>`.

### What to include

- A description of the vulnerability and its potential impact
- Steps to reproduce (proof-of-concept or exploit code if available)
- Affected versions or components
- Any suggested mitigations

### Response SLA

| Stage | Target |
|-------|--------|
| Acknowledgement | Within 48 hours |
| Initial assessment | Within 5 business days |
| Patch or mitigation | Within 30 days for Critical/High; 90 days for Medium/Low |
| Public disclosure | Coordinated with the reporter after patch is available |

## Disclosure Policy

We follow coordinated disclosure. Once a fix is available we will:

1. Publish a patched release
2. Create a GitHub Security Advisory with full details
3. Credit the reporter (unless anonymity is requested)

## Security Hardening in This Project

This template ships with these security controls enabled by default:

| Control | Implementation |
|---------|---------------|
| OPA/Gatekeeper policies | Deny `:latest` tags, require health probes, resource limits, and cost labels |
| OIDC keyless auth | GitHub Actions → AWS via `aws-actions/configure-aws-credentials` — no long-lived secrets |
| Pod Security Standards | `restricted` enforced on the service namespaces (`services`, `services-dev`, `services-staging`, `services-prod`); `baseline` on platform namespaces (backstage, finops, opencost, ml-platform, kagent); `monitoring` runs `privileged` |
| Image scanning | Trivy scan on every build, results uploaded as SARIF to GitHub code scanning (`.github/workflows/build-and-deploy.yml`) |
| Image signing | Cosign keyless signing of the pushed image digest after ECR push (`.github/workflows/build-and-deploy.yml`) |
| Secrets management | AWS Secrets Manager + External Secrets Operator; no secrets in Git |

## Known Accepted Risks

| Dependency | Alerts | Reason | Re-evaluate when |
|---|---|---|---|
| `react-router` / `react-router-dom` (`backstage/app`) | GHSA-wrjc-x8rr-h8h6, GHSA-337j-9hxr-rhxg, and the unpatched react-router-dom open-redirect advisory | Fix requires react-router **v7**, but the latest published `@backstage/frontend-defaults` and `@backstage/core-app-api` (re-verified 2026-08-04) still hard-pin `react-router-dom: ^6.30.2` as a peer dependency — Backstage hasn't shipped v7 support. Bumping independently is also **inert**: the root `backstage/app/package.json` pins `react-router: ^6.30.4` under `resolutions`, so a bumped dependency declaration resolves straight back to 6.x — verified by editing `packages/app/package.json` to `^8.3.0`, running a real `yarn install`, and finding **0** lockfile entries for react-router 8. `react-router-dom` is likewise unaffected, since it hard-depends on `react-router@6.x`. Dependabot is configured to `ignore` both packages for `/backstage/app` (`open-pull-requests-limit: 0` does not suppress *security* PRs). | Backstage's frontend packages drop the react-router v6 peer dependency pin — still present in the latest published `core-app-api` 1.20.3, `frontend-defaults` 0.5.4 and `core-plugin-api` 1.12.8 as of 2026-08-04. Then remove the `resolutions` pin and the Dependabot ignore together. |

| `@faker-js/faker` (`backstage/catalog/templates/newman-api-suite/skeleton`) | GHSA — `helpers.fake` exploitable into arbitrary code execution (high), patched in 10.5.0 | **Upstream hard-pins the vulnerable version.** `postman-collection` declares `"@faker-js/faker": "5.5.3"` as an *exact* pin, not a range — verified against the newest release, 5.3.1, as well as the 4.4.0 in our tree. An `overrides` entry to `^10.5.0` would resolve, but faker v6–v10 renamed the entire surface (`faker.name.*` → `faker.person.*`) and shipped as ESM-only, so `postman-collection`'s dynamic-variable substitution (`{{$randomFirstName}}` and friends) would break at require time — taking every Newman run with it. The exploit also needs attacker-controlled input reaching `helpers.fake`; here the only caller feeds it Postman's own fixed `$random*` tokens from collections the team authors. | `postman-collection` moves off the 5.5.3 pin (watch its `dependencies` block), or newman drops `postman-collection`. Re-check with `npm view postman-collection dependencies.@faker-js/faker`. |

| `extract-zip` (`backstage/catalog/templates/appium-mobile-suite/skeleton`) | GHSA-jmr9-qjv8-65gv (high) — unvalidated symlink path traversal. Inflates to 13 `npm audit` findings, but there is exactly one root cause | **No patched version exists.** The advisory range is `extract-zip *` and 2.0.1 (published 2020) is the newest release, so there is nothing to bump to. Reached only as `@wdio/utils → @puppeteer/browsers → extract-zip`, a `dev`-only path used to unpack a downloaded browser — an Appium mobile suite never triggers that download. npm's offered fix is `@wdio/cli@8.14.6`, a 2023 release that avoids the advisory only by predating the `@puppeteer/browsers` dependency; taking it would downgrade the whole WebdriverIO stack from v9. | `extract-zip` publishes a fix, or `@puppeteer/browsers` drops it (it is used for one unzip call). Re-check with `npm audit --package-lock-only` in that skeleton. |

| `cryptography` (`backstage/catalog/templates/mlflow-experiment/skeleton`) | CVE-2026-69247 (via `mlflow`) | Transitive only. `mlflow` caps `cryptography<50`, so pinning `cryptography>=50.0.0` does not upgrade it — pip instead resolves **backwards** to `mlflow 3.2.0` and `pyarrow 21.0.0`, taking the count from **1 vulnerability to 27**. Measured, not assumed. Leaving the requirement open keeps mlflow at 3.15.1 with a single known issue. | `mlflow` relaxes its `cryptography<50` cap. Re-check with `pip-audit -r requirements.txt` on a rendered skeleton. |

| `@azure/msal-node` (`backstage/app`) | GHSA-xcx6-jx8p-x3h5 (high) — the authorization code flow can send its parameters to an attacker-controlled endpoint. Fixed in 7.1.0; we resolve 5.1.2 | **Blocked upstream, and the vulnerable flow is never used.** The only path is `@backstage/backend-defaults → @azure/identity@^4 → @azure/msal-node@^5.1.0`. Even the latest `@azure/identity` (4.14.0, checked 2026-10-25) depends on `msal-node ^6.0.0`, which is still in the vulnerable range, so forcing 7.x would put it two majors past what `@azure/identity` declares. Inside `backend-defaults`, `@azure/identity` is used only by the Postgres connector's opt-in Azure AD auth. The credential types Backstage builds are `DefaultAzureCredential`, `ClientSecretCredential` and `ManagedIdentityCredential`, not the auth-code flow. This platform configures no Azure integration on either the local or the AWS path. | `@azure/identity` depends on `msal-node ^7.1.0`. Re-check with `npm view @azure/identity dependencies.@azure/msal-node`, then `yarn up -R @azure/identity` in `backstage/app`, and remove the `@azure/msal-node` Dependabot `ignore` in `.github/dependabot.yml` at the same time. |

| `minimatch` 10.x (`backstage/app`, build/lint tooling only) | GHSA-g3hv-75wg-m249 (medium) — globparts amplification DoS, fixed in 11.0.1; GHSA-c859-jr93-m5j4 (medium) — `minimatch.escape()` output can match more or less than the literal input, fixed in 11.0.8 | **Runtime consumers are fixed; the tooling copy can't move.** A descriptor-scoped resolution (`"minimatch@npm:^10.2.1": "^11.0.33"`, which must be listed *before* the global `minimatch` key — yarn takes the first match) puts `backend-defaults`, `catalog-backend`, `catalog-backend-module-github`, `auth-backend` and `apidom-reference` on 11.x. Moving the global resolution to 11 instead breaks `yarn build:backend`: the CLI's dist-workspace packing (`npm-packlist@5 → ignore-walk@5 / glob@8`) fails with `ENOENT … packages/app/package.json` — measured, and it builds again on 10. Every `glob` 10/13 consumer is moved to glob 15 (which needs minimatch 11, hence the scoped `"minimatch@npm:^11.0.33"` key, also ahead of the global one). What stays on 10.2.6 (ignore-walk, eslint, test-exclude, fork-ts-checker) only ever sees patterns from this repo's own config. | `@backstage/cli` stops depending on `npm-packlist@5`, or the global resolution can move to `^11` and `yarn build:backend` still passes. |

| `domutils` 2.x/3.x (`backstage/app`, `website/`, `backstage/catalog/templates/appium-mobile-suite/skeleton`) | GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr (high) and GHSA-pvqx-4ghw-x6gp, GHSA-qx47-vpjg-465w, GHSA-5pwf-qwq7-cwxj, GHSA-f3vc-4w2g-4762 (medium) — deeply nested or very wide documents cause quadratic time or stack overflow. Fixed in 4.1.0; we resolve 2.8.0 and 3.2.2 | **Blocked upstream, and only trusted HTML is parsed.** domutils 4.x is ESM-only and changed the adapter interface that `css-select` and `cheerio` call. The latest release of every parent still declares domutils ≤3 (checked 2026-12-23): `cheerio` 1.2.0 (`^3.2.2`), `css-select` 5, `renderkid` 3.0.0 (`css-select ^4`, `htmlparser2 ^6`), `svgo` 2, and `webdriverio` 10.2.0 (`cheerio ^1.0.0-rc.12`). Forcing `domutils ^4.1.2` with an npm override in `website/` clears `npm audit` but breaks `npm run build` with `adapter.isTag is not a function`. Measured, then reverted. The inputs are all ours. In `backstage/app`, `renderkid` (webpack error output via `pretty-error`) and `svgo` run at build time. In `website/`, Docusaurus parses this repo's own docs at build time. In the Appium skeleton, `webdriverio` parses the page source of the app under test. | `cheerio`, `css-select` and `renderkid` publish releases that accept `domutils ^4`. Re-check with `npm view cheerio dependencies.domutils` and `npm view renderkid dependencies.css-select`, then retry the override in `website/` and run its build. |

| `deepmerge` (`backstage/app`; every Node service under `services/` and every Jest-based skeleton) | GHSA-gcqx-w48m-w2h4 (low) — `mergeObject()` prototype poisoning of returned objects | **No patched version exists.** The advisory covers `>=4.2.0 <=4.3.1` and 4.3.1 (2023) is the newest release. In the services and skeletons it is reached only through `jest-config` (dev-only — `npm audit` repeats the same low against `jest`, `jest-cli`, `@jest/core`, `create-jest` and `ts-jest`), merging the project's own Jest config. In Backstage it is build/test tooling (`@rollup/plugin-node-resolve`, `fork-ts-checker-webpack-plugin`, `jest-config`) plus two browser-side uses: `json-schema-library` in the scaffolder form, merging template schemas, and `swagger-client` in API docs, merging OpenAPI specs. Both inputs are authored catalog content, not request data, and the effect stays in the viewer's own browser. | `deepmerge` publishes a fix, or `jest-config` / `json-schema-library` drop it. Re-check with `npm view deepmerge version`. |

| `tar` 7.x (`backstage/app`) | GHSA-25mm-r35j-6hgm, GHSA-343g-5v7x-x325, GHSA-3wwj-8j6r-q339, GHSA-4pf9-5fpx-xmr6, GHSA-5qxq-cgm8-6j7r, GHSA-6wwr-g865-f46r, GHSA-7c32-79xj-j3jp, GHSA-98v3-7xjr-fg83, GHSA-ffhw-4r4q-5cwv, GHSA-gvrf-jx37-rjv5, GHSA-hqgx-p3r3-2cfg, GHSA-jmj2-9c5q-vw73, GHSA-mhqm-9wj8-w7r4, GHSA-mpg7-vg3p-wc3m, GHSA-p96f-8xj2-g85p, GHSA-ph3c-p786-j4rp, GHSA-qv2w-fc3h-pm27, GHSA-rgjp-p5j7-w36x, GHSA-wpwg-r92p-fjjh, and GHSA-2h56-6pjq-xv8m, GHSA-5mp5-f8vr-fwgg, GHSA-5vw7-xqq4-x9hg, GHSA-8282-h5g3-523j, GHSA-844h-fxvq-x544, GHSA-9pfw-68pj-348w, GHSA-fv35-hr65-fh5c, GHSA-hjrx-998g-jwmr, GHSA-p4w4-63wp-74wq, GHSA-q375-c72j-q2hj, GHSA-qm2x-gh7j-rqqf (all low or medium) — symlink escape, PAX header forgery and memory-exhaustion DoS during extraction, all fixed only in 8.x | **Blocked until Backstage is upgraded.** Every Backstage consumer we install (`@backstage/backend-defaults`, `@backstage/plugin-scaffolder-node`, `@backstage/cli-module-build`) declares `tar: ^7.5.21`, and the `resolutions` pin keeps the tree on the newest 7.x (7.5.24, which clears the one 7.x-patchable advisory). Forcing `^8` breaks Backstage: with `tar` 8.2.4, `readTree` fails with `parser.on is not a function` in `TarArchiveResponse`, so catalog imports and `fetch:*` actions stop working. Measured 2027-01-02, then reverted. The extraction path that matters is the UrlReader `readTree` used by `fetch:*` scaffolder actions and catalog processing. It unpacks archives that the configured integrations generate, such as GitHub's tarball endpoint, from repos the org registers, not uploads from users. An attacker would first need write access to a registered repo. | This repo moves to a Backstage release whose packages declare `tar ^8`. They exist: `backend-defaults` 0.20.0, `plugin-scaffolder-node` 2.0.0 and `cli-module-build` 0.2.0 declare `^8.0.2` (checked 2027-01-02). Bump the `tar` entry under `resolutions` in the same upgrade. |

| `html-minifier-terser` 6.x/7.x (`backstage/app`, `website/`) | GHSA-8hjf-fpv2-qp3w, GHSA-fqqw-8w82-9whr (high) and GHSA-64vc-xmc6-68xc, GHSA-8qm5-hj8f-2jcg, GHSA-rhj3-8v7v-9x9v, GHSA-w94h-pxwq-2r67, GHSA-xj2w-hgmw-33h3, GHSA-xwg2-h89f-j6f4 (medium) — minifying crafted HTML can produce XSS or take quadratic time | **No patched version exists.** The advisories cover `<= 8.0.0` and 8.0.0 is the newest release. It runs only at build time: `html-webpack-plugin` minifies the Backstage app's HTML template, and `@docusaurus/bundler` minifies the docs site built from this repo. Both inputs are ours, and no request data reaches it. | `html-minifier-terser` publishes a fix, or `html-webpack-plugin` and `@docusaurus/bundler` drop it. Re-check with `npm view html-minifier-terser version`. |

| `glob` 7.x / 8.x (`backstage/app`, build tooling only) | GHSA-c6wh-w8c3-cv3g (medium) — absolute `ignore` patterns bypassed when `cwd` contains braces | **Build tooling only, and the fix is a major jump.** The remaining 7.x/8.x copies come from `fork-ts-checker-webpack-plugin@6`, `npm-packlist@5` (via `@backstage/cli-module-build`), `replace-in-file@7` and `rimraf@3`. All of them walk this repo's own source tree with patterns from its own config; no request data reaches them. Every runtime `glob` consumer is already on 15.x. | `@backstage/cli-module-build` drops `npm-packlist@5` and `fork-ts-checker-webpack-plugin@6`, at which point a global `glob` resolution to `^15.0.14` can be measured against `yarn build:backend`. |

Dismissed on GitHub (Dependabot alerts #230, #233, #234, #235, #236; `tar` #1238–#1285, `minimatch`
#1068 and `backstage/app` `glob` #1282) with reason `tolerable_risk` — see each alert's dismissal comment for the same rationale.

**Not everything in the react-router family is blocked on v7.** `@remix-run/router`
is a separate package, and GHSA-2j2x-hqr9-3h42 against it was fixed in 1.23.3 —
which `react-router@6.30.4` already depends on. Only `react-router-dom@6.30.2`
still pinned the vulnerable 1.23.2, so a single `@remix-run/router: ^1.23.3`
entry under `resolutions` deduped both consumers onto the patched version with no
v7 migration involved. Check whether an advisory names react-router itself before
assuming the row above covers it.

**Never run `npm audit fix --force` in the scaffold skeletons.** For the test-suite
templates npm's "fixes" are major *downgrades* to versions that merely predate the
advisories — `appium@^3.6.0 → 1.22.3`, `newman@^6.2.2 → 2.1.2`,
`@wdio/mocha-framework@^9.30.1 → 7.7.3`. Bump the direct dependency forward instead,
and check `engines.node` against the `node-version` pinned in that skeleton's workflow.

**An `overrides` block only takes effect if the lockfile was resolved with it present.**
The appium skeleton carried `brace-expansion: 5.0.9` under `overrides` while its
committed lockfile still pinned a nested `appium-uiautomator2-driver/node_modules/
brace-expansion@5.0.8`, and this file previously recorded that as unfixable — npm
"will not apply the override to that nested instance". That conclusion was wrong
because both commands used to test it (`npm install --package-lock-only` and a full
`npm install`) reuse already-resolved entries and never revisit them. Deleting
`package-lock.json` and regenerating forces re-resolution, and the override then
applies everywhere. When an override looks inert, delete the lockfile before
concluding npm is at fault — and check `packages[""].overrides` in the regenerated
lockfile to confirm it was actually recorded.

## Scope

This policy covers the platform template itself. Services scaffolded from the
templates are the responsibility of their respective owners, though the templates
embed security best practices by default.
