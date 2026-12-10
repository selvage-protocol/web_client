/**
 * The relay proof: `/meta`, the WebSocket upgrade and a seated room, read at the page's
 * own origin.
 *
 *   node scripts/check-relay.mjs <base-url> [dist-dir]
 *
 * The page served at `/` is compared byte for byte against `dist/index.html`:
 * in the local `dist/` by default, or in the named tree, which is how the
 * smoke names the tree it extracted from the built image (`dist/` is built in
 * the image and not committed).
 *
 * `scripts/container-smoke.sh` runs the page image with `SELVAGE_SERVER` naming a server
 * and then runs this against the port the page publishes. Three things the relay's whole
 * point is made of have to hold at once there: `/meta` answers a Selvage body — a JSON
 * document whose `wire_versions` carries `selvage/2`, which is what the browser's
 * advisory read is for — on the same host and port that serves `/` (one origin, not a
 * page beside the room); and the socket upgrade through `/session` completes with `101`
 * rather than the page's 404 or a 502, and *seats*: one connection mints a room, a second
 * joins it through that same relay, and the first hears `peer.joined`.
 *
 * Every read is bounded and reports what it was waiting for, so a relay that answers
 * nothing fails here rather than hanging the smoke. A refusal is reported as the
 * server's own code rather than as a timeout: the socket's frames are read for
 * `session.error` and for an error response while any event is awaited.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';

import { WIRE_VERSION } from '../src/engine/envelope.ts';

const base = (process.argv[2] ?? '').replace(/\/+$/, '');
if (base === '') {
  console.error('usage: node scripts/check-relay.mjs <base-url>');
  process.exit(2);
}
if (typeof WebSocket !== 'function') {
  console.error('check-relay.mjs needs the WebSocket global, which Node 22 and newer have');
  process.exit(2);
}
const waitMs = Number(process.env.RELAY_CHECK_WAIT_MS ?? 15000);
const wire = WIRE_VERSION;
const origin = new URL(base);
// The socket and the `/meta` read have to land on the same origin: a base over https
// dials the socket over wss to the TLS port, and a base carrying a path would put the
// two halves on different servers, since only the read keeps the prefix. Both halves
// are therefore derived from this one origin, and a path is refused outright.
if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
  console.error(`check-relay.mjs wants an http:// or https:// base, got ${base}`);
  process.exit(2);
}
if (origin.pathname !== '' && origin.pathname !== '/') {
  console.error(`check-relay.mjs wants an authority-only base with no path, got ${base}`);
  process.exit(2);
}
const wsScheme = origin.protocol === 'https:' ? 'wss' : 'ws';
const wsBase = `${wsScheme}://${origin.host}`;
const plainRequest = origin.protocol === 'https:' ? httpsRequest : httpRequest;

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function get(path, what) {
  let response;
  try {
    response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(waitMs) });
  } catch (error) {
    fail(`${what}: ${base}${path} did not answer within ${waitMs}ms (${error.message})`);
  }
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body, text: body.toString('utf8') };
}

/**
 * The server's own refusal, in either shape the protocol gives it: a `session.error`
 * event for a fault no request id can be attached to, or an error response to one
 * that has an id. The code is what a receiver reads, so it is what a failure says.
 */
function refusalOf(frame) {
  if (frame === null || typeof frame !== 'object') return null;
  const error = frame.event === 'session.error' ? frame.params : frame.error;
  if (error === null || typeof error !== 'object') return null;
  if (typeof error.code !== 'string') return null;
  const message = typeof error.message === 'string' ? `: ${error.message}` : '';
  return `${error.code}${message}`;
}

/** A socket that yields one event at a time, with the deadline on the wait. */
function connect(url) {
  const ws = new WebSocket(url);
  const frames = [];
  const waiters = [];
  const skipped = [];
  const settle = () => {
    while (waiters.length > 0 && frames.length > 0) waiters.shift()();
  };
  ws.addEventListener('message', (event) => {
    let frame = { raw: true };
    if (typeof event.data === 'string') {
      try {
        frame = JSON.parse(event.data);
      } catch {
        frame = { raw: true };
      }
    }
    frames.push(frame);
    settle();
  });
  ws.addEventListener('close', () => {
    frames.push(null);
    settle();
  });
  return {
    opened: new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', () => reject(new Error(`${url} refused the upgrade`)));
    }),
    send(value) {
      ws.send(JSON.stringify(value));
    },
    async event(named) {
      for (;;) {
        if (frames.length === 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(
                new Error(`no ${named} within ${waitMs}ms (frames seen: ${skipped.join(', ') || 'none'})`),
              ),
              waitMs,
            );
            timer.unref();
            waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        const frame = frames.shift();
        if (frame === null) fail(`the socket to ${url} closed while waiting for ${named}`);
        const refusal = refusalOf(frame);
        if (refusal !== null) fail(`the server refused over ${url}: ${refusal}`);
        if (frame?.event === named) return frame;
        skipped.push(frame?.event ?? '(no event)');
      }
    },
    close() {
      ws.close();
    },
  };
}

/** The upgrade as a plain HTTP request, so the status line itself is readable. */
function upgrade() {
  const request = new URL(`${base}/session`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the upgrade was not answered within the deadline')),
      waitMs,
    );
    const client = plainRequest({
      host: request.hostname,
      port: request.port,
      path: request.pathname,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });
    client.on('upgrade', (response) => {
      clearTimeout(timer);
      response.socket.destroy();
      resolve(response.statusCode);
    });
    client.on('response', (response) => {
      clearTimeout(timer);
      response.resume();
      reject(new Error(`/session answered ${response.statusCode}, not an upgrade`));
    });
    client.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    client.end();
  });
}

function hello(name) {
  return { id: 1, method: 'session.hello', params: { display_name: name }, v: wire };
}

const meta = await get('/meta', 'the relayed /meta read');
if (meta.status !== 200) {
  fail(`/meta answered ${meta.status} through the relay, want 200`);
}
if (!(meta.headers.get('content-type') ?? '').includes('application/json')) {
  fail(`/meta answered content-type ${meta.headers.get('content-type')}, want a JSON body`);
}
let body;
try {
  body = JSON.parse(meta.text);
} catch {
  fail(`/meta answered a body that is not JSON: ${meta.text.slice(0, 120)}`);
}
if (typeof body.server !== 'string' || !body.server.startsWith('selvaged/')) {
  fail(`/meta answered server ${JSON.stringify(body.server)}, which is not a Selvage server`);
}
if (!Array.isArray(body.wire_versions) || !body.wire_versions.includes(wire)) {
  fail(`/meta advertises wire_versions ${JSON.stringify(body.wire_versions)}, want ${wire} among them`);
}
if (!Array.isArray(body.capabilities)) {
  fail(`/meta advertises capabilities ${JSON.stringify(body.capabilities)}, want a list`);
}
// The relay's session location times out an idle upstream read at 300s
// (`packaging/relay.conf.template`), so a server advertising a ping interval past
// that loses its seated sockets every timeout even though the room itself is fine.
// The reference server advertises 30s and clears it by ten times.
const pingIntervalMs = body.keepalive?.ping_interval_ms;
if (
  typeof pingIntervalMs !== 'number'
  || !Number.isFinite(pingIntervalMs)
  || pingIntervalMs <= 0
  || pingIntervalMs > 300_000
) {
  fail(
    `/meta advertises keepalive.ping_interval_ms ${JSON.stringify(pingIntervalMs)}, want a positive number at most 300000 (the relay's 300s read timeout)`,
  );
}
console.log(`meta ok: ${body.server} via ${base}/meta, ${wire}, content-type application/json`);

const shell = readFileSync(
  process.argv[3] === undefined
    ? new URL('../dist/index.html', import.meta.url)
    : join(process.argv[3], 'index.html'),
);
if (shell.length === 0) {
  fail('dist/index.html is empty, so this check would compare nothing');
}
const page = await get('/', 'the page');
if (page.status !== 200) {
  fail(`${base}/ answered ${page.status} through the relay, want the page's own 200`);
}
if (!page.body.equals(shell)) {
  fail(
    `${base}/ did not answer this bundle's dist/index.html byte for byte `
    + `(${page.body.length} bytes, want ${shell.length}), so the relay is not serving the page the image carries`,
  );
}
console.log(`one origin: ${base}/ is this bundle's dist/index.html, ${shell.length} bytes, and /meta is the relayed server's`);

const status = await upgrade().catch((error) => fail(`the /session upgrade failed: ${error.message}`));
if (status !== 101) fail(`/session answered ${status} to an upgrade, want 101`);
console.log('upgrade ok: /session answered 101 through the relay');

const host = connect(`${wsBase}/session`);
await host.opened.catch((error) => fail(`the host socket failed: ${error.message}`));
host.send(hello('relay-host'));
const created = await host.event('room.created');
const room = created?.params?.room_id;
const token = created?.params?.token;
if (typeof room !== 'string' || room === '' || typeof token !== 'string' || token === '') {
  fail(`room.created carried room_id ${JSON.stringify(room)} and token ${JSON.stringify(token)}`);
}

const guest = connect(`${wsBase}/session?room=${room}&token=${token}`);
await guest.opened.catch((error) => fail(`the guest socket failed: ${error.message}`));
guest.send(hello('relay-guest'));
const joined = await guest.event('room.joined');
if (joined?.params?.room_id !== room) {
  fail(`the guest was seated in ${JSON.stringify(joined?.params?.room_id)}, not the room it was handed`);
}
const announced = await host.event('peer.joined');
if (typeof announced?.params?.peer?.peer_id !== 'string') {
  fail(`the host heard ${JSON.stringify(announced)}, which announces no peer`);
}
host.close();
guest.close();
console.log(`room ok: ${room} minted on ${wsBase}/session and joined through the relay, the host hearing peer.joined`);

console.log(`relay OK: ${base} relays /meta and /session to a Selvage server and seats a room there`);
