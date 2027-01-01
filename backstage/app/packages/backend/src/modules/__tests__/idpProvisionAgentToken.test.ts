import * as fs from 'fs';
import * as path from 'path';

import type { ActionContext } from '@backstage/plugin-scaffolder-node';

const mockApplyAgentToken = jest.fn();
jest.mock('../agentToken', () => ({
  applyAgentToken: (...args: any[]) => mockApplyAgentToken(...args),
}));

import { APP_TOOLS, createProvisionAgentTokenAction } from '../idpProvisionAgentToken';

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

  beforeEach(() => {
    mockApplyAgentToken.mockReset().mockResolvedValue(undefined);
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it.each(['production', 'test'])('writes the Secret into services-dev (NODE_ENV=%s)', async env => {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: env };
    const { ctx, outputs } = makeCtx({ serviceName: 'my-app', tools: ['catalog_search'] });
    await action.handler(ctx);
    expect(mockApplyAgentToken).toHaveBeenCalledWith('my-app', ['catalog_search'], 'services-dev');
    expect(outputs).toEqual({ secretStorageLocation: 'services-dev/my-app-gateway-token' });
  });

  // Any signed-in user can register a template that calls this action.
  it.each(['scaffold_service', 'sync_app', '*'])('refuses the tool %s', async tool => {
    const { ctx } = makeCtx({ serviceName: 'my-app', tools: ['catalog_search', tool] });
    await expect(action.handler(ctx)).rejects.toThrow(`Apps can't have these tools: ${tool}.`);
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
  });

  it('allows exactly the tools the LangGraph template asks for', () => {
    const template = fs.readFileSync(
      path.resolve(__dirname, '../../../../../../catalog/templates/langgraph-agent/template.yaml'),
      'utf8',
    );
    const step = /action: idp:provision-agent-token[\s\S]*?tools:\n((?: +- \w+\n)+)/.exec(template)!;
    expect([...step[1].matchAll(/- (\w+)/g)].map(m => m[1]).sort()).toEqual([...APP_TOOLS].sort());
  });

  it('fails when the token cannot be written', async () => {
    mockApplyAgentToken.mockRejectedValue(new Error('AGENT_TOKEN_SIGNING_KEY is not set'));
    const { ctx, outputs } = makeCtx({ serviceName: 'my-app', tools: ['catalog_search'] });
    await expect(action.handler(ctx)).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY/);
    expect(outputs).toEqual({});
  });
});
