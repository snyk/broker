import { prepareRequest } from '../../../../lib/broker-workload/prepareRequest';
import {
  gitHubTreeCheckNeeded,
  validateGitHubTreePayload,
} from '../../../../lib/hybrid-sdk/client/scm';

jest.mock('../../../../lib/logs/logger');
jest.mock('../../../../lib/hybrid-sdk/client/scm', () => ({
  gitHubCommitSigningEnabled: jest.fn(() => false),
  gitHubTreeCheckNeeded: jest.fn(() => false),
  signGitHubCommit: jest.fn(),
  validateGitHubTreePayload: jest.fn(),
}));

const mockGitHubTreeCheckNeeded = jest.mocked(gitHubTreeCheckNeeded);
const mockValidateGitHubTreePayload = jest.mocked(validateGitHubTreePayload);

beforeEach(() => {
  jest.clearAllMocks();
  mockGitHubTreeCheckNeeded.mockReturnValue(false);
  mockValidateGitHubTreePayload.mockReset();
});

describe('prepareRequest — requestId propagation', () => {
  const baseResult = { url: 'https://example.com/path' } as any;
  const baseOptions = {
    config: { removeXForwardedHeaders: 'false', universalBrokerEnabled: false },
  } as any;
  const logContext: any = {};

  it('propagates requestId from payload onto the prepared request', async () => {
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const payload = {
      method: 'GET',
      url: '/path',
      headers: { 'snyk-request-id': id },
      requestId: id,
    };
    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );
    expect(req.requestId).toBe(id);
  });

  it('req.requestId matches snyk-request-id header after prepare', async () => {
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const payload = {
      method: 'POST',
      url: '/path',
      headers: { 'snyk-request-id': id },
      requestId: id,
    };
    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );
    expect(req.requestId).toBe(id);
    expect(req.headers['snyk-request-id']).toBe(id);
  });
});

describe('prepareRequest — downstream x-request-id mirror', () => {
  const baseResult = { url: 'https://example.com/path' } as any;
  const baseOptions = {
    config: { removeXForwardedHeaders: 'false', universalBrokerEnabled: false },
  } as any;
  const logContext: any = {};

  it('mirrors snyk-request-id onto x-request-id when x-request-id is absent', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const payload = {
      method: 'GET',
      url: '/path',
      headers: { 'snyk-request-id': id },
    };
    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );
    expect(req.headers['snyk-request-id']).toBe(id);
    expect(req.headers['x-request-id']).toBe(id);
  });

  it('preserves an existing x-request-id', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const payload = {
      method: 'GET',
      url: '/path',
      headers: { 'snyk-request-id': id, 'x-request-id': 'preexisting-id' },
    };
    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );
    expect(req.headers['x-request-id']).toBe('preexisting-id');
    expect(req.headers['snyk-request-id']).toBe(id);
  });

  it('does not synthesise x-request-id when snyk-request-id is absent', async () => {
    const payload = {
      method: 'GET',
      url: '/path',
      headers: {},
    };
    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );
    expect(req.headers['x-request-id']).toBeUndefined();
  });
});

describe('prepareRequest — request content-encoding', () => {
  const baseResult = { url: 'https://example.com/path' } as any;
  const baseOptions = {
    config: { removeXForwardedHeaders: 'false', universalBrokerEnabled: false },
  } as any;
  const logContext: any = {};

  // The broker server inflates a gzipped request body but leaves
  // content-encoding in place, so by the time we relay it the header is a lie.
  // Forwarding it makes the downstream SCM gunzip plaintext and fail with
  // "fatal: zlib error inflating request, result -3".
  const packBody = '0032want deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n0000';

  it('removes content-encoding from a relayed request body', async () => {
    const payload = {
      method: 'POST',
      url: '/repo.git/git-upload-pack',
      headers: {
        'content-encoding': 'gzip',
        'content-type': 'application/x-git-upload-pack-request',
      },
      body: packBody,
    };

    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(req.headers['content-encoding']).toBeUndefined();
  });

  it('removes content-encoding regardless of header casing', async () => {
    const payload = {
      method: 'POST',
      url: '/repo.git/git-upload-pack',
      headers: { 'Content-Encoding': 'GZIP' },
      body: packBody,
    };

    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(req.headers['Content-Encoding']).toBeUndefined();
    expect(req.headers['content-encoding']).toBeUndefined();
  });

  it('sets content-length to the inflated body size once content-encoding is gone', async () => {
    const payload = {
      method: 'POST',
      url: '/repo.git/git-upload-pack',
      headers: { 'content-encoding': 'gzip', 'content-length': '39' },
      body: packBody,
    };

    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(req.headers['content-encoding']).toBeUndefined();
    expect(req.headers['Content-Length']).toBe(Buffer.byteLength(packBody));
  });

  it.each(['client', 'server'])(
    'removes content-encoding on the %s leg',
    async (socketType) => {
      const payload = {
        method: 'POST',
        url: '/repo.git/git-upload-pack',
        headers: { 'content-encoding': 'gzip' },
        body: packBody,
      };

      const { req } = await prepareRequest(
        { ...baseResult },
        payload,
        logContext,
        baseOptions,
        'tok',
        socketType,
      );

      expect(req.headers['content-encoding']).toBeUndefined();
    },
  );

  it('keeps accept-encoding so downstream responses can still be compressed', async () => {
    const payload = {
      method: 'POST',
      url: '/repo.git/git-upload-pack',
      headers: {
        'accept-encoding': 'gzip, deflate',
        'content-encoding': 'gzip',
      },
      body: packBody,
    };

    const { req } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(req.headers['accept-encoding']).toBe('gzip, deflate');
    expect(req.headers['content-encoding']).toBeUndefined();
  });
});

describe('prepareRequest', () => {
  describe('request framing', () => {
    const result = { url: 'https://example.com/path' } as any;
    const options = {
      config: {
        removeXForwardedHeaders: 'false',
        universalBrokerEnabled: false,
      },
    } as any;

    it('replaces mixed-case incoming framing headers with the body byte length', async () => {
      const body = Buffer.from('alpha-β-omega');
      const { req } = await prepareRequest(
        { ...result },
        {
          method: 'POST',
          url: '/path',
          headers: {
            'Transfer-Encoding': 'chunked',
            'TRANSFER-ENCODING': 'chunked',
            'content-length': '999',
            'CONTENT-LENGTH': '999',
          },
          body,
        },
        {},
        options,
        'tok',
        'client',
      );

      expect(req.headers).toEqual(
        expect.objectContaining({ 'Content-Length': body.length }),
      );
      expect(
        Object.keys(req.headers).filter((header) =>
          ['content-length', 'transfer-encoding'].includes(
            header.toLowerCase(),
          ),
        ),
      ).toEqual(['Content-Length']);
    });

    it('uses the transformed form body byte length', async () => {
      const body = JSON.stringify({ message: 'β + space' });
      const { req } = await prepareRequest(
        { ...result },
        {
          method: 'POST',
          url: '/path',
          headers: {
            'x-broker-content-type': 'application/x-www-form-urlencoded',
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          },
          body,
        },
        {},
        options,
        'tok',
        'client',
      );

      expect(req.body).toBe('message=%CE%B2+%2B+space');
      expect(req.headers['Content-Length']).toBe(Buffer.byteLength(req.body));
      expect(req.headers['transfer-encoding']).toBeUndefined();
    });

    it('keeps an explicit zero length for a request without a body', async () => {
      const { req } = await prepareRequest(
        { ...result },
        {
          method: 'GET',
          url: '/path',
          headers: { 'transfer-encoding': 'chunked' },
        },
        {},
        options,
        'tok',
        'client',
      );

      expect(req.body).toBeUndefined();
      expect(req.headers['Content-Length']).toBe(0);
      expect(req.headers['transfer-encoding']).toBeUndefined();
    });
  });
});

describe('prepareRequest — GitHub create tree validation', () => {
  const baseResult = {
    url: 'https://api.github.com/repos/owner/repo/git/trees',
  } as any;
  const baseOptions = {
    config: { removeXForwardedHeaders: 'false', universalBrokerEnabled: false },
  } as any;
  const logContext: any = {};
  const treeBody = JSON.stringify({
    base_tree: '0000000000000000000000000000000000000000',
    tree: [
      {
        path: 'config/malicious_link',
        mode: '120000',
        type: 'blob',
        content: '/etc/passwd',
      },
    ],
  });

  it('returns the existing preparation error when tree validation fails', async () => {
    mockGitHubTreeCheckNeeded.mockReturnValue(true);
    mockValidateGitHubTreePayload.mockImplementation(() => {
      throw new Error(
        'Symlinks are not allowed in GitHub tree payload: config/malicious_link',
      );
    });
    const payload = {
      method: 'POST',
      url: '/repos/owner/repo/git/trees',
      headers: {},
      body: treeBody,
    };

    const { error } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(error).toEqual({
      status: 401,
      errorMsg:
        'Symlinks are not allowed in GitHub tree payload: config/malicious_link',
    });
    expect(mockValidateGitHubTreePayload).toHaveBeenCalledWith(treeBody);
  });

  it('returns no preparation error when tree validation succeeds', async () => {
    mockGitHubTreeCheckNeeded.mockReturnValue(true);
    const payload = {
      method: 'POST',
      url: '/repos/owner/repo/git/trees',
      headers: {},
      body: treeBody,
    };

    const { error } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(error).toBeNull();
    expect(mockValidateGitHubTreePayload).toHaveBeenCalledWith(treeBody);
  });

  it('does not validate tree payloads when the commit-signing check is disabled', async () => {
    const payload = {
      method: 'POST',
      url: '/repos/owner/repo/git/trees',
      headers: {},
      body: treeBody,
    };

    const { error } = await prepareRequest(
      { ...baseResult },
      payload,
      logContext,
      baseOptions,
      'tok',
      'client',
    );

    expect(error).toBeNull();
    expect(mockValidateGitHubTreePayload).not.toHaveBeenCalled();
  });
});
