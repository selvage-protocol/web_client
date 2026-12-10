/**
 * The browser socket factory carries the inbound bound the Node factory carries.
 *
 * `ws` enforces `MAX_INBOUND_MESSAGE_BYTES` as its `maxPayload`, but the browser's
 * `WebSocket` has no such option, so a bare `new WebSocket(url)` delivered a message of
 * any size. The factory therefore ends the socket on a message over the bound and
 * delivers nothing for it, which is what `ws` and `PROTOCOL.md` §2.1 do.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_INBOUND_MESSAGE_BYTES } from '../src/engine/transport.ts';
import { nativeWebSocketFactory } from '../src/browser/transport.ts';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  binaryType?: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closes = 0;
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.closes += 1;
  }
}

describe('nativeWebSocketFactory inbound bound', () => {
  it('ends the socket and delivers nothing for a message over the bound', () => {
    const original = globalThis.WebSocket;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    try {
      const socket = nativeWebSocketFactory('wss://example.invalid/session');
      const fake = FakeWebSocket.instances.at(-1);
      assert.ok(fake !== undefined);
      const received: Uint8Array[] = [];
      socket.onmessage = (event) => {
        if (event.data instanceof Uint8Array) received.push(event.data);
      };
      fake.onmessage?.({ data: new Uint8Array(MAX_INBOUND_MESSAGE_BYTES + 1) });
      assert.equal(received.length, 0);
      assert.equal(fake.closes, 1);
      // At the bound a fresh socket delivers the message and stays up.
      const atBound = nativeWebSocketFactory('wss://example.invalid/session');
      const atBoundFake = FakeWebSocket.instances.at(-1);
      assert.ok(atBoundFake !== undefined);
      atBound.onmessage = (event) => {
        if (event.data instanceof Uint8Array) received.push(event.data);
      };
      atBoundFake.onmessage?.({ data: new Uint8Array(MAX_INBOUND_MESSAGE_BYTES) });
      assert.equal(received.length, 1);
      assert.equal(atBoundFake.closes, 0);
    } finally {
      globalThis.WebSocket = original;
    }
  });
});
