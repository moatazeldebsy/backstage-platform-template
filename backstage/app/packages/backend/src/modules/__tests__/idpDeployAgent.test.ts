import * as fs from 'fs';
import * as path from 'path';

import type { ActionContext } from '@backstage/plugin-scaffolder-node';

// execFile is promisify()'d in the module under test, so the mock must follow
// Node's callback convention: (file, args, options, callback).
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  execFile: (...args: any[]) => mockExecFile(...args),
}));

const mockEnsureKubeconfig = jest.fn();
jest.mock('../kubeconfig', () => ({
  ensureKubeconfig: (...args: any[]) => mockEnsureKubeconfig(...args),
  kubeEnv: {},
}));

const mockWriteSecureTempFile = jest.fn();
const mockCleanupSecureTempDir = jest.fn();
jest.mock('../secureTempFile', () => ({
  writeSecureTempFile: (...args: any[]) => mockWriteSecureTempFile(...args),
  cleanupSecureTempDir: (...args: any[]) => mockCleanupSecureTempDir(...args),
}));

const mockApplyAgentToken = jest.fn();
const mockAssertAgentNameFree = jest.fn();
const mockAssertNoAgentToken = jest.fn();
jest.mock('../agentToken', () => ({
  SOURCE_REPO_ANNOTATION: 'idp.io/source-repo',
  applyAgentToken: (...args: any[]) => mockApplyAgentToken(...args),
  assertAgentNameFree: (...args: any[]) => mockAssertAgentNameFree(...args),
  assertNoAgentToken: (...args: any[]) => mockAssertNoAgentToken(...args),
}));

const mockClearAgentPermissions = jest.fn();
jest.mock('../agentPermissions', () => ({
  clearAgentPermissions: (...args: any[]) => mockClearAgentPermissions(...args),
}));

import { createCheckAgentNameAction, createDeployAgentAction } from '../idpDeployAgent';

function makeCtx(input: Record<string, unknown>) {
  const outputs: Record<string, unknown> = {};
  const ctx = {
    input,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    output: (name: string, value: unknown) => {
      outputs[name] = value;
    },
  } as unknown as ActionContext<any, any, any>;
  return { ctx, outputs };
}

const UID = '979a3955-30b5-4d4a-9b54-e0406632e8a3';
const verbs = () => mockExecFile.mock.calls.map(c => c[1][0]);

function succeedOn(matcher: (args: string[]) => boolean, stdout = '', stderr = '') {
  mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
    if (matcher(args)) cb(null, { stdout, stderr });
    else cb(new Error(`unexpected kubectl invocation: ${args.join(' ')}`));
  });
}

describe('idp:deploy-agent', () => {
  const action = createDeployAgentAction('http://approvals.test');

  beforeEach(() => {
    mockClearAgentPermissions.mockReset().mockResolvedValue(undefined);
    mockExecFile.mockReset();
    mockApplyAgentToken.mockReset().mockResolvedValue(undefined);
    mockAssertAgentNameFree.mockReset().mockResolvedValue(undefined);
    mockEnsureKubeconfig.mockReset().mockResolvedValue(undefined);
    mockWriteSecureTempFile.mockReset().mockImplementation(async (_prefix: string, filename: string) => ({
      dir: '/tmp/mock-secure-dir',
      filePath: `/tmp/mock-secure-dir/${filename}`,
    }));
    mockCleanupSecureTempDir.mockReset().mockResolvedValue(undefined);
  });

  it('checks cluster reachability before writing or applying anything', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'cluster-info') cb(new Error('connection refused'));
      else cb(null, { stdout: '', stderr: '' });
    });

    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow('Cannot reach the cluster: connection refused');
    expect(mockWriteSecureTempFile).not.toHaveBeenCalled();
  });

  it('creates the CRD via execFile with an args array, not a shell string', async () => {
    succeedOn(() => true);

    const { ctx, outputs } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await action.handler(ctx);

    const [prefix, filename] = mockWriteSecureTempFile.mock.calls[0];
    expect(prefix).toBe('agent');
    expect(filename).toBe('my-agent.yaml');

    const applyCall = mockExecFile.mock.calls.find(c => c[1][0] === 'create');
    expect(applyCall).toBeDefined();
    // Array args, not a single interpolated string — this is what closes the
    // shell-injection risk that used to exist via `name` in the tmpFile path.
    expect(applyCall![1]).toEqual(
      ['create', '--save-config', '-f', '/tmp/mock-secure-dir/my-agent.yaml', '-o', 'jsonpath={.metadata.uid}'],
    );
    expect(typeof applyCall![1]).not.toBe('string');
    expect(outputs.agentUrl).toBeDefined();
  });

  it('always cleans up the temp directory, even when kubectl create fails', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'cluster-info') return cb(null, { stdout: '', stderr: '' });
      if (args[0] === 'create') return cb(new Error('admission webhook denied'));
      return cb(null, { stdout: '', stderr: '' });
    });

    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow('admission webhook denied');
    expect(mockCleanupSecureTempDir).toHaveBeenCalledWith('/tmp/mock-secure-dir');
  });

  it('bootstraps the kubeconfig before checking the cluster', async () => {
    succeedOn(() => true);
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await action.handler(ctx);
    expect(mockEnsureKubeconfig).toHaveBeenCalledTimes(1);
  });

  const created = () => mockExecFile.mock.calls.some(c => c[1][0] === 'create');

  // KAgent doesn't notice a token that appears after the Agent, only a changed
  // spec. And the token can only belong to an Agent that exists.
  it('creates the agent without tools, then its token, then adds the tools', async () => {
    succeedOn(() => true, UID);
    mockApplyAgentToken.mockImplementation(async () => expect(verbs()).toEqual(['cluster-info', 'create']));
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent', enableScaffolding: true });
    await action.handler(ctx);

    expect(mockApplyAgentToken).toHaveBeenCalledWith(
      'my-agent',
      ['catalog_search', 'get_service_metrics', 'scaffold_service', 'list_deployments'],
      'kagent',
      UID,
    );
    expect(verbs()).toEqual(['cluster-info', 'create', 'apply']);
    const [bare, full] = mockWriteSecureTempFile.mock.calls.map(c => c[2]);
    expect(bare).toContain('tools: []');
    expect(bare).not.toContain('gateway-token');
    expect(full).toContain('name: my-agent-gateway-token');
    expect(full).toContain('- scaffold_service');
  });

  it('removes the agent again when its token cannot be issued', async () => {
    succeedOn(() => true, UID);
    mockApplyAgentToken.mockRejectedValue(new Error('AGENT_TOKEN_SIGNING_KEY is not set'));
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY/);
    expect(mockExecFile.mock.calls.at(-1)![1]).toEqual(
      ['delete', 'agents.kagent.dev', 'my-agent', '-n', 'kagent', '--ignore-not-found', '--wait=false'],
    );
  });

  it('removes the agent again when its tools cannot be added', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) =>
      args[0] === 'apply' ? cb(new Error('denied')) : cb(null, { stdout: UID, stderr: '' }),
    );
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow('denied');
    expect(verbs()).toEqual(['cluster-info', 'create', 'apply', 'delete']);
  });

  // It may be someone else's, created since the name check.
  it('removes nothing when the agent could not be created', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) =>
      args[0] === 'create' ? cb(new Error('AlreadyExists')) : cb(null, { stdout: '', stderr: '' }),
    );
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow('AlreadyExists');
    expect(verbs()).not.toContain('delete');
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
  });

  // Consent and approvals go by name, and the name may have been in use before.
  it('clears what an earlier agent of that name was allowed, before creating this one', async () => {
    succeedOn(() => true, UID);
    mockClearAgentPermissions.mockImplementation(async () => expect(created()).toBe(false));
    await action.handler(makeCtx({ name: 'my-agent', description: 'x' }).ctx);
    expect(mockClearAgentPermissions).toHaveBeenCalledWith('my-agent', 'http://approvals.test');
    expect(created()).toBe(true);
  });

  it('creates no agent when that fails', async () => {
    succeedOn(() => true, UID);
    mockClearAgentPermissions.mockRejectedValue(new Error('approval-service is down'));
    await expect(action.handler(makeCtx({ name: 'my-agent', description: 'x' }).ctx)).rejects.toThrow('is down');
    expect(created()).toBe(false);
  });

  // idp:decommission-service deletes the Agent only for this repo.
  it('records the repo on the agent, and keeps it when the tools are added', async () => {
    succeedOn(() => true, UID);
    await action.handler(makeCtx({ name: 'my-agent', description: 'x', repo: 'acme/my-agent' }).ctx);
    const yamls = mockWriteSecureTempFile.mock.calls.map(c => c[2]);
    expect(yamls).toHaveLength(2);
    for (const yaml of yamls) expect(yaml).toContain('  annotations:\n    idp.io/source-repo: "acme/my-agent"\n');
  });

  it('refuses a repo that is not owner/repo', async () => {
    succeedOn(() => true, UID);
    await expect(action.handler(makeCtx({ name: 'a-b', description: 'x', repo: 'a/b"\n  x: y' }).ctx)).rejects.toThrow(/owner\/repo/);
    expect(created()).toBe(false);
  });

  it('issues no token to an agent without tools', async () => {
    succeedOn(() => true);
    const { ctx } = makeCtx({ name: 'my-agent', description: 'x', enableCatalogSearch: false, enableMetrics: false });
    await action.handler(ctx);
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
    expect(verbs()).toEqual(['cluster-info', 'create']);
  });

  it('touches neither token nor agent when the name is taken', async () => {
    succeedOn(() => true);
    mockAssertAgentNameFree.mockRejectedValue(new Error('already exists'));
    const { ctx } = makeCtx({ name: 'cost-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow('already exists');
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
    expect(created()).toBe(false);
  });
});

describe('idp:check-agent-name', () => {
  const action = createCheckAgentNameAction('http://approvals.test');

  beforeEach(() => {
    mockClearAgentPermissions.mockReset().mockResolvedValue(undefined);
    mockAssertAgentNameFree.mockReset().mockResolvedValue(undefined);
    mockAssertNoAgentToken.mockReset().mockResolvedValue(undefined);
  });

  it('accepts a free name', async () => {
    await action.handler(makeCtx({ name: 'my-agent' }).ctx);
    expect(mockAssertAgentNameFree).toHaveBeenCalledWith('my-agent');
    expect(mockAssertNoAgentToken).toHaveBeenCalledWith('my-agent');
  });

  it('fails before anything is published when permissions cannot be cleared', async () => {
    mockClearAgentPermissions.mockRejectedValue(new Error('approval-service is down'));
    await expect(action.handler(makeCtx({ name: 'my-agent' }).ctx)).rejects.toThrow('is down');
  });

  it('refuses a taken name, and leaves the permissions of its agent alone', async () => {
    mockAssertAgentNameFree.mockRejectedValue(new Error('already exists'));
    await expect(action.handler(makeCtx({ name: 'taken' }).ctx)).rejects.toThrow('already exists');
    expect(mockClearAgentPermissions).not.toHaveBeenCalled();
  });

  it('refuses a name with a leftover token', async () => {
    mockAssertNoAgentToken.mockRejectedValue(new Error('left over'));
    await expect(action.handler(makeCtx({ name: 'old' }).ctx)).rejects.toThrow('left over');
  });

  it('runs before the template mints a key or publishes a repo', () => {
    const template = fs.readFileSync(
      path.resolve(__dirname, '../../../../../../catalog/templates/ai-agent-kagent/template.yaml'),
      'utf8',
    );
    const actions = [...template.matchAll(/^ +action: (\S+)$/gm)].map(m => m[1]);
    const check = actions.indexOf('idp:check-agent-name');
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(actions.indexOf('idp:provision-litellm-key'));
    expect(check).toBeLessThan(actions.indexOf('publish:github'));
  });
});
