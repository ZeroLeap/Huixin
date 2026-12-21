"use strict";

const { createHash } = require("node:crypto");
const { publicVoiceError } = require("./voice-errors");

const maxMessage = 256 * 1024;
const maxRecording = 16000 * 4 * 150; // 120 s plus cold-start and final partial frame

function rejectUpgrade(socket, status) {
  socket.setTimeout(1000, () => socket.destroy());
  socket.end("HTTP/1.1 " + status + " Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
}

function encode(op, data) {
  const bytes = Buffer.from(data);
  const head = Buffer.alloc(bytes.length < 126 ? 2 : bytes.length <= 65535 ? 4 : 10);
  head[0] = 0x80 | op;
  head[1] = head.length === 2 ? bytes.length : head.length === 4 ? 126 : 127;
  if (head.length === 4) head.writeUInt16BE(bytes.length, 2);
  if (head.length === 10) head.writeBigUInt64BE(BigInt(bytes.length), 2);
  return Buffer.concat([head, bytes]);
}

// RFC 6455 client frames, no extensions negotiated. Control frames may
// interrupt an audio message. Cap both the fragments and the complete stream.
function decoder({ message, pong, end }) {
  let buffer = Buffer.alloc(0), pieces = [], type = 0, length = 0;
  return chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 2) {
      const fin = buffer[0] & 128, op = buffer[0] & 15;
      if ((buffer[0] & 112) || !(buffer[1] & 128)) return end(1002);
      let n = buffer[1] & 127, pos = 2;
      if (op >= 8 && (!fin || n > 125)) return end(1002);
      if (n === 126) {
        if (buffer.length < 4) return;
        n = buffer.readUInt16BE(2);
        if (n < 126) return end(1002);
        pos = 4;
      } else if (n === 127) {
        if (buffer.length < 10) return;
        n = Number(buffer.readBigUInt64BE(2));
        if (n < 65536) return end(1002);
        pos = 10;
      }
      if (n > maxMessage) return end(1009);
      if (buffer.length < pos + 4 + n) return;
      const bytes = buffer.subarray(pos + 4, pos + 4 + n);
      for (let i = 0; i < n; i++) bytes[i] ^= buffer[pos + i % 4];
      buffer = buffer.subarray(pos + 4 + n);
      if (op === 8) return end(n === 1 ? 1002 : 1000);
      if (op === 9) { pong(bytes); continue; }
      if (op === 10) continue;
      if (op > 2 || (type ? op !== 0 : op === 0)) return end(1002);
      if (op) type = op;
      length += n;
      if (length > maxMessage || pieces.length >= 1024) return end(1009);
      pieces.push(bytes);
      if (!fin) continue;
      const data = pieces.length === 1 ? bytes : Buffer.concat(pieces, length);
      if (!message(type, data)) return;
      type = length = 0;
      pieces = [];
    }
  };
}

async function serveVoiceStream(req, socket, head, service, sockets) {
  const key = req.headers["sec-websocket-key"];
  if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket" ||
      req.headers["sec-websocket-version"] !== "13" || !/^[A-Za-z0-9+/]{22}==$/.test(key || "") ||
      req.headers["transfer-encoding"] || req.headers["content-length"]) return rejectUpgrade(socket, 400);
  if (sockets.size >= 4) return rejectUpgrade(socket, 503);
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const handshake = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
  const controller = new AbortController();
  let stream, done = false, total = 0;
  sockets.add(socket);
  const timer = setTimeout(() => socket.destroy(), 180000);
  function cleanup() {
    if (!sockets.delete(socket)) return;
    clearTimeout(timer);
    controller.abort();
    stream?.close();
  }
  function end(code) {
    if (!sockets.has(socket)) return false;
    cleanup();
    const reason = Buffer.alloc(2);
    reason.writeUInt16BE(code);
    socket.end(encode(8, reason), () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    return false;
  }
  function failure(cause) {
    if (controller.signal.aborted) return;
    const error = publicVoiceError(cause);
    socket.write(encode(1, JSON.stringify({ error: error.message, code: error.code })));
    end(1011);
  }
  socket.on("close", cleanup);
  socket.on("end", () => socket.destroy());
  // Allow enough time for a cold-start local Sherpa model load before handshake.
  socket.setTimeout(50000, () => socket.destroy());
  socket.setNoDelay(true);
  try {
    stream = await service.stream({
      signal: controller.signal,
      onMessage(text) {
        if (controller.signal.aborted) return;
        if (socket.writableLength > 512 * 1024) return end(1013);
        socket.write(encode(1, text));
      },
      onClose() { end(1011); },
    });
  } catch (error) {
    if (!controller.signal.aborted) { socket.write(handshake); failure(error); }
    return;
  }
  if (controller.signal.aborted) { stream.close(); return; }
  socket.setTimeout(30000);
  const receive = decoder({
    end, pong: data => socket.write(encode(10, data)),
    message(type, data) {
      if (done) return end(1002);
      if (type === 1) {
        if (!data.equals(Buffer.from("Done"))) return end(1003);
        done = true;
      } else {
        total += data.length;
        if (total > maxRecording) return end(1009);
        if (!data.length || data.length % 4) return end(1007);
        for (let i = 0; i < data.length; i += 4) {
          const sample = data.readFloatLE(i);
          if (!Number.isFinite(sample) || Math.abs(sample) > 8) return end(1007);
        }
      }
      stream.send(done ? "Done" : data);
      return true;
    },
  });
  function handleData(chunk) {
    if (controller.signal.aborted) return;
    try { receive(chunk); } catch (error) { failure(error); }
  }
  socket.write(handshake);
  socket.on("data", handleData);
  if (head.length) handleData(head);
  socket.resume();
}

module.exports = { serveVoiceStream, rejectUpgrade };
