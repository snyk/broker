import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  BrokerClient,
  closeBrokerClient,
  createBrokerClient,
} from '../setup/broker-client';
import {
  BrokerServer,
  closeBrokerServer,
  createBrokerServer,
  waitForBrokerClientConnections,
} from '../setup/broker-server';
import { TestWebServer, createTestWebServer } from '../setup/test-web-server';

const fixtures = path.resolve(__dirname, '..', 'fixtures');
const serverAccept = path.join(fixtures, 'server', 'filters.json');

describe('HTTP request framing', () => {
  describe('broker client', () => {
    let testWebServer: TestWebServer;
    let brokerServer: BrokerServer;
    let brokerClient: BrokerClient;
    let filterDirectory: string;
    const token = 'request-framing-token';
    const environmentKeys = [
      'BROKER_SERVER_URL',
      'BROKER_HA_MODE_ENABLED',
      'PORT',
      'RES_BODY_URL_SUB',
      'UNIVERSAL_BROKER_ENABLED',
    ] as const;
    const originalEnvironment = Object.fromEntries(
      environmentKeys.map((key) => [key, process.env[key]]),
    );

    beforeAll(async () => {
      process.env.PORT = '';
      process.env.UNIVERSAL_BROKER_ENABLED = '';
      process.env.BROKER_HA_MODE_ENABLED = '';
      process.env.RES_BODY_URL_SUB = '';
      testWebServer = await createTestWebServer({ port: 19000 });
      filterDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'broker-request-framing-'),
      );
      const framingFilters = path.join(filterDirectory, 'filters.json');
      fs.writeFileSync(
        framingFilters,
        JSON.stringify({
          private: [
            {
              path: '/echo-body',
              method: 'POST',
              origin: `http://127.0.0.1:${testWebServer.port}`,
            },
          ],
          public: [],
        }),
      );
      brokerServer = await createBrokerServer({
        port: 9999,
        filters: serverAccept,
      });
      process.env.BROKER_SERVER_URL = `http://localhost:${brokerServer.port}`;
      brokerClient = await createBrokerClient({
        brokerServerUrl: process.env.BROKER_SERVER_URL,
        brokerToken: token,
        filters: framingFilters,
        type: 'client',
      });
      await waitForBrokerClientConnections(brokerServer, 2);
    });

    afterAll(async () => {
      if (brokerClient) await closeBrokerClient(brokerClient);
      if (brokerServer) await closeBrokerServer(brokerServer);
      if (testWebServer) {
        await new Promise<void>((resolve) =>
          testWebServer.server.close(() => resolve()),
        );
      }
      if (filterDirectory) fs.rmSync(filterDirectory, { recursive: true });
      for (const key of environmentKeys) {
        const originalValue = originalEnvironment[key];
        if (originalValue === undefined) delete process.env[key];
        else process.env[key] = originalValue;
      }
    });

    describe('chunked requests', () => {
      it('delivers exact body bytes with valid downstream framing', async () => {
        const expectedBody = Buffer.from('alpha-β-omega');
        const receivedBodies: Buffer[] = [];
        const receivedHeaders: http.IncomingHttpHeaders[] = [];
        const observeRequest = (request: http.IncomingMessage) => {
          receivedHeaders.push(request.headers);
          const chunks: Buffer[] = [];
          request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          request.on('end', () => receivedBodies.push(Buffer.concat(chunks)));
        };
        testWebServer.server.on('request', observeRequest);

        try {
          const sendRequest = (framingHeaders: Record<string, string>) =>
            new Promise<{
              status: number | undefined;
              headers: http.IncomingHttpHeaders;
              body: Buffer;
            }>((resolve, reject) => {
              const request = http.request(
                `http://localhost:${brokerServer.port}/broker/${token}/echo-body`,
                {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/octet-stream',
                    'x-request-id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    ...framingHeaders,
                  },
                },
                (incomingResponse) => {
                  const chunks: Buffer[] = [];
                  incomingResponse.on('data', (chunk) =>
                    chunks.push(Buffer.from(chunk)),
                  );
                  incomingResponse.on('end', () =>
                    resolve({
                      status: incomingResponse.statusCode,
                      headers: incomingResponse.headers,
                      body: Buffer.concat(chunks),
                    }),
                  );
                  incomingResponse.on('error', reject);
                },
              );
              request.on('error', reject);
              request.setTimeout(15000, () =>
                request.destroy(new Error('timeout')),
              );
              request.write(expectedBody.subarray(0, 6));
              request.write(expectedBody.subarray(6, 8));
              request.end(expectedBody.subarray(8));
            });

          const response = await sendRequest({
            'transfer-encoding': 'chunked',
          });
          expect(response.status).toBe(200);
          expect(receivedHeaders).toHaveLength(1);
          expect(receivedBodies).toEqual([expectedBody]);
          const downstreamHeaders = receivedHeaders[0];
          const contentLength = downstreamHeaders['content-length'];
          const transferEncoding = downstreamHeaders['transfer-encoding'];
          expect(
            contentLength !== undefined && transferEncoding !== undefined,
          ).toBe(false);
          if (contentLength !== undefined) {
            expect(contentLength).toBe(expectedBody.length.toString());
          } else {
            expect(transferEncoding).toBe('chunked');
          }
          expect(response.body).toEqual(expectedBody);
          expect(response.headers['snyk-request-id']).toBe(
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          );
        } finally {
          testWebServer.server.off('request', observeRequest);
        }
      });
    });
  });
});
