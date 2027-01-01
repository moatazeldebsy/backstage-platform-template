/*
 * Hi!
 *
 * Note that this is an EXAMPLE Backstage backend. Please check the README.
 *
 * Happy hacking!
 */

// dd-trace APM instrumentation is initialized via NODE_OPTIONS=--require dd-trace/init
// at the container level (see aws/backstage/deployment.yaml), not in-process here —
// this ensures tracing starts before any other module loads regardless of import order.
// Do not add an in-code `import 'dd-trace/init'`, it would double-initialize the tracer.

import { createBackend } from '@backstage/backend-defaults';
import { idpLocalDeployModule } from './modules/idpLocalDeploy';
import { idpProvisionSecretModule } from './modules/idpProvisionSecret';
import { idpMergeCatalogAnnotationsModule } from './modules/idpMergeCatalogAnnotations';
import { idpPlatformUrlsModule } from './modules/idpPlatformUrls';
import { idpQualityEvidenceRefModule } from './modules/idpQualityEvidenceRef';
import { idpProvisionEcrModule } from './modules/idpProvisionEcr';
import { idpSetRepoSecretsModule } from './modules/idpSetRepoSecrets';
import { idpSetRepoVariablesModule } from './modules/idpSetRepoVariables';
import { idpTechInsightsModule } from './modules/idpTechInsights';
import { idpDeployAgentModule } from './modules/idpDeployAgent';
import { idpProvisionLitellmKeyModule } from './modules/idpProvisionLitellmKey';
import { idpProvisionAgentTokenModule } from './modules/idpProvisionAgentToken';
import { idpRunTrainingJobModule } from './modules/idpRunTrainingJob';
import { idpDeployMcpServerModule } from './modules/idpDeployMcpServer';
import { idpDeployModelServerModule } from './modules/idpDeployModelServer';
import { idpSetupContractTestingModule } from './modules/idpSetupContractTesting';
import { idpCreateNamespaceModule } from './modules/idpCreateNamespace';
import { idpGithubTeamCreateModule } from './modules/idpGithubTeamCreate';
import { idpGithubOrgTeamMetadataModule } from './modules/idpGithubOrgTeamMetadata';
import { idpDecommissionServiceModule } from './modules/idpDecommissionService';
import { ragSearchPlugin } from './modules/idpRagSearch';
import { learningCenterPlugin } from './modules/idpLearningCenter';
import { devexSurveyPlugin } from './modules/idpDevexSurvey';
import { idpRepoCheckPlugin } from './modules/idpRepoCheck';
import { idpPermissionPolicyModule } from './modules/idpPermissionPolicy';
import { engineeringIntelligencePlugin } from './modules/idpEngineeringIntelligence';
import { complianceWatcherPlugin } from './modules/idpComplianceWatcher';
import { idpAiIdentityProxyPlugin } from './modules/idpAiIdentityProxy';
import { idpApprovalDecisionPlugin } from './modules/idpApprovalDecision';


const backend = createBackend();

backend.add(import('@backstage/plugin-app-backend'));
backend.add(import('@backstage/plugin-proxy-backend'));

// scaffolder plugin
backend.add(import('@backstage/plugin-scaffolder-backend'));
backend.add(import('@backstage/plugin-scaffolder-backend-module-github'));
backend.add(idpLocalDeployModule);
backend.add(idpProvisionSecretModule);
backend.add(idpMergeCatalogAnnotationsModule);
backend.add(idpPlatformUrlsModule);
backend.add(idpQualityEvidenceRefModule);
backend.add(idpProvisionEcrModule);
backend.add(idpSetRepoSecretsModule);
backend.add(idpSetRepoVariablesModule);
backend.add(idpTechInsightsModule);
backend.add(idpDeployAgentModule);
backend.add(idpProvisionLitellmKeyModule);
backend.add(idpProvisionAgentTokenModule);
backend.add(idpRunTrainingJobModule);
backend.add(idpDeployMcpServerModule);
backend.add(idpDeployModelServerModule);
backend.add(idpSetupContractTestingModule);
backend.add(idpCreateNamespaceModule);
backend.add(idpGithubTeamCreateModule);
backend.add(idpDecommissionServiceModule);
backend.add(ragSearchPlugin);
backend.add(learningCenterPlugin);
backend.add(devexSurveyPlugin);
backend.add(idpRepoCheckPlugin);
backend.add(idpAiIdentityProxyPlugin);
backend.add(idpApprovalDecisionPlugin);

// techdocs plugin
backend.add(import('@backstage/plugin-techdocs-backend'));

// auth plugin
backend.add(import('@backstage/plugin-auth-backend'));
backend.add(import('@backstage/plugin-auth-backend-module-guest-provider'));
backend.add(import('@backstage/plugin-auth-backend-module-github-provider'));

// catalog plugin
backend.add(import('@backstage/plugin-catalog-backend'));
backend.add(
  import('@backstage/plugin-catalog-backend-module-scaffolder-entity-model'),
);

// GitHub org auto-discovery. Without this module the
// `catalog.providers.github.idpOrg` block in app-config.yaml is inert config —
// no repo is ever ingested, which in turn blanks every DORA panel because the
// exporter only reports repos the catalog knows about.
backend.add(import('@backstage/plugin-catalog-backend-module-github'));

// GitHub Org Team sync — Users and Groups. Same "inert without the module"
// trap as above applied to `catalog.providers.githubOrg.idpOrgSync`: the
// config block existed in app-config.aws.yaml for a while with no consumer
// (see ADR-0004). The module is now registered, so that block — and its
// local-config counterpart — are live: every org member becomes a User
// entity and every team becomes a Group entity, replacing the old
// hand-written ones in catalog-info.yaml / qa-catalog.yaml.
backend.add(import('@backstage/plugin-catalog-backend-module-github-org'));
backend.add(idpGithubOrgTeamMetadataModule);

// See https://backstage.io/docs/features/software-catalog/configuration#subscribing-to-catalog-errors
backend.add(import('@backstage/plugin-catalog-backend-module-logs'));

// permission plugin — guests read-only; catalog deletes owner-scoped; platform-team full access (idpPermissionPolicy.ts)
backend.add(import('@backstage/plugin-permission-backend'));
backend.add(idpPermissionPolicyModule);

// engineering intelligence — scores platform/quality/reliability/AI/security/
// FinOps health from the sources the platform already has, and persists a
// snapshot each refresh because nothing else in the stack retains a trend
// (Prometheus keeps 6h locally, 30d on AWS). Scoring itself lives in
// @internal/engineering-intelligence-core, deliberately free of Backstage.
backend.add(engineeringIntelligencePlugin);
backend.add(complianceWatcherPlugin);

// search plugin
backend.add(import('@backstage/plugin-search-backend'));

// search engine
// See https://backstage.io/docs/features/search/search-engines
backend.add(import('@backstage/plugin-search-backend-module-pg'));

// search collators
backend.add(import('@backstage/plugin-search-backend-module-catalog'));
backend.add(import('@backstage/plugin-search-backend-module-techdocs'));
// Indexes announcements. The announcements frontend plugin adds an
// `announcements` result type to the search page; without a collator for it
// the search backend rejects every query from that page with a 400.
backend.add(import('@backstage-community/plugin-search-backend-module-announcements'));

// kubernetes plugin
backend.add(import('@backstage/plugin-kubernetes-backend'));

// tech insights plugin
backend.add(import('@backstage-community/plugin-tech-insights-backend'));

// announcements plugin
backend.add(import('@backstage-community/plugin-announcements-backend'));

// notifications plugin
backend.add(import('@backstage/plugin-notifications-backend'));
backend.add(import('@backstage/plugin-scaffolder-backend-module-notifications'));

// adr plugin
backend.add(import('@backstage-community/plugin-adr-backend'));

// tech radar plugin
backend.add(import('@backstage-community/plugin-tech-radar-backend'));

// Claude Metrics — Claude Code adoption and Anthropic API cost (/claude-metrics).
// Managers only: claude-metrics.dashboard.read is granted in idpPermissionPolicy.ts.
backend.add(import('@moatazeldebsy/backstage-plugin-claude-metrics-backend'));

backend.start();
