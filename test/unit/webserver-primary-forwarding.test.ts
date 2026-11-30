import zlib from 'zlib';
import http from 'http';
import { webserver } from '../../lib/hybrid-sdk/common/http/webserver';
import { overloadHttpRequestWithConnectionDetailsMiddleware } from '../../lib/hybrid-sdk/server/routesHandlers/httpRequestHandler';
import { makeStreamingRequestToDownstream } from '../../lib/hybrid-sdk/http/request';
import { getSocketConnections } from '../../lib/hybrid-sdk/server/socket';
import request from 'supertest';

const LARGE_BODY = Buffer.alloc(2014, 0x61);

jest.mock('../../lib/hybrid-sdk/server/socket', () => {
  const originalModule = jest.requireActual(
    '../../lib/hybrid-sdk/server/socket',
  );
  return {
    __esModule: true,
    ...originalModule,
    getSocketConnections: jest.fn(),
  };
});

jest.mock('../../lib/hybrid-sdk/http/request');

jest.mock('node:os', () => {
  const originalModule = jest.requireActual('node:os');
  return {
    __esModule: true,
    ...originalModule,
    hostname: jest.fn(),
  };
});

const mockedMakeStreamingRequest =
  makeStreamingRequestToDownstream as jest.Mock;
const mockedGetSocketConnections = getSocketConnections as jest.Mock;
const mockedHostname = require('node:os').hostname as jest.Mock;

describe('pod-to-primary forwarding of inflated request bodies', () => {
  let app;
  let server;

  beforeAll(() => {
    ({ app, server } = webserver({ port: 0 }, 0));
    app.all(
      '/broker/:token/*',
      overloadHttpRequestWithConnectionDetailsMiddleware,
    );
  });

  afterAll((done) => {
    server.close(done);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockedHostname.mockReturnValue('broker-snyk-server-v2-1-1');
    mockedGetSocketConnections.mockReturnValue(new Map());
    mockedMakeStreamingRequest.mockResolvedValue({
      statusCode: 200,
      headers: {},
      pipe: (r) => r.end(),
    });
  });

  const expectForwardedDecodedBody = (forwardedArg, originalBody: Buffer) => {
    expect(forwardedArg.body).toEqual(originalBody);
    expect(forwardedArg.headers['content-encoding']).toBeUndefined();
    expect(forwardedArg.headers['transfer-encoding']).toBeUndefined();
    expect(forwardedArg.headers['content-length']).toEqual(
      String(originalBody.length),
    );
  };

  it('forwards gzip fixed-length POST with corrected headers', async () => {
    const compressed = zlib.gzipSync(LARGE_BODY);
    await request(app)
      .post('/broker/no-such-token/path')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/octet-stream')
      .send(compressed);

    expect(mockedMakeStreamingRequest).toHaveBeenCalledTimes(1);
    expectForwardedDecodedBody(
      mockedMakeStreamingRequest.mock.calls[0][0],
      LARGE_BODY,
    );
  });

  it('forwards gzip chunked POST with corrected headers', async () => {
    const compressed = zlib.gzipSync(LARGE_BODY);
    const port = (server.address() as { port: number }).port;
    const mid = Math.floor(compressed.length / 2);
    const chunk1 = compressed.subarray(0, mid);
    const chunk2 = compressed.subarray(mid);

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/broker/no-such-token/path',
          method: 'POST',
          headers: {
            'Content-Encoding': 'gzip',
            'Content-Type': 'application/octet-stream',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          res.on('data', () => {});
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
      req.write(chunk1);
      req.write(chunk2);
      req.end();
    });

    expect(mockedMakeStreamingRequest).toHaveBeenCalledTimes(1);
    expectForwardedDecodedBody(
      mockedMakeStreamingRequest.mock.calls[0][0],
      LARGE_BODY,
    );
  });
});
