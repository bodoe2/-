const http = require('http');
const net = require('net');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(buf, opcode = 0x2) {
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;

    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskKey = masked ? buffer.subarray(pos, pos + 4) : null;
    if (masked) {
      if (pos + 4 > buffer.length) break;
      pos += 4;
    }
    if (pos + len > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(pos, pos + len));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }
    frames.push({ opcode, payload });
    offset = pos + len;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

/**
 * Localhost-only WebSocket <-> TCP VNC (RFB) proxy so Electron can render
 * QEMU's real guest display inside T-T's main window with zero external deps.
 */
class VmDisplayBridge {
  constructor(vncPort = 5901, onStatus = null) {
    this.vncPort = vncPort;
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.server = null;
    this.wsPort = 0;
    this.token = crypto.randomBytes(16).toString('hex');
    this.connected = false;
    // A VNC client is accepted only while the Virtual PC window owns the display.
    // This prevents a hidden guest canvas from being created over the T-T desktop.
    this.displayAttached = false;
    this.activeSockets = new Set();
    this.pingTimer = null;
  }

  updateVncPort(port) {
    const p = Math.max(5900, Math.min(5999, Math.round(Number(port) || 5901)));
    this.vncPort = p;
    return this.vncPort;
  }

  setDisplayAttached(attached) {
    this.displayAttached = Boolean(attached);
    if (!this.displayAttached) {
      for (const sock of this.activeSockets) {
        try { sock.destroy(); } catch {}
      }
      this.activeSockets.clear();
      this.connected = false;
    }
    return this.displayAttached;
  }

  emit(status, detail = '') {
    this.connected = status === 'connected';
    try { this.onStatus({ status, detail, wsUrl: this.getWsUrl() }); } catch {}
  }

  getWsUrl() {
    if (!this.wsPort) return '';
    return `ws://127.0.0.1:${this.wsPort}/?token=${this.token}`;
  }

  start() {
    if (this.server) return Promise.resolve({ wsUrl: this.getWsUrl(), port: this.wsPort });
    return new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(404);
        res.end();
      });

      server.on('upgrade', (req, clientSocket) => {
        try {
          if (!this.displayAttached) {
            clientSocket.write('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
            clientSocket.destroy();
            return;
          }
          const origin = String(req.headers['origin'] || '');
          const originAllowed = !origin || origin === 'null' || origin.startsWith('app://') || origin.startsWith('file://') || origin.startsWith('http://127.0.0.1');
          if (!originAllowed) {
            clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            clientSocket.destroy();
            return;
          }
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const supplied = Buffer.from(String(url.searchParams.get('token') || ''), 'utf8');
          const expected = Buffer.from(this.token, 'utf8');
          if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            clientSocket.destroy();
            return;
          }
          const key = req.headers['sec-websocket-key'];
          if (!key) {
            clientSocket.destroy();
            return;
          }
          const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
          clientSocket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
          );

          clientSocket.setNoDelay(true);
          const vncSocket = net.createConnection({ host: '127.0.0.1', port: this.vncPort });
          vncSocket.setNoDelay(true);
          this.activeSockets.add(clientSocket);
          this.activeSockets.add(vncSocket);
          let pending = Buffer.alloc(0);

          const cleanup = () => {
            this.activeSockets.delete(clientSocket);
            this.activeSockets.delete(vncSocket);
          };

          vncSocket.on('connect', () => this.emit('connected', '게스트 화면 연결됨'));
          vncSocket.on('data', chunk => {
            try { clientSocket.write(encodeWsFrame(chunk, 0x2)); } catch {}
          });
          vncSocket.on('error', err => {
            this.emit('error', `VNC 연결 실패: ${err.message}`);
            try { clientSocket.destroy(); } catch {}
          });
          vncSocket.on('close', () => {
            this.emit('disconnected', '게스트 화면 연결이 종료되었습니다.');
            try { clientSocket.destroy(); } catch {}
          });

          clientSocket.on('data', chunk => {
            pending = Buffer.concat([pending, chunk]);
            const { frames, remaining } = decodeWsFrames(pending);
            pending = remaining;
            for (const f of frames) {
              if (f.opcode === 0x8) {
                try { vncSocket.destroy(); clientSocket.destroy(); } catch {}
                return;
              }
              if (f.opcode === 0x9) {
                try { clientSocket.write(encodeWsFrame(f.payload, 0xA)); } catch {}
              } else if (f.opcode === 0x2 || f.opcode === 0x1) {
                try { vncSocket.write(f.payload); } catch {}
              }
            }
          });
          clientSocket.on('close', () => { cleanup(); try { vncSocket.destroy(); } catch {} });
          clientSocket.on('error', () => { cleanup(); try { vncSocket.destroy(); } catch {} });
          vncSocket.on('close', cleanup);
        } catch {
          try { clientSocket.destroy(); } catch {}
        }
      });

      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.server = server;
        this.wsPort = addr && typeof addr === 'object' ? addr.port : 0;
        // Periodic WebSocket ping to detect stale connections quickly
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          const pingFrame = encodeWsFrame(Buffer.alloc(0), 0x9);
          for (const sock of this.activeSockets) {
            if (sock && !sock.destroyed && sock._readableState && sock.localPort === this.wsPort) {
              try { sock.write(pingFrame); } catch {}
            }
          }
        }, 15000);
        resolve({ wsUrl: this.getWsUrl(), port: this.wsPort });
      });
    });
  }

  stop() {
    this.setDisplayAttached(false);
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const sock of this.activeSockets) {
      try { sock.destroy(); } catch {}
    }
    this.activeSockets.clear();
    if (this.server) {
      try { this.server.close(); } catch {}
      this.server = null;
      this.wsPort = 0;
      this.connected = false;
    }
  }
}

module.exports = { VmDisplayBridge, encodeWsFrame, decodeWsFrames };
