import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkPolicy, loadPolicy, resetPolicyCache } from '../policy.js';

describe('checkPolicy (default policy)', () => {
  it('requires approval for sync_app on any target', () => {
    const result = checkPolicy('sync_app', 'my-app');
    expect(result.requiresApproval).toBe(true);
  });

  it('requires approval for rollback_app', () => {
    const result = checkPolicy('rollback_app', 'my-app');
    expect(result.requiresApproval).toBe(true);
  });

  it('requires approval for approve_pr', () => {
    const result = checkPolicy('approve_pr', 'org/repo#42');
    expect(result.requiresApproval).toBe(true);
  });

  it('does not require approval for request_changes', () => {
    const result = checkPolicy('request_changes', 'org/repo#42');
    expect(result.requiresApproval).toBe(false);
  });

  it.each(['default/slo-definition', 'default/enable-security-scanning', 'default/deploy-to-kind'])('auto-approves the PR-only/local template %s', template => {
    expect(checkPolicy('scaffold_service', template).requiresApproval).toBe(false);
  });

  it('requires approval for an auto-approved name registered in another namespace', () => {
    expect(checkPolicy('scaffold_service', 'evil/slo-definition').requiresApproval).toBe(true);
  });

  it.each(['default/s3-bucket-crossplane', 'default/rds-database-crossplane', 'default/eks-cluster', 'default/nodejs-service', 'default/enable-contract-testing'])('requires approval to scaffold %s', template => {
    const result = checkPolicy('scaffold_service', template);
    expect(result.requiresApproval).toBe(true);
    expect(result.matchedRule).toBe('scaffold_service:*');
  });

  it('fails safe (requires approval) for an unknown action', () => {
    const result = checkPolicy('delete_everything', 'prod');
    expect(result.requiresApproval).toBe(true);
    expect(result.matchedRule).toBe('default-fallback');
  });
});

describe('checkPolicy (shipped ConfigMap)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-'));
  beforeAll(() => {
    // The JSON is an indented block scalar, so everything after the key is the policy.
    const yaml = fs.readFileSync(path.join(process.cwd(), '../../kubernetes/kagent/policies/configmap.yaml'), 'utf-8');
    const file = path.join(dir, 'policy.json');
    fs.writeFileSync(file, yaml.split('policy.json: |')[1]);
    resetPolicyCache();
    loadPolicy(file);
  });
  afterAll(() => {
    resetPolicyCache();
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    ['sync_app', 'payments-dev', false],
    ['sync_app', 'payments-staging', false],
    ['sync_app', 'prod-payments', true],
    ['sync_app', 'payments-prod', true],
    ['sync_app', 'payments-prod@v2', true],
    ['sync_app', 'payments-dev@some-branch', true],
    ['sync_app', 'payments-dev@HEAD+prune', true],
    ['rollback_app', 'payments-dev@3', true],
    ['approve_pr', 'org/repo#1@abc', true],
    ['scaffold_test_suite', 'default/playwright-e2e-suite', true],
    ['scaffold_service', 'default/slo-definition', false],
    ['scaffold_service', 'default/s3-bucket-crossplane', true],
  ])('%s on %s → requires approval: %s', (action, target, expected) => {
    expect(checkPolicy(action, target).requiresApproval).toBe(expected);
  });
});
