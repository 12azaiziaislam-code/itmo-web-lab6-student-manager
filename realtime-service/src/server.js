import http from 'node:http';
import { createAuditStore } from './auditStore.js';
import { attachWebSocketServer } from './ws.js';

const PORT = Number(process.env.PORT || 4000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const JWT_SECRET = process.env.JWT_SECRET || '';
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:8081,http://localhost:3000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const auditStore = createAuditStore(DATA_DIR);
const handlers = new Map();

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

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });

    req.on('error', reject);
  });
}

handlers.set('ping', (client, _payload, requestId) => {
  client.send({
    type: 'pong',
    requestId,
    payload: {
      timestamp: Date.now()
    }
  });
});

handlers.set('audit.list', (client, payload, requestId) => {
  if (client.user.role !== 'ADMIN') {
    sendError(client, requestId, 'FORBIDDEN', 'ADMIN role is required');
    return;
  }

  client.send({
    type: 'audit.list.result',
    requestId,
    payload: auditStore.getEvents(payload || {})
  });
});

let wsServer;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/internal/events') {
    const secret = req.headers['x-internal-secret'];
    if (!INTERNAL_SECRET || secret !== INTERNAL_SECRET) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Invalid JSON' });
      return;
    }

    if (!body || !body.eventId || !body.action || !body.isuId) {
      sendJson(res, 400, { error: 'Missing required fields: eventId, action, isuId' });
      return;
    }

    const result = auditStore.addEvent(body);
    if (result.added && wsServer) {
      for (const client of wsServer.clients) {
        if (client.user.role === 'ADMIN') {
          client.send({
            type: 'student.event',
            payload: result.record
          });
        }
      }
    }

    sendJson(res, 200, { ok: true, duplicate: !result.added });
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

wsServer = attachWebSocketServer(server, {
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
