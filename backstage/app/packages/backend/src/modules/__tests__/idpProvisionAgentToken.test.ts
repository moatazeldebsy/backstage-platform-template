import type { ActionContext } from '@backstage/plugin-scaffolder-node';

const mockApplyAgentToken = jest.fn();
const mockAssertAgentNameFree = jest.fn();
const mockSignAgentToken = jest.fn();
jest.mock('../agentToken', () => ({
  applyAgentToken: (...args: any[]) => mockApplyAgentToken(...args),
  assertAgentNameFree: (...args: any[]) => mockAssertAgentNameFree(...args),
  signAgentToken: (...args: any[]) => mockSignAgentToken(...args),
}));
jest.mock('../kubeconfig', () => ({ ensureKubeconfig: jest.fn(), kubeEnv: {} }));

const mockProvisionAwsSecret = jest.fn();
jest.mock('../idpProvisionSecret', () => ({
  provisionAwsSecret: (...args: any[]) => mockProvisionAwsSecret(...args),
}));

import { createProvisionAgentTokenAction } from '../idpProvisionAgentToken';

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

const ORIGINAL_ENV = process.env;

describe('idp:provision-agent-token', () => {
  const action = createProvisionAgentTokenAction();
  const input = { serviceName: 'my-app', tools: ['catalog_search'] };

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = { ...ORIGINAL_ENV };
    mockSignAgentToken.mockReturnValue('header.claims.signature');
    mockProvisionAwsSecret.mockResolvedValue({ secretArn: 'arn:aws:secretsmanager:x' });
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('writes the Secret into services-dev locally', async () => {
    const { ctx, outputs } = makeCtx(input);
    await action.handler(ctx);
    expect(mockAssertAgentNameFree).toHaveBeenCalledWith('my-app');
    expect(mockApplyAgentToken).toHaveBeenCalledWith('my-app', ['catalog_search'], 'services-dev');
    expect(mockProvisionAwsSecret).not.toHaveBeenCalled();
    expect(outputs).toEqual({ secretStorageLocation: 'local-secret:services-dev/my-app-gateway-token' });
  });

  it('writes the header value to Secrets Manager on AWS, and logs no token', async () => {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: 'production' };
    const { ctx, outputs } = makeCtx(input);
    await action.handler(ctx);
    expect(mockProvisionAwsSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        secretPath: 'idp-mvp/services/my-app/MCP_GATEWAY_AUTHORIZATION',
        secretValue: 'Bearer header.claims.signature',
      }),
    );
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
    expect(outputs).toEqual({ secretStorageLocation: 'arn:aws:secretsmanager:x' });
    expect(JSON.stringify((ctx.logger.info as jest.Mock).mock.calls)).not.toContain('header.claims');
  });

  it.each(['production', 'test'])('issues nothing for a name that is taken (NODE_ENV=%s)', async env => {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: env };
    mockAssertAgentNameFree.mockRejectedValue(new Error("'cost-agent' is reserved"));
    const { ctx } = makeCtx({ ...input, serviceName: 'cost-agent' });
    await expect(action.handler(ctx)).rejects.toThrow(/reserved/);
    expect(mockSignAgentToken).not.toHaveBeenCalled();
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
  });

  it('fails when signing fails', async () => {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: 'production' };
    mockSignAgentToken.mockImplementation(() => {
      throw new Error('AGENT_TOKEN_SIGNING_KEY is not set');
    });
    await expect(action.handler(makeCtx(input).ctx)).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY/);
    expect(mockProvisionAwsSecret).not.toHaveBeenCalled();
  });
});
