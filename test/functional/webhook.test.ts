const PORT = 9999;
process.env.BROKER_SERVER_URL = `http://localhost:${PORT}`;
import zlib from 'zlib';
import path from 'path';
import { axiosClient } from '../setup/axios-client';
import {
  BrokerClient,
  closeBrokerClient,
  createBrokerClient,
  waitForBrokerServerConnection,
} from '../setup/broker-client';
import {
  BrokerServer,
  closeBrokerServer,
  createBrokerServer,
  waitForBrokerClientConnection,
} from '../setup/broker-server';
import { TestWebServer, createTestWebServer } from '../setup/test-web-server';
import { DEFAULT_TEST_WEB_SERVER_PORT } from '../setup/constants';
import { maskToken } from '../../lib/hybrid-sdk/common/utils/token';
import { isUUID } from '../../lib/hybrid-sdk/common/utils/uuid';

const fixtures = path.resolve(__dirname, '..', 'fixtures');
const serverAccept = path.join(fixtures, 'server', 'filters-webhook.json');
const clientAccept = path.join(fixtures, 'client', 'filters-webhook.json');

describe('proxy requests originating from behind the broker client', () => {
  let tws: TestWebServer;
  let bs: BrokerServer;
  let bc: BrokerClient;
  let brokerToken: string;
  let serverMetadata: unknown;
  process.env.API_BASE_URL = `http://localhost:${DEFAULT_TEST_WEB_SERVER_PORT}`;

  beforeAll(async () => {
    tws = await createTestWebServer();

    bs = await createBrokerServer({ port: PORT, filters: serverAccept });

    bc = await createBrokerClient({
      brokerServerUrl: `http://localhost:${bs.port}`,
      brokerToken: 'broker-token-12345',
      filters: clientAccept,
      type: 'client',
    });
    ({ brokerToken } = await waitForBrokerClientConnection(bs));
  });

  afterAll(async () => {
    await tws.server.close();
    await closeBrokerClient(bc);
    await closeBrokerServer(bs);
    delete process.env.BROKER_SERVER_URL;
  });

  it('server identifies self to client', async () => {
    serverMetadata = await waitForBrokerServerConnection(bc);

    expect(brokerToken).toEqual('broker-token-12345');
    expect(serverMetadata).toMatchObject({
      capabilities: ['receive-post-streams'],
    });
  });

  it('successfully broker Webhook call via tunnel', async () => {
    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-123456789abc`,
      { some: { example: 'json' } },
    );

    expect(response.status).toEqual(200);
    expect(response.data).toStrictEqual('Received webhook via websocket');
  });

  it('successfully broker gzip webhook via tunnel', async () => {
    const jsonBody = Buffer.from(
      JSON.stringify({ some: { example: 'x'.repeat(1500) } }),
    );
    const compressed = zlib.gzipSync(jsonBody);
    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-123456789abc`,
      compressed,
      {
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
      },
    );

    expect(response.status).toEqual(200);
    expect(response.data).toStrictEqual('Received webhook via websocket');
  });

  it('echoes snyk-request-id on responses even when the caller omits it', async () => {
    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-123456789abc`,
      { some: { example: 'json' } },
    );

    expect(response.status).toEqual(200);
    expect(isUUID(response.headers['snyk-request-id'])).toBe(true);
  });

  it('preserves a caller-supplied snyk-request-id', async () => {
    const supplied = '22222222-2222-4222-8222-222222222222';
    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-123456789abc`,
      { some: { example: 'json' } },
      { headers: { 'snyk-request-id': supplied } },
    );

    expect(response.status).toEqual(200);
    expect(response.headers['snyk-request-id']).toEqual(supplied);
  });

  it('successfully broker gzip webhook via API', async () => {
    await closeBrokerServer(bs);

    const jsonBody = Buffer.from(
      JSON.stringify({ some: { example: 'x'.repeat(1500) } }),
    );
    const compressed = zlib.gzipSync(jsonBody);
    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-000000000000`,
      compressed,
      {
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
      },
    );

    expect(response.status).toEqual(200);
    expect(response.data).toStrictEqual('Received webhook via API');
  });

  it('successfully broker Webhook call via API', async () => {
    await closeBrokerServer(bs);

    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-000000000000`,
      { some: { example: 'json' } },
    );

    expect(response.status).toEqual(200);
    expect(response.data).toStrictEqual('Received webhook via API');
  });

  it('echoes broker snyk-request-id on HTTP fallback response even when caller omits it', async () => {
    await closeBrokerServer(bs);

    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-000000000000`,
      { some: { example: 'json' } },
    );

    expect(response.status).toEqual(200);
    expect(isUUID(response.headers['snyk-request-id'])).toBe(true);
  });

  it('preserves caller-supplied snyk-request-id on HTTP fallback response', async () => {
    await closeBrokerServer(bs);
    const supplied = '33333333-3333-4333-8333-333333333333';

    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/12345678-1234-1234-1234-000000000000`,
      { some: { example: 'json' } },
      { headers: { 'snyk-request-id': supplied } },
    );

    expect(response.status).toEqual(200);
    expect(response.headers['snyk-request-id']).toEqual(supplied);
  });

  it('successfully broker injects x-snyk-broker header to Webhook calls', async () => {
    await closeBrokerServer(bs);

    const response = await axiosClient.post(
      `http://localhost:${bc.port}/webhook/github/return-req-headers`,
      { some: { example: 'json' } },
    );

    expect(response.status).toEqual(200);
    expect(response.data['x-snyk-broker']).toStrictEqual(
      maskToken('broker-token-12345'),
    );
  });
});
