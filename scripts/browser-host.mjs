import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { constants, watch } from 'node:fs';
import { EXTENSION_ID, SOCKET_PREFIX } from '../lib/extension-id.js';
import { MAX_FRAME, MAX_HOST_TO_EXT_FRAME, lines, writeLine } from '../lib/extension-wire.js';

const [record, mode, ...rest] = process.argv.slice(2);
const launcher = mode === '--tasks';
const origin = launcher ? rest[0] : mode;

if (origin !== 'chrome-extension://' + EXTENSION_ID + '/' || !path.isAbsolute(record || '')) {
  process.exit(2);
}

function frame(value) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > MAX_HOST_TO_EXT_FRAME) throw new Error('frame too large');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(data.length);
  process.stdout.write(Buffer.concat([prefix, data]));
}

async function endpoint() {
  const handle = await fs.open(record, constants.O_RDONLY | constants.O_NOFOLLOW);
  let config;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) || st.size > 2048) {
      throw new Error('invalid record');
    }
    config = JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
  const dir = path.dirname(config.socket);
  const prefixEscaped = SOCKET_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dirRe = new RegExp(`^${prefixEscaped}[A-Za-z0-9_-]{6}$`);
  if (
    !dirRe.test(dir) ||
    path.basename(config.socket) !== 'bridge.sock' ||
    !/^[a-f0-9]{64}$/.test(config.key)
  ) {
    throw new Error('invalid endpoint');
  }
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) {
    throw new Error('invalid owner');
  }
  return config;
}

let peer;
let closed = false;
let paired = false;
let dialing = false;
let timer;
let watcher;
let backoff = 100;
let buffer = Buffer.alloc(0);
let reconnectDeadline = Date.now() + 4800;

function finish() {
  if (closed) return;
  closed = true;
  clearTimeout(timer);
  try {
    watcher?.close();
  } catch {}
  watcher = null;
  peer?.destroy();
  process.stdin.destroy();
  process.stdout.end();
}

function startLinkWatch() {
  if (watcher || closed) return;
  const dir = path.dirname(record);
  const base = path.basename(record);
  try {
    watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (filename && !String(filename).startsWith(base)) return;
      // Instant reconnect when MCP server restarts and atomically publishes a fresh link record
      if (!peer && !dialing) {
        clearTimeout(timer);
        timer = null;
        backoff = 100;
        void dial();
      }
    });
    watcher.on('error', () => {
      try {
        watcher?.close();
      } catch {}
      watcher = null;
    });
  } catch {
    watcher = null;
  }
}

function lost() {
  if (closed) return;
  if (!launcher && paired) {
    frame({ type: 'clear' });
    paired = false;
    reconnectDeadline = Date.now() + 4800;
  }
  if (!launcher && Date.now() >= reconnectDeadline) {
    frame({ type: 'unavailable', error: '请打开 Antigravity 并启用「星光指针」插件。' });
    finish();
    return;
  }
  if (launcher) frame({ type: 'waiting' });
  startLinkWatch();
  clearTimeout(timer);
  timer = setTimeout(
    dial,
    launcher ? backoff : Math.min(backoff, Math.max(0, reconnectDeadline - Date.now()))
  );
  backoff = Math.min(backoff * 2, 400);
}

async function dial() {
  if (closed || dialing || peer) return;
  dialing = true;
  try {
    const config = await endpoint();
    if (closed) return;
    const next = net.createConnection(config.socket);
    peer = next;
    dialing = false;
    next.on('connect', () => {
      backoff = 100;
      writeLine(next, {
        type: 'hello',
        key: config.key,
        browserParent: process.ppid,
        channel: launcher ? 'tasks' : 'page',
      });
    });
    next.on(
      'data',
      lines(
        (message) => {
          if (message.type === 'paired') paired = true;
          frame(message);
          if (!launcher && message.type === 'released') finish();
        },
        () => next.destroy()
      )
    );
    next.on('error', () => {});
    next.on('close', () => {
      if (peer === next) {
        peer = null;
        lost();
      }
    });
  } catch {
    dialing = false;
    if (closed) return;
    lost();
  }
}

process.stdin.on('data', (chunk) => {
  try {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const n = buffer.readUInt32LE(0);
      if (n > MAX_FRAME) throw new Error('invalid frame');
      if (buffer.length < 4 + n) break;
      const msg = JSON.parse(buffer.subarray(4, 4 + n).toString('utf8'));
      buffer = buffer.subarray(4 + n);
      if (msg?.type === 'reply' && peer && !peer.destroyed) writeLine(peer, msg);
    }
  } catch {
    finish();
  }
});

process.stdin.on('end', finish);
process.stdin.on('error', finish);
process.stdout.on('error', finish);
startLinkWatch();
void dial();
