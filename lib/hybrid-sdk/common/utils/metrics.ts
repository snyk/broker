import { Gauge, Histogram, Counter } from 'prom-client';

const socketConnectionGauge = new Gauge({
  name: 'broker_socket_connection_total',
  help: 'Number of active socket connections',
});

const responseSizeHistogram = new Histogram({
  name: 'broker_response_size_bytes',
  help: 'The size of broker server responses in bytes',
  labelNames: ['isStreaming'],
  buckets: [
    1024, // 1kb
    5120, // 5kb
    10_240, // 10kb
    25_600, // 25kb
    51_200, // 50kb
    102_400, // 100kb
    512_000, // 500kb
    1_048_576, // 1mb
    10_485_760, // 10mb
    20_971_520, // 20mb 'maxLength' in socket.js
  ],
});

const unableToSizeResponseCounter = new Counter({
  name: 'broker_unable_to_size_response_count',
  help: 'A count of the number of times broker server was unable to size a response',
});

const httpRequestsTotal = new Counter({
  name: 'http_request_total',
  help: 'Number of HTTP requests',
  labelNames: ['rejectedByFilter', 'flowDirection'],
});

const webSocketRequestsTotal = new Counter({
  name: 'broker_ws_request_total',
  help: 'Number of requests received via WebSocket',
  labelNames: ['rejectedByFilter', 'flowDirection'],
});

const socketCloseReasonCount = new Counter({
  name: 'broker_socket_close_reason_total',
  help: 'Number of socket close events by reason',
  labelNames: ['reason'],
});

const dispatcherWriteTotal = new Counter({
  name: 'broker_dispatcher_write_total',
  help: 'Dispatcher lifecycle writes by target dispatcher and result.',
  labelNames: ['target', 'result'],
});

const identifyTokenMatchTotal = new Counter({
  name: 'broker_identify_token_match_total',
  help: 'Identify requests by whether the client token matched the connection identifier, broker mode and client version.',
  labelNames: ['result', 'mode', 'clientVersion'],
});

function incrementSocketConnectionGauge() {
  socketConnectionGauge.inc(1);
}

function decrementSocketConnectionGauge() {
  socketConnectionGauge.dec(1);
}

function observeResponseSize({ bytes, isStreaming }) {
  responseSizeHistogram.observe({ isStreaming }, bytes);
}

function incrementUnableToSizeResponse() {
  unableToSizeResponseCounter.inc(1);
}

function incrementHttpRequestsTotal(rejectedByFilter, flowDirection) {
  httpRequestsTotal.inc(
    { rejectedByFilter: rejectedByFilter, flowDirection: flowDirection },
    1,
  );
}

function incrementWebSocketRequestsTotal(rejectedByFilter, flowDirection) {
  webSocketRequestsTotal.inc(
    { rejectedByFilter: rejectedByFilter, flowDirection: flowDirection },
    1,
  );
}

function incrementSocketCloseReasonCount(reason) {
  socketCloseReasonCount.inc({ reason }, 1);
}

function incrementDispatcherWrite(target, result) {
  dispatcherWriteTotal.inc({ target, result }, 1);
}

function incrementIdentifyTokenMatch(result, mode, clientVersion) {
  identifyTokenMatchTotal.inc({ result, mode, clientVersion }, 1);
}

export {
  incrementSocketConnectionGauge,
  decrementSocketConnectionGauge,
  observeResponseSize,
  incrementUnableToSizeResponse,
  incrementHttpRequestsTotal,
  incrementWebSocketRequestsTotal,
  incrementSocketCloseReasonCount,
  incrementDispatcherWrite,
  incrementIdentifyTokenMatch,
};
