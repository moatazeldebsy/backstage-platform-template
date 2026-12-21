import type { ActionContext } from '@backstage/plugin-scaffolder-node';
import type { ScmIntegrations } from '@backstage/integration';

jest.mock('@backstage/integration', () => ({
  DefaultGithubCredentialsProvider: {
    fromIntegrations: jest.fn().mockReturnValue({ getCredentials: jest.fn() }),
  },
  ScmIntegrations: {},
}));

import { createQualityEvidenceRefAction } from '../idpQualityEvidenceRef';
import { DefaultGithubCredentialsProvider } from '@backstage/integration';

const mockGetCredentials = (DefaultGithubCredentialsProvider.fromIntegrations as jest.Mock)(
  undefined,
).getCredentials as jest.Mock;

const SHA = '0123456789abcdef0123456789abcdef01234567';

function makeCtx(input: Record<string, unknown>) {
  return {
    input,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    output: jest.fn(),
  } as unknown as ActionContext<any, any, any>;
}

function mockFetch(response: { ok: boolean; status?: number; body?: unknown }) {
  const fetchMock = jest.fn().mockResolvedValue({
    ok: response.ok,
    status: response.status ?? (response.ok ? 200 : 500),
    json: async () => response.body,
    text: async () => JSON.stringify(response.body ?? ''),
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('idp:quality-evidence-ref', () => {
  const action = createQualityEvidenceRefAction({ integrations: {} as ScmIntegrations });

  beforeEach(() => {
    mockGetCredentials.mockReset().mockResolvedValue({ token: 'gh-integration-token' });
  });

  it('pins the action to the latest commit that touched it on the default branch', async () => {
    const fetchMock = mockFetch({ ok: true, body: [{ sha: SHA }] });
    const ctx = makeCtx({ platformRepo: 'acme/platform' });
    await action.handler(ctx);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/acme/platform/commits?path=.github%2Factions%2Fquality-evidence&per_page=1',
    );
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('token gh-integration-token');
    expect(ctx.output).toHaveBeenCalledWith('sha', SHA);
    expect(ctx.output).toHaveBeenCalledWith(
      'uses',
      `acme/platform/.github/actions/quality-evidence@${SHA}`,
    );
  });

  it('fails when the platform repo has no quality-evidence action', async () => {
    mockFetch({ ok: true, body: [] });
    await expect(action.handler(makeCtx({ platformRepo: 'acme/platform' }))).rejects.toThrow(
      /No commit in acme\/platform touches \.github\/actions\/quality-evidence/,
    );
  });

  it('fails on a GitHub API error instead of publishing an unpinned workflow', async () => {
    mockFetch({ ok: false, status: 404, body: { message: 'Not Found' } });
    await expect(action.handler(makeCtx({ platformRepo: 'acme/platform' }))).rejects.toThrow(
      /GitHub returned 404/,
    );
  });

  it('rejects a response whose sha is not a full commit SHA', async () => {
    mockFetch({ ok: true, body: [{ sha: 'main' }] });
    await expect(action.handler(makeCtx({ platformRepo: 'acme/platform' }))).rejects.toThrow(
      /not a commit SHA/,
    );
  });

  it.each(['acme', 'acme/platform/extra', 'acme/../x', ''])(
    'rejects platformRepo %p that is not owner/repo',
    async platformRepo => {
      const fetchMock = mockFetch({ ok: true, body: [{ sha: SHA }] });
      await expect(action.handler(makeCtx({ platformRepo }))).rejects.toThrow(/owner\/repo/);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
