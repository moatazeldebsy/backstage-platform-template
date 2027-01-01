import { clearAgentPermissions } from '../agentPermissions';

const URL = 'http://approvals.test';
const saved = process.env.APPROVAL_SERVICE_DECIDER_TOKEN;
const fetchMock = jest.fn();

beforeEach(() => {
  process.env.APPROVAL_SERVICE_DECIDER_TOKEN = 'dt';
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  if (saved === undefined) delete process.env.APPROVAL_SERVICE_DECIDER_TOKEN;
  else process.env.APPROVAL_SERVICE_DECIDER_TOKEN = saved;
});

describe('clearAgentPermissions', () => {
  it('asks approval-service with the decider token', async () => {
    await clearAgentPermissions('my-agent', URL);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://approvals.test/agents/reset');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer dt');
    expect(JSON.parse(init.body)).toEqual({ agent: 'my-agent' });
  });

  // Nobody can have granted anything: every grant needs that token.
  it('does nothing without the approval layer (bootstrap-ai.sh without --adp)', async () => {
    delete process.env.APPROVAL_SERVICE_DECIDER_TOKEN;
    await clearAgentPermissions('my-agent', URL);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails when the URL is missing', async () => {
    await expect(clearAgentPermissions('my-agent', undefined)).rejects.toThrow(/approval-service/);
  });

  it('fails when approval-service does not answer', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(clearAgentPermissions('my-agent', URL)).rejects.toThrow(/my-agent.*ECONNREFUSED/);
  });

  it('says what to do when approval-service is too old', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    await expect(clearAgentPermissions('my-agent', URL)).rejects.toThrow(/HTTP 404.*bootstrap-ai\.sh/);
  });
});
