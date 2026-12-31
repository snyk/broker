import { EventEmitter } from 'events';
import {
  BrokerClient,
  createBrokerClient,
  observeBrokerServerIdentification,
  waitForBrokerServerConnection,
} from '../../setup/broker-client';
import { identifyHandler } from '../../../lib/hybrid-sdk/client/socketHandlers/identifyHandler';
import * as brokerApp from '../../../lib';
import * as detectPort from '../../setup/detect-port';
import * as clientIdentifyHandler from '../../../lib/hybrid-sdk/client/socketHandlers/identifyHandler';

const serverMetadata = { capabilities: ['receive-post-streams'] };
const clientOptions = {
  brokerServerUrl: 'http://localhost:9999',
  brokerToken: 'broker-token-12345',
};
const sockets: EventEmitter[] = [];

const createFakeBrokerClient = () => {
  const socket = Object.assign(new EventEmitter(), { readyState: 3 });
  sockets.push(socket);
  const brokerClient = {
    port: 10000,
    client: { websocketConnections: [socket] },
  } as BrokerClient;
  return { socket, brokerClient };
};

describe('broker client', () => {
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.emit('end');
    jest.restoreAllMocks();
  });

  describe('server identification helper', () => {
    it('receives identification after listener registration', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      const identification = waitForBrokerServerConnection(brokerClient);

      socket.emit('identify', serverMetadata);

      await expect(identification).resolves.toEqual(serverMetadata);
    });

    it('receives identification before listener registration', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      identifyHandler(serverMetadata, socket as any);
      socket.emit('identify', serverMetadata);

      await expect(
        waitForBrokerServerConnection(brokerClient),
      ).resolves.toEqual(serverMetadata);
    });

    it('records identification during client creation', async () => {
      const { socket } = createFakeBrokerClient();
      jest.spyOn(detectPort, 'choosePort').mockResolvedValue(10000);
      jest.spyOn(brokerApp, 'app').mockImplementation(async () => {
        clientIdentifyHandler.identifyHandler(serverMetadata, socket as any);
        socket.emit('identify', serverMetadata);
        return { websocketConnections: [socket], close: jest.fn() } as any;
      });

      const brokerClient = await createBrokerClient(clientOptions);

      await expect(
        waitForBrokerServerConnection(brokerClient),
      ).resolves.toEqual(serverMetadata);
    });

    it('does not accept cached capabilities after reconnection', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      identifyHandler(serverMetadata, socket as any);
      socket.emit('identify', serverMetadata);
      socket.readyState = 2;
      socket.emit('close');

      const nextMetadata = { capabilities: ['next-connection'] };
      const identification = waitForBrokerServerConnection(brokerClient);
      const observed = await Promise.race([
        identification,
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);
      socket.readyState = 3;
      socket.emit('open');
      socket.emit('identify', nextMetadata);

      expect(observed).toBe('pending');
      await expect(identification).resolves.toEqual(nextMetadata);
    });

    it('does not accept capabilities without identification', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      (socket as any).capabilities = serverMetadata.capabilities;

      const identification = waitForBrokerServerConnection(brokerClient);
      const observed = await Promise.race([
        identification,
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);
      socket.emit('identify', serverMetadata);

      expect(observed).toBe('pending');
      await expect(identification).resolves.toEqual(serverMetadata);
    });

    it('returns current metadata for repeated calls on the selected socket', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      const otherSocket = Object.assign(new EventEmitter(), { readyState: 3 });
      sockets.push(otherSocket);
      brokerClient.client.websocketConnections.push(otherSocket);
      observeBrokerServerIdentification(socket as any);
      observeBrokerServerIdentification(otherSocket as any);
      otherSocket.emit('identify', { capabilities: ['secondary'] });

      const identification = waitForBrokerServerConnection(brokerClient);
      const observed = await Promise.race([
        identification,
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);
      socket.emit('identify', serverMetadata);

      expect(observed).toBe('pending');
      await expect(identification).resolves.toEqual(serverMetadata);
      await expect(
        waitForBrokerServerConnection(brokerClient),
      ).resolves.toEqual(serverMetadata);
    });

    it('removes listeners and settles pending waits on termination', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      const identification = waitForBrokerServerConnection(brokerClient);

      socket.emit('end');

      await expect(identification).rejects.toThrow(
        'Broker Client connection ended before identification.',
      );
      expect(socket.listenerCount('identify')).toBe(0);
      expect(socket.listenerCount('open')).toBe(0);
      expect(socket.listenerCount('close')).toBe(0);
      expect(socket.listenerCount('end')).toBe(0);
    });

    it('rejects a wait started after terminal end without adding listeners', async () => {
      const { socket, brokerClient } = createFakeBrokerClient();
      observeBrokerServerIdentification(socket as any);
      socket.readyState = 2;
      socket.emit('end');

      const outcome = await Promise.race([
        waitForBrokerServerConnection(brokerClient).then(
          () => 'resolved',
          (error: Error) => error.message,
        ),
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);

      expect(outcome).toBe(
        'Broker Client connection ended before identification.',
      );
      expect(socket.listenerCount('identify')).toBe(0);
      expect(socket.listenerCount('open')).toBe(0);
      expect(socket.listenerCount('close')).toBe(0);
      expect(socket.listenerCount('end')).toBe(0);
    });
  });

  describe('creation', () => {
    it('rejects overlapping starts without replacing the active handler', async () => {
      const { socket } = createFakeBrokerClient();
      const originalIdentifyHandler = clientIdentifyHandler.identifyHandler;
      jest.spyOn(detectPort, 'choosePort').mockResolvedValue(10000);
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      let finishStartup!: (client: any) => void;
      const appSpy = jest.spyOn(brokerApp, 'app').mockImplementation(() => {
        notifyStarted();
        return new Promise((resolve) => {
          finishStartup = resolve;
        });
      });

      const firstCreation = createBrokerClient(clientOptions);
      await started;
      try {
        await expect(createBrokerClient(clientOptions)).rejects.toThrow(
          'Broker Client creation is already in progress.',
        );
        expect(appSpy).toHaveBeenCalledTimes(1);
        expect(clientIdentifyHandler.identifyHandler).not.toBe(
          originalIdentifyHandler,
        );
      } finally {
        finishStartup({ websocketConnections: [socket], close: jest.fn() });
      }

      await expect(firstCreation).resolves.toMatchObject({
        client: { websocketConnections: [socket] },
      });
      expect(clientIdentifyHandler.identifyHandler).toBe(
        originalIdentifyHandler,
      );
    });

    it('restores the handler and permits a retry after startup fails', async () => {
      const { socket } = createFakeBrokerClient();
      const { socket: retrySocket } = createFakeBrokerClient();
      const originalIdentifyHandler = clientIdentifyHandler.identifyHandler;
      jest.spyOn(detectPort, 'choosePort').mockResolvedValue(10000);
      const appSpy = jest.spyOn(brokerApp, 'app');
      appSpy.mockImplementationOnce(async () => {
        clientIdentifyHandler.identifyHandler(serverMetadata, socket as any);
        socket.emit('identify', serverMetadata);
        throw new Error('startup failed');
      });
      appSpy.mockResolvedValueOnce({
        websocketConnections: [retrySocket],
        close: jest.fn(),
      } as any);

      await expect(createBrokerClient(clientOptions)).rejects.toThrow(
        'startup failed',
      );
      expect(clientIdentifyHandler.identifyHandler).toBe(
        originalIdentifyHandler,
      );
      expect(socket.listenerCount('identify')).toBe(0);
      const retryClient = await createBrokerClient(clientOptions);
      expect(retryClient.client.websocketConnections[0]).toBe(retrySocket);
      expect(appSpy).toHaveBeenCalledTimes(2);
      expect(clientIdentifyHandler.identifyHandler).toBe(
        originalIdentifyHandler,
      );
    });
  });
});
