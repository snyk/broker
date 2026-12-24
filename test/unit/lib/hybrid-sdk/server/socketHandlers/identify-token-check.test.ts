import { EventEmitter } from 'events';
import { ISpark } from 'primus';

const config: Record<string, any> = {};
const incrementIdentifyTokenMatch = jest.fn();
const log = {
  trace: jest.fn(),
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  fatal: jest.fn(),
};

jest.mock('../../../../../../lib/hybrid-sdk/common/config/config', () => ({
  getConfig: () => config,
}));
jest.mock('../../../../../../lib/hybrid-sdk/common/utils/metrics', () => ({
  incrementSocketConnectionGauge: jest.fn(),
  incrementIdentifyTokenMatch: (...args: unknown[]) =>
    incrementIdentifyTokenMatch(...args),
}));
jest.mock('../../../../../../lib/hybrid-sdk/server/infra/dispatcher', () => ({
  clientConnected: jest.fn(),
  clientPinged: jest.fn(),
}));
jest.mock(
  '../../../../../../lib/hybrid-sdk/server/socketHandlers/initHandlers',
  () => ({ getForwardWebSocketRequestHandler: () => () => jest.fn() }),
);
jest.mock('../../../../../../lib/logs/logger', () => ({ log }));

import {
  getSocketConnections,
  addAuthorizedHandshake,
} from '../../../../../../lib/hybrid-sdk/server/socket';
import {
  handleIdentifyOnSocket,
  initIdentifyHandler,
} from '../../../../../../lib/hybrid-sdk/server/socketHandlers/identifyHandler';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const APP_ID = 'broker-app-client-id-123';
const DEPLOYMENT_ID = 'deployment-abc';

const mismatchLog = expect.objectContaining({ brokerAppClientId: APP_ID });

const makeSocket = (): ISpark => {
  const s = new EventEmitter() as any;
  s.send = jest.fn();
  s.end = jest.fn();
  return s as ISpark;
};

const authorize = () =>
  addAuthorizedHandshake(A, {
    socketType: 'server',
    socketVersion: 1,
    brokerClientId: 'client-1',
    brokerAppClientId: APP_ID,
    role: 'primary' as any,
    credsValidationTime: new Date().toISOString(),
    handshakeStartTime: Date.now(),
    handshakeId: 'handshake-1',
  });

const identify = (payloadToken: string, urlToken: string, socket: ISpark) =>
  handleIdentifyOnSocket(
    {
      token: payloadToken,
      metadata: {
        clientId: 'client-1',
        role: 'primary',
        version: '5.24.5',
        deploymentId: DEPLOYMENT_ID,
        clientConfig: { universalBroker: true },
      },
    },
    socket,
    urlToken,
  );

describe('identify connection-identifier check', () => {
  beforeAll(() => initIdentifyHandler());
  beforeEach(() => {
    getSocketConnections().clear();
    incrementIdentifyTokenMatch.mockClear();
    Object.values(log).forEach((fn) => fn.mockClear());
    for (const k of Object.keys(config)) delete config[k];
  });

  describe('enforce', () => {
    beforeEach(() => {
      config.BROKER_SERVER_MANDATORY_AUTH_ENABLED = true;
      config.BROKER_IDENTIFY_TOKEN_CHECK = 'enforce';
    });

    it('rejects a mismatch and logs it with the client, app and deployment ids', () => {
      authorize();
      const socket = makeSocket();
      const result = identify(B, A, socket);

      expect(result).toBeUndefined();
      expect(socket.end).toHaveBeenCalled();
      expect(getSocketConnections().get(B)).toBeUndefined();
      expect(incrementIdentifyTokenMatch).toHaveBeenCalledWith(
        'mismatch',
        'universal',
        '5.24.5',
      );
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({
          brokerClientId: 'client-1',
          brokerAppClientId: APP_ID,
          deploymentId: DEPLOYMENT_ID,
        }),
        expect.any(String),
      );
    });

    it('accepts a match, with no mismatch log', () => {
      authorize();
      const socket = makeSocket();
      const result = identify(A, A, socket);

      expect(result).toBeDefined();
      expect(socket.end).not.toHaveBeenCalled();
      expect(incrementIdentifyTokenMatch).toHaveBeenCalledWith(
        'match',
        'universal',
        '5.24.5',
      );
      expect(log.info).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
      expect(log.error).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
    });
  });

  describe('shadow', () => {
    beforeEach(() => {
      config.BROKER_SERVER_MANDATORY_AUTH_ENABLED = true;
      config.BROKER_IDENTIFY_TOKEN_CHECK = 'shadow';
    });

    it('logs a mismatch at info by default but does not reject or change pooling', () => {
      authorize();
      const socket = makeSocket();
      const result = identify(B, A, socket);

      expect(result).toBeDefined();
      expect(socket.end).not.toHaveBeenCalled();
      expect(getSocketConnections().get(B)?.[0]?.socket).toBe(socket);
      expect(incrementIdentifyTokenMatch).toHaveBeenCalledWith(
        'mismatch',
        'universal',
        '5.24.5',
      );
      expect(log.info).toHaveBeenCalledWith(mismatchLog, expect.any(String));
    });

    it('logs the mismatch at the configured level', () => {
      config.BROKER_IDENTIFY_MISMATCH_LOG_LEVEL = 'error';
      authorize();
      identify(B, A, makeSocket());

      expect(log.error).toHaveBeenCalledWith(mismatchLog, expect.any(String));
      expect(log.info).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
    });

    it('falls back to info for an unknown configured level', () => {
      config.BROKER_IDENTIFY_MISMATCH_LOG_LEVEL = 'bogus';
      authorize();
      identify(B, A, makeSocket());

      expect(log.info).toHaveBeenCalledWith(mismatchLog, expect.any(String));
      expect(log.error).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
    });
  });

  describe('disabled', () => {
    it('does nothing when the flag is unset, even with a mismatch', () => {
      config.BROKER_SERVER_MANDATORY_AUTH_ENABLED = true;
      authorize();
      const socket = makeSocket();
      const result = identify(B, A, socket);

      expect(result).toBeDefined();
      expect(socket.end).not.toHaveBeenCalled();
      expect(incrementIdentifyTokenMatch).not.toHaveBeenCalled();
      expect(log.info).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
    });

    it('does nothing when mandatory auth is off, even in enforce', () => {
      config.BROKER_IDENTIFY_TOKEN_CHECK = 'enforce';
      authorize();
      const socket = makeSocket();
      const result = identify(B, A, socket);

      expect(result).toBeDefined();
      expect(socket.end).not.toHaveBeenCalled();
      expect(incrementIdentifyTokenMatch).not.toHaveBeenCalled();
      expect(log.info).not.toHaveBeenCalledWith(
        mismatchLog,
        expect.any(String),
      );
    });
  });
});
