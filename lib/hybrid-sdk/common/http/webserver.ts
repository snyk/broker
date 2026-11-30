import express from 'express';
import bodyParser from 'body-parser';
import fs from 'fs';
import { log as logger } from '../../../logs/logger';
import { setRequestIdHeader } from './middleware/requestId';
import {
  maskToken,
  hashToken,
  extractBrokerTokenFromUrl,
  safeUrl,
} from '../utils/token';
import { createServer as createHttpServer } from 'http';
import { createServer as createHttpsServer } from 'https';

// bodyparser < 2 initializes req.body to {} for requests with no body. This
// breaks later serialization, so this pair of middlewares ensures that requests
// with no body have req.body = undefined. This matches the as-yet-unreleased
// bodyparser 2.x behaviour.
const EmptyBody = Symbol('Empty Body');
const markEmptyRequestBody = (req, res, next) => {
  req.body = req.body || EmptyBody;
  next();
};
const stripEmptyRequestBody = (req, res, next) => {
  if (req.body === EmptyBody) {
    delete req.body;
  }
  next();
};

const fixHeadersAfterInflatedBody = (req, res, next) => {
  if (!Buffer.isBuffer(req.body)) {
    return next();
  }
  const encoding = req.headers['content-encoding'];
  if (typeof encoding !== 'string') {
    return next();
  }
  const normalized = encoding.toLowerCase().trim();
  if (normalized !== 'gzip' && normalized !== 'deflate') {
    return next();
  }
  delete req.headers['content-encoding'];
  delete req.headers['transfer-encoding'];
  req.headers['content-length'] = String(req.body.length);
  next();
};

export const webserver = (config, altPort: number) => {
  let { httpsKey = null, httpsCert = null, port = 7341 } = config; // eslint-disable-line prefer-const
  const isHttp = !httpsKey && !httpsCert; // no https if there's no certs

  const app = express();

  app.disable('x-powered-by');

  app.use(setRequestIdHeader());
  app.use(markEmptyRequestBody);
  app.use(
    bodyParser.raw({
      type: (req) =>
        req.headers['content-type'] !==
        'application/vnd.broker.stream+octet-stream',
      limit: '10mb',
    }),
  );
  app.use(fixHeadersAfterInflatedBody);
  app.use(stripEmptyRequestBody);
  app.use((err, req, res, next) => {
    if (err) {
      const brokerToken = extractBrokerTokenFromUrl(req.url);
      const hashedToken = hashToken(brokerToken);
      logger.error(
        {
          url: safeUrl(req.url),
          requestMethod: req.method,
          requestHeaders: req.headers,
          requestId: req.requestId,
          maskedToken: maskToken(brokerToken),
          hashedToken: hashedToken,
          error: err,
        },
        'Error occurred receiving http request on broker webserver',
      );
      next(err);
    } else {
      next(err);
    }
  });

  if (altPort) {
    port = altPort;
  }

  const server = isHttp
    ? createHttpServer(app)
    : createHttpsServer(
        {
          key: fs.readFileSync(httpsKey),
          cert: fs.readFileSync(httpsCert),
        },
        app,
      );
  server.maxHeadersCount = 0; // fix https://security.snyk.io/vuln/SNYK-JS-WS-7266574
  server.requestTimeout = process.env.BROKER_WEBSERVER_REQUEST_TIMEOUT
    ? parseInt(process.env.BROKER_WEBSERVER_REQUEST_TIMEOUT)
    : 600000;
  if (process.env.BROKER_TYPE === 'server') {
    server.keepAliveTimeout =
      config.BROKER_WEBSERVER_KEEPALIVE_TIMEOUT ?? 650000;
  }
  server.listen(port);
  logger.info(
    { port, requestTimeout: server.requestTimeout },
    'local server is listening.',
  );
  return { app, server };
};
