// DSH mobile relay: one process fronting many PCs, each publishing its own tunnel under a host id.
//
//   phone --HTTPS--> nginx --(X-Relay-Host: pc2)--> 127.0.0.1:18081 ─┐
//                                                                    ├─ tunnels["pc2"] ──WSS──> PC 2
//   nginx /tunnel?host=pc2&token=… ───────────────────────────────────┘
//
// The app listener is raw TCP, so the relay peeks at the request head to read X-Relay-Host and then
// forwards the buffered bytes verbatim: nothing is re-serialized.
//
// Frames: [type:1][streamId:4 BE][payload...]     1=OPEN 2=DATA 3=CLOSE
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

const WS_PORT = Number(process.env.RELAY_WS_PORT ?? 8899);
const APP_PORT = Number(process.env.RELAY_APP_PORT ?? 18081);
const TOKEN = process.env.RELAY_TOKEN ?? '';
const DEFAULT_HOST = (process.env.RELAY_DEFAULT_HOST ?? 'default').toLowerCase();
const MAX_FRAME = 64 * 1024;
const HIGH_WATER = 8 * 1024 * 1024;
const HOST_PATTERN = /^[a-z0-9-]{1,32}$/u;

const OPEN = 1;
const DATA = 2;
const CLOSE = 3;

const DEBUG = process.env.RELAY_DEBUG === '1';
const log = (...parts) => { if (DEBUG) console.log('[relay:debug]', ...parts); };

if (TOKEN.length < 16) {
    console.error('[relay] RELAY_TOKEN 至少 16 个字符');
    process.exit(1);
}

/** host id -> { socket } ; one tunnel per host, a newer connection replaces the older one. */
const tunnels = new Map();
/** stream id -> { socket, host } ; ids are global so frames stay unambiguous. */
const streams = new Map();
let nextStreamId = 1;

// ---------------------------------------------------------------- websocket framing

function frameHeader(length) {
    const header = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
    header[0] = 0x82; // FIN + binary
    if (length < 126) {
        header[1] = length;
    } else if (length < 65536) {
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }
    return header;
}

function sendFrame(socket, opcode, payload) {
    if (socket.destroyed) return;
    if (opcode === 0x2) {
        socket.write(frameHeader(payload.length));
        socket.write(payload);
        return;
    }
    const header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = payload.length;
    socket.write(header);
    socket.write(payload);
}

function tunnelFrame(type, id, payload) {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32BE(id, 1);
    return payload ? Buffer.concat([head, payload]) : head;
}

/** Wraps one tunnel frame in a WebSocket binary frame and writes it to that host's socket. */
function sendTunnel(host, type, id, payload) {
    const tunnel = tunnels.get(host);
    if (tunnel === undefined || tunnel.socket.destroyed) return false;
    sendFrame(tunnel.socket, 0x2, tunnelFrame(type, id, payload));
    return true;
}

/** Incremental client-frame parser: masks, fragmentation, ping/pong, close. */
function createParser(onEvent) {
    let buffer = Buffer.alloc(0);
    let fragments = [];
    let fragmentOpcode = 0;

    return function feed(chunk) {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        for (;;) {
            if (buffer.length < 2) return;
            const first = buffer[0];
            const second = buffer[1];
            const fin = (first & 0x80) !== 0;
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let length = second & 0x7f;
            let offset = 2;

            if (length === 126) {
                if (buffer.length < offset + 2) return;
                length = buffer.readUInt16BE(offset);
                offset += 2;
            } else if (length === 127) {
                if (buffer.length < offset + 8) return;
                length = Number(buffer.readBigUInt64BE(offset));
                offset += 8;
            }
            const maskOffset = offset;
            if (masked) offset += 4;
            if (buffer.length < offset + length) return;

            let payload = buffer.subarray(offset, offset + length);
            if (masked) {
                const mask = buffer.subarray(maskOffset, maskOffset + 4);
                payload = Buffer.from(payload);
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= mask[i & 3];
                }
            }
            buffer = buffer.subarray(offset + length);

            if (opcode === 0x8) {
                onEvent({ close: true });
                return;
            }
            if (opcode === 0x9) {
                onEvent({ ping: payload });
                continue;
            }
            if (opcode === 0xa) continue;

            if (opcode === 0x0) {
                fragments.push(payload);
            } else {
                fragments = [payload];
                fragmentOpcode = opcode;
            }
            if (!fin) continue;

            const message = Buffer.concat(fragments);
            fragments = [];
            if (fragmentOpcode === 0x2) onEvent({ binary: message });
        }
    };
}

// ---------------------------------------------------------------- stream plumbing

function closeStream(id) {
    const entry = streams.get(id);
    if (entry === undefined) return;
    streams.delete(id);
    entry.socket.destroy();
    sendTunnel(entry.host, CLOSE, id);
}

function bindStream(id, socket, host, initial) {
    log('bind stream', id, 'host', host);
    streams.set(id, { socket, host });

    const push = (chunk) => {
        for (let at = 0; at < chunk.length; at += MAX_FRAME) {
            sendTunnel(host, DATA, id, chunk.subarray(at, at + MAX_FRAME));
        }
    };

    socket.on('data', (chunk) => {
        log('app -> tunnel', id, chunk.length);
        push(chunk);
    });
    socket.on('close', () => {
        if (!streams.has(id)) return;
        streams.delete(id);
        sendTunnel(host, CLOSE, id);
    });
    socket.on('error', () => closeStream(id));

    sendTunnel(host, OPEN, id);
    if (initial !== undefined && initial.length > 0) push(initial);
}

function closeHostStreams(host) {
    for (const [id, entry] of [...streams]) {
        if (entry.host === host) closeStream(id);
    }
}

// ---------------------------------------------------------------- app listener (nginx -> here)

/**
 * Reads the request head only to learn X-Relay-Host, then hands back every byte it consumed so the
 * tunnel forwards the request untouched.
 */
function peekHost(socket, callback) {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) {
            if (buffer.length > 16384) {
                socket.off('data', onData);
                socket.destroy();
            }
            return;
        }
        socket.off('data', onData);
        const head = buffer.subarray(0, end).toString('latin1');
        const match = /^x-relay-host:\s*([A-Za-z0-9-]+)\s*$/im.exec(head);
        const host = match === null || match[1] === undefined ? undefined : match[1].toLowerCase();
        callback(host, buffer);
    };
    socket.on('data', onData);
    socket.once('close', () => socket.off('data', onData));
}

function refuse(socket, status, message) {
    const body = `${message}\n`;
    socket.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\n`
        + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

const appServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    peekHost(socket, (headerHost, buffered) => {
        const host = headerHost ?? DEFAULT_HOST;
        if (!HOST_PATTERN.test(host)) {
            refuse(socket, '400 Bad Request', '主机标识不合法');
            return;
        }
        if (!tunnels.has(host)) {
            log('no tunnel for host', host);
            refuse(socket, '503 Service Unavailable',
                host === DEFAULT_HOST
                    ? '电脑端的中转插件未连接。'
                    : `主机 ${host} 的中转插件未连接。`);
            return;
        }
        const id = nextStreamId++;
        if (nextStreamId > 0xfffffff0) nextStreamId = 1;
        bindStream(id, socket, host, buffered);
    });
});

// ---------------------------------------------------------------- tunnel listener (PC -> here)

const wsServer = http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('WebSocket upgrade required.\n');
});

wsServer.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    if (url.searchParams.get('token') !== TOKEN) {
        log('bad token from', req.socket.remoteAddress);
        socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
        return;
    }
    const host = (url.searchParams.get('host') ?? DEFAULT_HOST).toLowerCase();
    if (!HOST_PATTERN.test(host)) {
        socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
        return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
        return;
    }
    const accept = crypto.createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
    socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '', ''
    ].join('\r\n'));
    socket.setNoDelay(true);

    const previous = tunnels.get(host);
    if (previous !== undefined) {
        console.log(`[relay] 主机 ${host} 的新连接替换旧连接`);
        closeHostStreams(host);
        tunnels.delete(host);
        previous.socket.destroy();
    }
    tunnels.set(host, { socket });
    console.log(`[relay] 插件已连接 host=${host}（当前 ${tunnels.size} 台：${[...tunnels.keys()].join(', ')}）`);

    const feed = createParser((event) => {
        if (event.close) {
            socket.end();
            return;
        }
        if (event.ping) {
            sendFrame(socket, 0xa, event.ping);
            return;
        }
        if (event.binary === undefined) return;
        const message = event.binary;
        if (message.length < 5) return;
        const type = message[0];
        const id = message.readUInt32BE(1);
        const payload = message.subarray(5);
        const entry = streams.get(id);

        if (type === DATA) {
            if (entry === undefined || entry.host !== host) return;
            entry.socket.write(payload);
            return;
        }
        if (type === CLOSE) {
            if (entry === undefined || entry.host !== host) return;
            streams.delete(id);
            if (!entry.socket.destroyed) entry.socket.end();
        }
    });

    socket.on('data', feed);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
        const current = tunnels.get(host);
        if (current === undefined || current.socket !== socket) return;
        tunnels.delete(host);
        console.log(`[relay] 插件已断开 host=${host}（剩余 ${tunnels.size} 台）`);
        closeHostStreams(host);
    });

    const heartbeat = setInterval(() => {
        if (!socket.destroyed && socket.writableLength < HIGH_WATER) sendFrame(socket, 0x9, Buffer.alloc(0));
    }, 30_000);
    socket.on('close', () => clearInterval(heartbeat));
});

appServer.listen(APP_PORT, '0.0.0.0', () => {
    console.log(`[relay] 应用端口 0.0.0.0:${APP_PORT}（由 nginx 反代，默认主机 ${DEFAULT_HOST}）`);
});
wsServer.listen(WS_PORT, '0.0.0.0', () => {
    console.log(`[relay] 隧道端口 0.0.0.0:${WS_PORT}/tunnel?host=…（插件外连）`);
});
