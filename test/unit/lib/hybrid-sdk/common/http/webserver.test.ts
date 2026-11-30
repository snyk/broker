import zlib from 'zlib';
import http from 'http';
import request from 'supertest';
import { webserver } from '../../../../../../lib/hybrid-sdk/common/http/webserver';

const LARGE_BODY = Buffer.alloc(2014, 0x61);

describe('webserver request body encoding headers', () => {
  let app;
  let server;

  beforeAll(() => {
    ({ app, server } = webserver({ port: 0 }, 0));
    app.all('/echo', (req, res) => {
      res.json({
        headers: req.headers,
        body: req.body?.toString('base64'),
        bodyUndefined: req.body === undefined,
      });
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  const expectDecodedGzipOrDeflate = (response, originalBody: Buffer) => {
    expect(Buffer.from(response.body.body, 'base64')).toEqual(originalBody);
    const headers = response.body.headers;
    expect(headers['content-encoding']).toBeUndefined();
    expect(headers['transfer-encoding']).toBeUndefined();
    expect(headers['content-length']).toEqual(String(originalBody.length));
  };

  it('C1: gzip fixed-length POST decodes body and fixes headers', async () => {
    const compressed = zlib.gzipSync(LARGE_BODY);
    const response = await request(app)
      .post('/echo')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/octet-stream')
      .send(compressed);

    expectDecodedGzipOrDeflate(response, LARGE_BODY);
  });

  it('C1: deflate fixed-length POST decodes body and fixes headers', async () => {
    const compressed = zlib.deflateSync(LARGE_BODY);
    const response = await request(app)
      .post('/echo')
      .set('Content-Encoding', 'deflate')
      .set('Content-Type', 'application/octet-stream')
      .send(compressed);

    expectDecodedGzipOrDeflate(response, LARGE_BODY);
  });

  it('C1: gzip chunked POST decodes body and fixes headers', async () => {
    const compressed = zlib.gzipSync(LARGE_BODY);
    const port = (server.address() as { port: number }).port;
    // Split gzipped body into two chunks for chunked transfer encoding
    const mid = Math.floor(compressed.length / 2);
    const chunk1 = compressed.subarray(0, mid);
    const chunk2 = compressed.subarray(mid);

    const responseBody = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/echo',
          method: 'POST',
          headers: {
            'Content-Encoding': 'gzip',
            'Content-Type': 'application/octet-stream',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => resolve(data));
        },
      );
      req.on('error', reject);
      req.write(chunk1);
      req.write(chunk2);
      req.end();
    });

    const parsed = JSON.parse(responseBody);
    expect(Buffer.from(parsed.body, 'base64')).toEqual(LARGE_BODY);
    expect(parsed.headers['content-encoding']).toBeUndefined();
    expect(parsed.headers['transfer-encoding']).toBeUndefined();
    expect(parsed.headers['content-length']).toEqual(String(LARGE_BODY.length));
  });

  it('C2: identity POST keeps bytes and content-length', async () => {
    const body = Buffer.from('plain-body');
    const response = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Length', String(body.length))
      .send(body);

    expect(Buffer.from(response.body.body, 'base64')).toEqual(body);
    expect(response.body.headers['content-encoding']).toBeUndefined();
    expect(response.body.headers['content-length']).toEqual(
      String(body.length),
    );
  });

  it('C2: stream content-type with gzip keeps encoding headers and no body', async () => {
    const response = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/vnd.broker.stream+octet-stream')
      .set('Content-Encoding', 'gzip')
      .set('Content-Length', '48')
      .send(Buffer.alloc(48));

    expect(response.body.bodyUndefined).toBe(true);
    expect(response.body.headers['content-encoding']).toEqual('gzip');
    expect(response.body.headers['content-length']).toEqual('48');
  });

  it('C2: GET with content-encoding gzip keeps header and no body', async () => {
    const response = await request(app)
      .get('/echo')
      .set('Content-Encoding', 'gzip');

    expect(response.body.bodyUndefined).toBe(true);
    expect(response.body.headers['content-encoding']).toEqual('gzip');
  });
});
