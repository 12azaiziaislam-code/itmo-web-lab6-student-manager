import http from 'node:http';
import { attachWebSocketServer } from './ws.js';

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:8081,http://localhost:3000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const handlers = new Map();

handlers.set('ping', (client, _payload, requestId) => {
  client.send({
    type: 'pong',
    requestId,
    payload: {
      timestamp: Date.now()
    }
  });
});

function sendError(client, requestId, code, message) {
  client.send({
    type: 'error',
    requestId: requestId ?? null,
    payload: {
      code,
      message
    }
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

const wsServer = attachWebSocketServer(server, {
  path: '/ws',
  jwtSecret: JWT_SECRET,
  allowedOrigins: ALLOWED_ORIGINS,
  onConnect(client) {
    console.log(`WS connected: ${client.id} (${client.user.username}, ${client.user.role})`);
  },
  onMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      sendError(client, null, 'INVALID_JSON', 'Message must be valid JSON');
      return;
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendError(client, msg?.requestId ?? null, 'INVALID_MESSAGE', 'Message must contain a string type');
      return;
    }

    const requestId = msg.requestId ?? null;
    const handler = handlers.get(msg.type);
    if (!handler) {
      sendError(client, requestId, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
      return;
    }

    Promise.resolve(handler(client, msg.payload ?? {}, requestId)).catch((err) => {
      sendError(client, requestId, 'INTERNAL_ERROR', err?.message || 'Internal server error');
    });
  },
  onClose(client) {
    console.log(`WS disconnected: ${client.id} (${client.user.username})`);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Realtime service listening on port ${PORT}`);
});

function shutdown() {
  wsServer.closeAll();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
