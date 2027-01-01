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
  applyAgentToken: (...args: any[]) => mockApplyAgentToken(...args),
  assertAgentNameFree: (...args: any[]) => mockAssertAgentNameFree(...args),
  assertNoAgentToken: (...args: any[]) => mockAssertNoAgentToken(...args),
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

function succeedOn(matcher: (args: string[]) => boolean, stdout = '', stderr = '') {
  mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
    if (matcher(args)) cb(null, { stdout, stderr });
    else cb(new Error(`unexpected kubectl invocation: ${args.join(' ')}`));
  });
}

describe('idp:deploy-agent', () => {
  const action = createDeployAgentAction();

  beforeEach(() => {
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

    expect(mockWriteSecureTempFile).toHaveBeenCalledTimes(1);
    const [prefix, filename] = mockWriteSecureTempFile.mock.calls[0];
    expect(prefix).toBe('agent');
    expect(filename).toBe('my-agent.yaml');

    const applyCall = mockExecFile.mock.calls.find(c => c[1][0] === 'create');
    expect(applyCall).toBeDefined();
    // Array args, not a single interpolated string — this is what closes the
    // shell-injection risk that used to exist via `name` in the tmpFile path.
    expect(applyCall![1]).toEqual(['create', '--save-config', '-f', '/tmp/mock-secure-dir/my-agent.yaml']);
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

  it('writes the token for exactly the agent\'s tools before creating the agent', async () => {
    succeedOn(() => true);
    mockApplyAgentToken.mockImplementation(async () => expect(created()).toBe(false));
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent', enableScaffolding: true });
    await action.handler(ctx);
    expect(mockApplyAgentToken).toHaveBeenCalledWith(
      'my-agent',
      ['catalog_search', 'get_service_metrics', 'scaffold_service', 'list_deployments'],
      'kagent',
    );
    expect(created()).toBe(true);
  });

  it('creates no agent when its token cannot be issued', async () => {
    succeedOn(() => true);
    mockApplyAgentToken.mockRejectedValue(new Error('AGENT_TOKEN_SIGNING_KEY is not set'));
    const { ctx } = makeCtx({ name: 'my-agent', description: 'test agent' });
    await expect(action.handler(ctx)).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY/);
    expect(created()).toBe(false);
  });

  it('issues no token to an agent without tools', async () => {
    succeedOn(() => true);
    const { ctx } = makeCtx({ name: 'my-agent', description: 'x', enableCatalogSearch: false, enableMetrics: false });
    await action.handler(ctx);
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
    expect(created()).toBe(true);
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
  const action = createCheckAgentNameAction();

  beforeEach(() => {
    mockAssertAgentNameFree.mockReset().mockResolvedValue(undefined);
    mockAssertNoAgentToken.mockReset().mockResolvedValue(undefined);
  });

  it('accepts a free name', async () => {
    await action.handler(makeCtx({ name: 'my-agent' }).ctx);
    expect(mockAssertAgentNameFree).toHaveBeenCalledWith('my-agent');
    expect(mockAssertNoAgentToken).toHaveBeenCalledWith('my-agent');
  });

  it('refuses a taken name', async () => {
    mockAssertAgentNameFree.mockRejectedValue(new Error('already exists'));
    await expect(action.handler(makeCtx({ name: 'taken' }).ctx)).rejects.toThrow('already exists');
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
