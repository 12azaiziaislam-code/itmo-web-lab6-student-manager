import { createHash, createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { verifyJwtAccessToken } from '../../csv/csvWsHandlers.js';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeBase64Url(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function signTestJwt({ sub, role, type = 'access', expOffsetSec = 900, alg = 'HS512' }, secret) {
  const hashAlg = alg === 'HS256' ? 'sha256' : alg === 'HS384' ? 'sha384' : 'sha512';
  const nowSec = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg, typ: 'JWT' }));
  const payload = encodeBase64Url(
    JSON.stringify({ sub, role, type, iat: nowSec, exp: nowSec + expOffsetSec })
  );
  const sig = encodeBase64Url(
    createHmac(hashAlg, Buffer.from(secret, 'utf8')).update(`${header}.${payload}`).digest()
  );
  return `${header}.${payload}.${sig}`;
}

function encodeWsFrame(opcode, payloadBuf, masked = false) {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  if (masked) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let offset = 2;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len < 65536) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const maskKey = randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payloadBuf[i] ^ maskKey[i & 3];
    }
  } else {
    payloadBuf.copy(frame, offset);
  }

  return frame;
}

function createFrameDecoder({ maxPayloadBytes, onFrame, onOversized }) {
  let buffer = Buffer.alloc(0);

  return function push(chunk) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxPayloadBytes)) {
          buffer = Buffer.alloc(0);
          onOversized(Number(bigLen));
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxPayloadBytes) {
        buffer = Buffer.alloc(0);
        onOversized(payloadLen);
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (buffer.length < totalFrameLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = buffer[start + i] ^ maskKey[i & 3];
        }
      } else {
        buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      buffer = buffer.subarray(totalFrameLen);
      onFrame({ opcode, payload });
    }
  };
}

/**
 * TEST-ONLY minimal RFC 6455 WebSocket server harness simulating Friend's #2 server
 * (Origin check, JWT auth, maxPayload enforcement, router dispatch, bufferedAmount).
 */
export function createTestWsServer({
  jwtSecret,
  allowedOrigins = ['http://localhost:8081'],
  maxPayloadBytes = 128 * 1024
}) {
  const handlers = new Map();
  const sockets = new Set();
  let nextSocketNum = 1;

  const router = {
    register(type, fn) {
      handlers.set(type, fn);
    }
  };

  const server = http.createServer((_req, res) => {
    res.statusCode = 426;
    res.end('Upgrade Required');
  });

  server.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins.includes(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nOrigin not allowed');
      socket.destroy();
      return;
    }

    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : parsedUrl.searchParams.get('token') || '';

    let user;
    try {
      user = verifyJwtAccessToken(token, jwtSecret);
    } catch (err) {
      socket.write(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n${err.message}`);
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(wsKey + WS_MAGIC_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const socketId = `ws-${nextSocketNum++}`;
    let currentToken = token;
    const closeListeners = new Set();
    let closed = false;

    const fireClose = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      for (const cb of closeListeners) {
        try {
          cb();
        } catch {
          // ignore
        }
      }
      closeListeners.clear();
    };

    sockets.add(socket);

    const ctx = {
      socketId,
      user: { username: user.username, role: user.role },
      get accessToken() {
        return currentToken;
      },
      setAccessToken(newTok) {
        currentToken = newTok;
      },
      send(envelopeObj) {
        if (closed || socket.destroyed) return;
        const data = Buffer.from(JSON.stringify(envelopeObj), 'utf8');
        socket.write(encodeWsFrame(0x1, data, false));
      },
      getBufferedAmount() {
        return socket.writableLength;
      },
      onClose(cb) {
        closeListeners.add(cb);
      }
    };

    const decode = createFrameDecoder({
      maxPayloadBytes,
      onOversized() {
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1009, 0);
        socket.write(encodeWsFrame(0x8, closePayload, false));
        socket.end();
        fireClose();
      },
      onFrame({ opcode, payload }) {
        if (opcode === 0x8) {
          socket.write(encodeWsFrame(0x8, payload.subarray(0, 2), false));
          socket.end();
          fireClose();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, payload, false));
          return;
        }
        if (opcode !== 0x1) return;

        let msg;
        try {
          msg = JSON.parse(payload.toString('utf8'));
        } catch {
          ctx.send({
            type: 'error',
            requestId: null,
            payload: { code: 'INVALID_PAYLOAD', message: 'Invalid JSON frame' }
          });
          return;
        }

        const handler = handlers.get(msg?.type);
        if (!handler) {
          ctx.send({
            type: 'error',
            requestId: msg?.requestId ?? null,
            payload: { code: 'UNKNOWN_TYPE', message: `Unknown message type "${msg?.type}"` }
          });
          return;
        }

        Promise.resolve(handler(ctx, msg.payload, msg.requestId ?? null)).catch((err) => {
          ctx.send({
            type: 'error',
            requestId: msg?.requestId ?? null,
            payload: { code: 'INTERNAL_ERROR', message: err?.message || 'Unhandled error' }
          });
        });
      }
    });

    socket.on('data', decode);
    socket.on('end', () => {
      socket.destroy();
      fireClose();
    });
    socket.on('close', fireClose);
    socket.on('error', fireClose);
    if (head && head.length > 0) decode(head);
  });

  return {
    router,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return { port, url: `http://127.0.0.1:${port}/ws` };
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

/**
 * TEST-ONLY raw RFC 6455 WebSocket client allowing custom Origin, Authorization,
 * oversized frames, and abrupt socket disconnects.
 */
export function connectTestWsClient({ port, origin = 'http://localhost:8081', token = '', path = '/ws' }) {
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': '13'
    };
    if (origin !== null) headers.Origin = origin;
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request({ host: '127.0.0.1', port, path, headers });

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const err = new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        err.body = Buffer.concat(chunks).toString('utf8');
        reject(err);
      });
    });

    req.on('error', reject);

    req.on('upgrade', (_res, socket, head) => {
      const listeners = new Map();
      const pendingCommands = new Map();
      let closeCode = null;
      let isOpen = true;
      let nextReqId = 1;

      const emit = (type, payload, envelope) => {
        const set = listeners.get(type);
        if (set) {
          for (const fn of set) fn(payload, envelope);
        }
      };

      const decode = createFrameDecoder({
        maxPayloadBytes: 1024 * 1024,
        onOversized() {
          socket.destroy();
        },
        onFrame({ opcode, payload }) {
          if (opcode === 0x8) {
            closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            isOpen = false;
            emit('__close', closeCode);
            socket.end();
            return;
          }
          if (opcode !== 0x1) return;

          const env = JSON.parse(payload.toString('utf8'));
          if (env.requestId && pendingCommands.has(env.requestId)) {
            const p = pendingCommands.get(env.requestId);
            pendingCommands.delete(env.requestId);
            if (env.type === 'error') {
              const err = new Error(env.payload?.message || 'WS command error');
              err.code = env.payload?.code;
              err.payload = env.payload;
              p.reject(err);
            } else {
              p.resolve(env.payload);
            }
          }

          emit(env.type, env.payload, env);
          emit('__any', env, env);
        }
      });

      socket.on('data', decode);
      socket.on('close', () => {
        isOpen = false;
        emit('__close', closeCode ?? 1006);
        for (const [, p] of pendingCommands.entries()) {
          p.reject(new Error('WebSocket closed'));
        }
        pendingCommands.clear();
      });
      if (head && head.length > 0) decode(head);

      const client = {
        sendRawText(str) {
          socket.write(encodeWsFrame(0x1, Buffer.from(str, 'utf8'), true));
        },
        sendFrame(type, payload) {
          this.sendRawText(JSON.stringify({ type, requestId: null, payload }));
        },
        sendCommand(type, payload, timeoutMs = 5000) {
          const requestId = `req-${nextReqId++}`;
          return new Promise((resCmd, rejCmd) => {
            const timer = setTimeout(() => {
              pendingCommands.delete(requestId);
              rejCmd(new Error(`Timed out waiting for response to ${type}`));
            }, timeoutMs);

            pendingCommands.set(requestId, {
              resolve(val) {
                clearTimeout(timer);
                resCmd(val);
              },
              reject(err) {
                clearTimeout(timer);
                rejCmd(err);
              }
            });

            this.sendRawText(JSON.stringify({ type, requestId, payload }));
          });
        },
        on(type, handler) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(handler);
          return () => listeners.get(type)?.delete(handler);
        },
        getBufferedAmount() {
          return socket.writableLength;
        },
        isConnected() {
          return isOpen;
        },
        waitForClose(timeoutMs = 3000) {
          if (!isOpen) return Promise.resolve(closeCode ?? 1006);
          return new Promise((resClose, rejClose) => {
            const timer = setTimeout(() => rejClose(new Error('Timed out waiting for close')), timeoutMs);
            const unsub = this.on('__close', (code) => {
              clearTimeout(timer);
              unsub();
              resClose(code);
            });
          });
        },
        close(code = 1000) {
          if (!isOpen) return;
          const payload = Buffer.alloc(2);
          payload.writeUInt16BE(code, 0);
          socket.write(encodeWsFrame(0x8, payload, true));
          socket.end();
        },
        destroy() {
          isOpen = false;
          socket.destroy();
        }
      };

      resolve(client);
    });

    req.end();
  });
}