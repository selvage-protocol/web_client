/**
 * The link is the server: the page derives the server from the invite's own
 * origin — its own address for a link in the address bar, the link's address
 * for one pasted in — so a page served from one origin joining a room on
 * another talks to the room's server and never to its own. What the engine
 * derives from the base, and that the page's own address reads back as that
 * base, are pinned here.
 *
 * There is no built-in server: a page that names none — a `file://` page, which
 * no server serves — is refused rather than pointed at a default, because a
 * default is an address the room may not be on.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { metaUrl, sessionUrl } from '../src/engine/index.ts';
import { pageOriginOf, schemeMatchBase, serverBaseOf } from '../src/browser/servers.ts';
import { resolveJoin } from '../src/browser/join.ts';
import { buildShareLink, pageQueryParams, parsePageLink } from '../src/browser/share.ts';

/** The page the guest is standing on, in the case where it is not the room's. */
const PAGE = 'https://page.example/';

describe('the server a link names', () => {

  it('a page that names no server of its own is refused in the card\'s words', () => {
    // A `file://` page is served by no server, so it cannot say where the room
    // lives. There is no default to fall back to, and a default is an address
    // the room may not be on.
    assert.throws(
      () => resolveJoin(new URLSearchParams('room=r-1&token=tok'), '', 'file:///srv/dist/index.html'),
      /This page has no server to join\. Open the link the host sent you\./,
    );
  });

  it('a wire invite the engine reads to one base is joined on that server', () => {
    // The spelling a special scheme does not need, and the http(s) form of the same
    // address: the engine reads each into one base (`sessionBase`), so the server the
    // link named is the server the page dials, and the `/meta` read and the socket are
    // derived from one spelling rather than from two.
    for (const [text, base, meta] of [
      ['ws:other:8080/session?room=r-1&token=tok', 'ws://other:8080', 'https://other:8080/meta'],
      ['wss:other:8080/session?room=r-1&token=tok', 'wss://other:8080', 'https://other:8080/meta'],
      ['http://other:8080/session?room=r-1&token=tok', 'ws://other:8080', 'https://other:8080/meta'],
      ['https://other:8080/session?room=r-1&token=tok', 'wss://other:8080', 'https://other:8080/meta'],
      [
        'ws://other:8080/prefix/session?room=r-1&token=tok',
        'ws://other:8080/prefix',
        'https://other:8080/prefix/meta',
      ],
    ] as const) {
      assert.deepEqual(
        resolveJoin(new URLSearchParams(), text, PAGE),
        { base, room: 'r-1', token: 'tok', fragment: '' },
        text,
      );
      // And on the page the room is served from, the socket the base derives is TLS, and
      // the `/meta` read is the same base's own path over TLS.
      const matched = schemeMatchBase(base, 'https:');
      assert.equal(new URL(sessionUrl(matched, 'r-1', 'tok')).protocol, 'wss:', text);
      assert.equal(metaUrl(matched), meta, text);
    }
  });

  it('a wire invite left without the `//` does not escape the TLS upgrade', () => {
    // `ws:/host/session` is a URL the parser reads by inserting the slashes, so a
    // base handed on as the link wrote it reaches the socket as a cleartext dial:
    // measured in Chromium on the built page, the invite below dials the plain port
    // with the room token in its request line. An `https:` page's rule is that it
    // makes no such subrequest, and this is the spelling that escaped it.
    for (const text of [
      'ws:/other:8080/session?room=r-1&token=tok',
      'ws:other:8080/session?room=r-1&token=tok',
      'WS:/other:8080/session?room=r-1&token=tok',
      'ws:\\other:8080/session?room=r-1&token=tok',
    ]) {
      const joined = resolveJoin(new URLSearchParams(), text, PAGE);
      // The base is the engine's reading of what the parser read: the two slashes it
      // inserted, the path `session` was stripped from, and no trailing slash left on
      // the authority — one base, and one a socket would dial.
      assert.equal(joined.base, 'ws://other:8080', text);
      const base = schemeMatchBase(joined.base, 'https:');
      assert.equal(base, 'wss://other:8080', text);
      assert.equal(new URL(sessionUrl(base, joined.room, joined.token)).protocol, 'wss:', text);
      assert.equal(metaUrl(base), 'https://other:8080/meta', text);
    }
  });
});

describe('a page address read back as a server', () => {
  it('keeps the host, the port and a prefix, and drops the rest', () => {
    assert.equal(serverBaseOf('https://edit.example/?room=r-1&token=tok#frag'), 'wss://edit.example');
    assert.equal(serverBaseOf('http://127.0.0.1:8080/'), 'ws://127.0.0.1:8080');
    assert.equal(serverBaseOf('https://host:8443/proxy/'), 'wss://host:8443/proxy');
    // Neither the credentials nor the query name a server, so neither survives.
    assert.equal(serverBaseOf('https://user:secret@host/?debug=1'), 'wss://host');
  });

});
