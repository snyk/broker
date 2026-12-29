import { app } from '../../lib';
import { createTestLogger } from '../helpers/logger';
import { choosePort } from './detect-port';
import { DEFAULT_BROKER_CLIENT_PORT } from './constants';
import * as clientIdentifyHandler from '../../lib/hybrid-sdk/client/socketHandlers/identifyHandler';
import { WebSocketConnection } from '../../lib/hybrid-sdk/client/types/client';

const LOG = createTestLogger();

interface CreateBrokerClientOptions {
  brokerClientValidationUrl?: string;
  brokerClientValidationBasicAuth?: string;
  brokerClientValidationBasicAuthPool?: Array<string>;
  brokerClientValidationAuthorizationHeader?: string;
  brokerHealthcheckPath?: string;
  brokerServerUrl: string;
  brokerSystemcheckPath?: string;
  brokerToken: string;
  enablePreflightChecks?: string;
  enableHighAvailabilityMode?: string;
  filters?: string;
  passwordPool?: Array<string>;
  port?: number;
  resBodyUrlSub?: string;
  type?: string;
  universalBrokerEnabled?: string;
}

export type BrokerClient = {
  port: number;
  client: any;
};

type IdentificationSocket = WebSocketConnection & {
  removeListener: (event: string, listener: (...args: any[]) => void) => void;
};

type IdentificationWaiter = {
  resolve: (metadata: unknown) => void;
  reject: (error: Error) => void;
};

type IdentificationState = {
  identified: boolean;
  ended: boolean;
  metadata?: unknown;
  waiters: Set<IdentificationWaiter>;
  dispose: () => void;
};

const IDENTIFICATION_ENDED_MESSAGE =
  'Broker Client connection ended before identification.';
const identificationStates = new WeakMap<
  IdentificationSocket,
  IdentificationState
>();
let brokerClientCreationInProgress = false;

export const observeBrokerServerIdentification = (
  socket: IdentificationSocket,
  initialMetadata?: unknown,
): void => {
  let state = identificationStates.get(socket);
  if (state?.ended) return;
  if (!state) {
    state = {
      identified: false,
      ended: false,
      waiters: new Set(),
      dispose: () => {},
    };
    identificationStates.set(socket, state);

    const invalidate = () => {
      state!.identified = false;
      state!.metadata = undefined;
    };
    const onIdentify = (metadata: unknown) => {
      if (socket.readyState !== 3) return;
      state!.identified = true;
      state!.metadata = metadata;
      for (const waiter of state!.waiters) waiter.resolve(metadata);
      state!.waiters.clear();
    };
    const dispose = () => {
      if (state!.ended) return;
      state!.ended = true;
      invalidate();
      socket.removeListener('open', invalidate);
      socket.removeListener('close', invalidate);
      socket.removeListener('identify', onIdentify);
      socket.removeListener('end', dispose);
      for (const waiter of state!.waiters) {
        waiter.reject(new Error(IDENTIFICATION_ENDED_MESSAGE));
      }
      state!.waiters.clear();
    };
    state.dispose = dispose;
    socket.on('open', invalidate);
    socket.on('close', invalidate);
    socket.on('identify', onIdentify);
    socket.on('end', dispose);
  }

  if (initialMetadata !== undefined && socket.readyState === 3) {
    state.identified = true;
    state.metadata = initialMetadata;
    for (const waiter of state.waiters) waiter.resolve(initialMetadata);
    state.waiters.clear();
  }
};

export const createBrokerClient = async (
  params: CreateBrokerClientOptions,
): Promise<BrokerClient> => {
  if (brokerClientCreationInProgress) {
    throw new Error('Broker Client creation is already in progress.');
  }
  brokerClientCreationInProgress = true;
  try {
    return await createBrokerClientInternal(params);
  } finally {
    brokerClientCreationInProgress = false;
  }
};

const createBrokerClientInternal = async (
  params: CreateBrokerClientOptions,
): Promise<BrokerClient> => {
  const port = params?.port
    ? await choosePort(params?.port)
    : await choosePort(DEFAULT_BROKER_CLIENT_PORT);

  const opts = {
    port: port,
    client: 'client',
    config: {
      accept: params.filters ? params.filters : undefined,
      brokerServerUrl: params.brokerServerUrl,
      brokerToken: params.brokerToken,
      brokerClientValidationUrl: params.brokerClientValidationUrl
        ? params.brokerClientValidationUrl
        : undefined,
      brokerClientValidationBasicAuth: params.brokerClientValidationBasicAuth
        ? params.brokerClientValidationBasicAuth
        : undefined,
      brokerClientValidationBasicAuthPool:
        params.brokerClientValidationBasicAuthPool
          ? params.brokerClientValidationBasicAuthPool
          : undefined,
      brokerClientValidationAuthorizationHeader:
        params.brokerClientValidationAuthorizationHeader
          ? params.brokerClientValidationAuthorizationHeader
          : undefined,
      brokerHealthcheckPath: params.brokerHealthcheckPath
        ? params.brokerHealthcheckPath
        : undefined,
      brokerSystemcheckPath: params.brokerSystemcheckPath
        ? params.brokerSystemcheckPath
        : undefined,
      BROKER_TOKEN: params.brokerToken,
      BROKER_HA_MODE_ENABLED: params.enableHighAvailabilityMode
        ? params.enableHighAvailabilityMode
        : 'false',
      PREFLIGHT_CHECKS_ENABLED: params.enablePreflightChecks
        ? params.enablePreflightChecks
        : 'false',
      PASSWORD_POOL: params.passwordPool
        ? params.passwordPool.join(',')
        : undefined,
      BROKER_TYPE: params.type ? params.type : undefined,
      RES_BODY_URL_SUB: params.resBodyUrlSub ?? undefined,
      removeXForwardedHeaders: 'true',
      universalBrokerEnabled: params.universalBrokerEnabled ?? false,
    },
  };

  const observedSockets = new Set<IdentificationSocket>();
  const identifyHandler = clientIdentifyHandler.identifyHandler;
  const identifySpy = jest
    .spyOn(clientIdentifyHandler, 'identifyHandler')
    .mockImplementation((serverData, socket) => {
      identifyHandler(serverData, socket);
      const observedSocket = socket as IdentificationSocket;
      observedSockets.add(observedSocket);
      observeBrokerServerIdentification(observedSocket, serverData);
    });

  let client: any;
  try {
    client = await app({ port: port, client: true, config: opts.config });
    for (const socket of client.websocketConnections) {
      observeBrokerServerIdentification(socket as IdentificationSocket);
    }
  } catch (error) {
    for (const socket of observedSockets) {
      identificationStates.get(socket)?.dispose();
    }
    throw error;
  } finally {
    identifySpy.mockRestore();
  }

  LOG.debug({ port }, `Broker Client is listening on port ${port}...`);

  return Promise.resolve({
    port: port,
    client: client,
  });
};

export const waitForBrokerServerConnection = (
  brokerClient: BrokerClient,
): Promise<unknown> => {
  const socket = brokerClient.client
    .websocketConnections[0] as IdentificationSocket;
  observeBrokerServerIdentification(socket);
  const state = identificationStates.get(socket)!;
  if (state.ended) {
    return Promise.reject(new Error(IDENTIFICATION_ENDED_MESSAGE));
  }
  if (state.identified && socket.readyState === 3) {
    return Promise.resolve(state.metadata);
  }

  const identification = new Promise<unknown>((resolve, reject) => {
    state.waiters.add({ resolve, reject });
  });
  void identification.catch(() => {});
  return identification;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ConnectionDetails {
  brokertoken: string;
  capabilities: Array<string>;
  index: number;
}

export const waitForBrokerServerConnections = async (
  brokerClient: BrokerClient,
): Promise<Array<ConnectionDetails>> => {
  let capabilities = brokerClient.client.websocketConnections.map(
    (x, index) => {
      return {
        index: index,
        capabilities: x.capabilities,
        brokertoken: x.identifier,
      };
    },
  );
  let remainingConnectionsToWaitFor = capabilities
    .filter((x) => !x.capabilities)
    .map((x) => x.index);
  do {
    capabilities = brokerClient.client.websocketConnections.map((x, index) => {
      return {
        index: index,
        capabilities: x.capabilities,
        brokertoken: x.identifier,
      };
    });
    remainingConnectionsToWaitFor = capabilities
      .filter((x) => !x.capabilities)
      .map((x) => x.index);
    console.log('waiting for all connections...');

    await sleep(200);
  } while (remainingConnectionsToWaitFor.length > 0);

  return Promise.resolve(capabilities);
};

export const closeBrokerClient = async (
  brokerClient: BrokerClient,
): Promise<void> => {
  for (const socket of brokerClient.client.websocketConnections) {
    identificationStates.get(socket as IdentificationSocket)?.dispose();
  }
  await brokerClient.client?.close();
  await sleep(200);
};
