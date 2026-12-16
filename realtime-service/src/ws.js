import { createHash, randomUUID } from 'node:crypto';
import { parseCookies, verifyAccessToken } from './auth.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 256 * 1024;
const HEARTBEAT_MS = 30000;

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  payloadBuf.copy(frame, headerLen);
  return frame;
}

function makeClosePayload(code) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(code, 0);
  return buf;
}

function extractToken(req, parsedUrl) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.accessToken) return cookies.accessToken;

  const queryToken = parsedUrl.searchParams.get('token');
  if (queryToken) return queryToken;

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  return '';
}

export function attachWebSocketServer(server, options) {
  const {
    path = '/ws',
    jwtSecret,
    allowedOrigins = [],
    maxPayload = MAX_PAYLOAD,
    onConnect,
    onMessage,
    onClose
  } = options;

  const clients = new Set();

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, HEARTBEAT_MS);

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    if (parsedUrl.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (allowedOrigins.length > 0 && (!origin || !allowedOrigins.includes(origin))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = extractToken(req, parsedUrl);
    const user = verifyAccessToken(token, jwtSecret);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    let closed = false;
    let buffer = Buffer.alloc(0);

    const client = {
      id: randomUUID(),
      user,
      token,
      isAlive: true,
      send(obj) {
        if (closed || socket.destroyed) return;
        const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
        socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
      },
      ping() {
        if (closed || socket.destroyed) return;
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
      },
      close(code = 1000) {
        if (closed || socket.destroyed) return;
        closed = true;
        socket.write(encodeFrame(0x8, makeClosePayload(code)));
        socket.end();
      },
      terminate() {
        if (closed) return;
        closed = true;
        socket.destroy();
      },
      getBufferedAmount() {
        return socket.writableLength;
      }
    };

    const cleanup = () => {
      if (!clients.has(client)) return;
      closed = true;
      clients.delete(client);
      if (typeof onClose === 'function') onClose(client);
    };

    const handleData = (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(maxPayload)) {
            buffer = Buffer.alloc(0);
            client.close(1009);
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > maxPayload) {
          buffer = Buffer.alloc(0);
          client.close(1009);
          return;
        }

        const maskLen = masked ? 4 : 0;
        const frameLen = offset + maskLen + payloadLen;
        if (buffer.length < frameLen) return;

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

        buffer = buffer.subarray(frameLen);

        if (opcode === 0x8) {
          if (!closed && !socket.destroyed) {
            socket.write(encodeFrame(0x8, payload.subarray(0, 2)));
            socket.end();
          }
          cleanup();
          return;
        }

        if (opcode === 0x9) {
          if (!closed && !socket.destroyed) {
            socket.write(encodeFrame(0xa, payload));
          }
          continue;
        }

        if (opcode === 0xa) {
          client.isAlive = true;
          continue;
        }

        if (opcode === 0x1 && typeof onMessage === 'function') {
          onMessage(client, payload.toString('utf8'));
        }
      }
    };

    clients.add(client);
    if (typeof onConnect === 'function') onConnect(client);

    socket.on('data', handleData);
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('end', cleanup);

    if (head && head.length > 0) {
      handleData(head);
    }
  });

  return {
    clients,
    closeAll() {
      clearInterval(heartbeat);
      for (const client of clients) {
        client.close(1001);
      }
      clients.clear();
    }
  };
}
