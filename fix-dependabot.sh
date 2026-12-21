#!/usr/bin/env bash
# Dependabot Alert Fix Script for backstage-platform-template
# Run from repo root: ./fix-dependabot.sh

set -euo pipefail

REPO_ROOT="/Users/moataznabil/backstage-platform-template"
cd "$REPO_ROOT"

echo "=== Dependabot Alert Fix Script ==="
echo "Repo: $REPO_ROOT"
echo ""

# ============================================================
# PHASE 1: Update resolutions in backstage/app/package.json
# ============================================================
echo ">>> PHASE 1: Update resolutions in backstage/app/package.json"
cd backstage/app

# Use node to update the resolutions object precisely
node << 'NODE_SCRIPT'
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));

// Resolutions to update (package: new_version)
const updates = {
  "websocket-driver": "^0.8.1",
  "dompurify": "^3.5.0",
  "glob@npm:^13.0.0": "^14.0.6",
  "glob@npm:^13.0.6": "^14.0.6",
  "glob@npm:^10.0.0": "^14.0.6",
  "glob@npm:^10.2.2": "^14.0.6",
  "glob@npm:^10.3.10": "^14.0.6",
  "glob@npm:^10.4.1": "^14.0.6",
  "glob@npm:^10.5.0": "^14.0.6",
  "minimatch@npm:^11.0.5": "^11.0.7",
  "minimatch@npm:^10.2.1": "^11.0.7",
  "minimatch": "^11.0.7",
  "basic-ftp": "^6.2.3",
  "lodash": "^4.18.0",
  "fast-xml-parser": "^5.12.0",
  "koa": "^3.1.2",
  "http-proxy-middleware": "^2.0.12",
  "tar": "^7.5.21",  // already good, but ensure 7.5.21+
  "js-yaml@npm:=4.1.1": "^4.3.2",  // already good
  "js-yaml@npm:^3.6.1": "^4.3.2",
  "js-yaml@npm:^3.8.3": "^4.3.2",
  "js-yaml@npm:^3.10.0": "^4.3.2",
  "js-yaml@npm:^3.13.1": "^4.3.2",
  "js-yaml@npm:^4.1.0": "^4.3.2",
  "js-yaml@npm:^4.1.1": "^4.3.2",
  "js-yaml@npm:^4.3.0": "^4.3.2",
};

let changed = 0;
for (const [key, version] of Object.entries(updates)) {
  if (pkg.resolutions[key] && pkg.resolutions[key] !== version) {
    console.log(`  ${key}: ${pkg.resolutions[key]} -> ${version}`);
    pkg.resolutions[key] = version;
    changed++;
  } else if (!pkg.resolutions[key]) {
    console.log(`  ${key}: (adding) -> ${version}`);
    pkg.resolutions[key] = version;
    changed++;
  }
}

if (changed > 0) {
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
  console.log(`\nUpdated ${changed} resolutions.`);
} else {
  console.log("No resolution changes needed.");
}
NODE_SCRIPT

echo "Regenerating lockfile..."
yarn install --mode=update-lockfile

cd "$REPO_ROOT"
echo "✓ Backstage app done"
echo ""

# ============================================================
# PHASE 2: Website (Standalone, Critical alerts)
# ============================================================
echo ">>> PHASE 2: Website (website/)"
cd website

echo "Updating critical packages..."
npm update tinypool websocket-driver serialize-javascript uuid

echo "Regenerating lockfile..."
npm install

cd "$REPO_ROOT"
echo "✓ Website done"
echo ""

# ============================================================
# PHASE 3: MCP Services (11 services, Medium alerts)
# ============================================================
echo ">>> PHASE 3: MCP Services (services/*)"
SERVICES=(
  "idp-mcp-server"
  "qa-mcp-server"
  "security-mcp-server"
  "cost-mcp-server"
  "github-mcp-server"
  "contract-mcp-server"
  "incident-mcp-server"
  "argocd-mcp-server"
  "agent-event-router"
  "approval-service"
)

for svc in "${SERVICES[@]}"; do
  echo "  Updating $svc..."
  cd "services/$svc"
  npm update hono qs minimatch glob brace-expansion js-yaml body-parser esbuild ip-address fast-xml-parser uuid
  # Regenerate lockfile to apply any overrides
  rm -f package-lock.json
  npm install
  cd "$REPO_ROOT"
done
echo "✓ All MCP services done"
echo ""

# ============================================================
# PHASE 4: Scaffold Templates (Regenerate lockfiles after update)
# ============================================================
echo ">>> PHASE 4: Scaffold Templates (backstage/catalog/templates/*/skeleton)"
TEMPLATES=(
  "mcp-server"
  "nodejs-service"
  "react-frontend"
  "appium-mobile-suite"
  "bdd-cucumber-suite"
  "testcontainers-suite"
  "pact-contract-suite"
  "newman-api-suite"
  "ruby-service"
)

for tmpl in "${TEMPLATES[@]}"; do
  SKEL="backstage/catalog/templates/$tmpl/skeleton"
  if [[ -d "$SKEL" && -f "$SKEL/package.json" ]]; then
    echo "  Updating $tmpl..."
    cd "$SKEL"
    npm update hono qs minimatch glob uuid vite node-forge 2>/dev/null || true
    # CRITICAL: Delete lockfile to force re-resolution with overrides
    rm -f package-lock.json
    npm install 2>/dev/null || true
    cd "$REPO_ROOT"
  elif [[ -d "$SKEL" && -f "$SKEL/Gemfile" ]]; then
    echo "  Skipping $tmpl (Ruby/Gemfile)"
  fi
done
echo "✓ All templates done"
echo ""

# ============================================================
# PHASE 5: Verify
# ============================================================
echo ">>> PHASE 5: Verification"
echo ""

echo "--- Backstage app audit (high+) ---"
cd backstage/app && yarn audit --level=high 2>&1 | tail -30 || true
cd "$REPO_ROOT"

echo ""
echo "--- Website audit (high+) ---"
cd website && npm audit --audit-level=high 2>&1 | tail -20 || true
cd "$REPO_ROOT"

echo ""
echo "=== Fix Script Complete ==="
echo ""
echo "Next steps:"
echo "1. Review changes: git diff --stat"
echo "2. Test: cd backstage/app && yarn build:backend && yarn build:frontend"
echo "3. Test services: for d in services/*/; do (cd \$d && npm test); done"
echo "4. Commit & PR"