import {
  incrementSocketConnectionGauge,
  incrementIdentifyTokenMatch,
} from '../../common/utils/metrics';
import { log as logger } from '../../../logs/logger';
import { clientConnected, clientPinged } from '../infra/dispatcher';
import { getConfig } from '../../common/config/config';
import { getSocketConnections, findClientToRefreshCreds } from '../socket';
import { metadataWithoutFilters } from '../utils/socket';
import { getDesensitizedToken } from '../utils/token';
import { getForwardWebSocketRequestHandler } from './initHandlers';
import semver from 'semver';
import {
  LegacyStreamResponseHandler,
  legacyStreamResponseHandler,
} from '../../LegacyStreamResponseHandler';
import { ISpark } from 'primus';
import { CLIENT_EVENT_MESSAGE } from '../../common/types/telemetry';
import { ClientEventIdentity, handleClientEvent } from './clientEventHandler';

let response;
const minimalSupportedBrokerVersion =
  process.env.MINIMAL_SUPPORTED_BROKER_VERSION ?? '4.100.0';
const minimalRecommendedBrokerVersion =
  process.env.MINIMAL_RECOMMENDED_BROKER_VERSION ?? '4.182.0';
const identifyMismatchLogLevels = [
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
] as const;
const streamingResponse = legacyStreamResponseHandler;

export const initIdentifyHandler = () => {
  response = getForwardWebSocketRequestHandler();
};

const terminatingClientIdsPerToken = new Map<string, string[]>();

export const addClientIdToTerminationMap = (
  token: string,
  clientId: string,
) => {
  const existingTerminatedClients =
    terminatingClientIdsPerToken.get(token) ?? [];
  if (existingTerminatedClients.length > 0) {
    existingTerminatedClients.push(clientId);
    terminatingClientIdsPerToken.set(token, existingTerminatedClients);
  } else {
    terminatingClientIdsPerToken.set(token, [clientId]);
  }
};

export const rmClientIdFromTerminationMap = (
  token: string,
  clientId: string,
) => {
  if (terminatingClientIdsPerToken.has(token)) {
    const existingTerminatedClients =
      terminatingClientIdsPerToken.get(token) ?? [];
    terminatingClientIdsPerToken.set(
      token,
      existingTerminatedClients.filter((x) => x != clientId),
    );
  }
};

// TODO decide if the socket doesn't identify itself within X period,
// should we toss it away?
export const handleIdentifyOnSocket = (
  clientData,
  socket: ISpark,
  token: string,
): LegacyStreamResponseHandler | undefined => {
  const connectionIdentifier =
    typeof token === 'string' ? token.toLowerCase() : token;
  // clientData can be a string token coming from older broker clients,
  // OR an object coming from newer clients in the form of { token, metadata }
  if (typeof clientData === 'object') {
    token = clientData.token && clientData.token.toLowerCase();
  } else {
    token = clientData.toLowerCase(); // lowercase to standardise tokens
    // stub a proper clientData, signal client is too old
    clientData = { token, metadata: { version: 'pre-4.27' } };
  }

  if (!token) {
    logger.warn(
      { token, metadata: metadataWithoutFilters(clientData.metadata) },
      'New client connection identified without a token.',
    );
    return undefined;
  }

  const { maskedToken, hashedToken } = getDesensitizedToken(token);
  const clientId = clientData.metadata.clientId;
  const clientVersion = clientData.metadata.version;
  // Server-owned identity for the identify log and every client event.
  const eventIdentity: ClientEventIdentity = {
    hashedToken,
    maskedToken,
    clientId,
    clientVersion,
    mode: clientData.metadata.clientConfig?.universalBroker
      ? 'universal'
      : 'legacy',
    deploymentId: clientData.metadata.deploymentId,
  };

  if (
    clientVersion != 'local' &&
    semver.lt(clientVersion, minimalSupportedBrokerVersion)
  ) {
    socket.send('notification', {
      level: 'error',
      message: `Broker client version is outdated. Minimal version: ${minimalSupportedBrokerVersion}. Please upgrade to latest version.`,
    });
    socket.end();
    return undefined;
  }
  if (
    clientVersion != 'local' &&
    semver.lt(clientVersion, minimalRecommendedBrokerVersion)
  ) {
    socket.send('notification', {
      level: 'warning',
      message: `Broker client version is deprecated. Minimal version: ${minimalRecommendedBrokerVersion}. Please upgrade to latest version.`,
    });
  }

  logger.info(
    {
      maskedToken,
      hashedToken,
      metadata: {
        ...metadataWithoutFilters(clientData.metadata),
        mode: eventIdentity.mode,
      },
    },
    'New client connection identified.',
  );
  const identifyTokenCheck = getConfig().BROKER_IDENTIFY_TOKEN_CHECK;
  if (
    getConfig().BROKER_SERVER_MANDATORY_AUTH_ENABLED &&
    (identifyTokenCheck === 'shadow' || identifyTokenCheck === 'enforce')
  ) {
    const identifierMatches =
      !!connectionIdentifier && connectionIdentifier === token;
    incrementIdentifyTokenMatch(
      identifierMatches ? 'match' : 'mismatch',
      eventIdentity.mode,
      clientVersion,
    );
    if (!identifierMatches) {
      const authorizedHandshake = findClientToRefreshCreds(
        getSocketConnections().get(connectionIdentifier) ?? [],
        clientData.metadata.clientId,
        clientData.metadata.role,
      );
      const configuredLevel = getConfig().BROKER_IDENTIFY_MISMATCH_LOG_LEVEL;
      const level = (identifyMismatchLogLevels as readonly string[]).includes(
        configuredLevel,
      )
        ? (configuredLevel as (typeof identifyMismatchLogLevels)[number])
        : 'info';
      logger[level](
        {
          maskedToken,
          hashedToken,
          brokerClientId: clientData.metadata.clientId,
          brokerAppClientId: authorizedHandshake?.brokerAppClientId,
          deploymentId: clientData.metadata.deploymentId,
        },
        'Identify connection identifier did not match the authenticated connection.',
      );
      if (identifyTokenCheck === 'enforce') {
        socket.send('notification', {
          level: 'error',
          message:
            'Broker connection identifier does not match the authenticated connection.',
        });
        socket.end();
        return undefined;
      }
    }
  }

  const currentClient = {
    socket,
    socketType: 'server',
    socketVersion: 1,
    metadata: clientData.metadata,
    brokerClientId: clientData.metadata.clientId,
  };
  const connections = getSocketConnections();
  const clientPool = (connections.get(token) as Array<any>) || [];
  const currentClientIndex = clientPool.findIndex(
    (x) =>
      clientData.metadata.clientId &&
      x.brokerClientId === clientData.metadata.clientId &&
      clientData.metadata.role &&
      x.role === clientData.metadata.role,
  );
  if (currentClientIndex < 0) {
    clientPool.unshift(currentClient);
  } else {
    clientPool[currentClientIndex] = {
      ...clientPool[currentClientIndex],
      ...currentClient,
    };
  }
  connections.set(token, clientPool);

  const legacyResponseHandler = streamingResponse(token);
  socket.on('chunk', legacyResponseHandler);
  socket.on('request', response(token));
  // Primus Spark extends EventEmitter at runtime. CLIENT_EVENT_MESSAGE is
  // registered only here; removeAllListeners is therefore equivalent to
  // removeListener on the one function we registered — safe to use because
  // no other code registers on this event name.
  // This guard prevents duplicate log writes if a client re-sends 'identify'.
  (socket as unknown as import('events').EventEmitter).removeAllListeners(
    CLIENT_EVENT_MESSAGE,
  );
  socket.on(CLIENT_EVENT_MESSAGE, handleClientEvent(eventIdentity));
  socket.on('incoming::ping', (time) => {
    const isTerminating =
      terminatingClientIdsPerToken.get(token)?.includes(clientId) ?? false;
    if (isTerminating) {
      logger.debug(
        { clientId },
        'Disabling client Ping since client is terminating.',
      );
      return;
    }
    setImmediate(
      async () => await clientPinged(token, clientId, clientVersion, time),
    );
  });

  setImmediate(
    async () => await clientConnected(token, clientId, clientVersion),
  );
  incrementSocketConnectionGauge();
  return legacyResponseHandler;
};
