/**
 * The join card a guest sees: one name question over a blurred preview, a
 * paste box only on a bare open, and plain-words failures on every
 * socket-failure surface. Owner standard: no connection plumbing anywhere
 * the guest can see — no `ws://`, no bare server address, no token
 * material, no engine words — only words and one next step. Diagnostics
 * live in the console (or behind `?debug=1`), never in default UI.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { SHARED_SESSION_IDENTITY, guestIdentity, hostingIdentity } from '../src/bridge/index.ts';
import {
  ProtocolError,
  TRY_AGAIN_LATER,
  code as errCode,
  encodeKey,
  parseSessionUrl,
} from '../src/engine/index.ts';
import {
  DISPLAY_NAME_KEY,
  INCOMPLETE_INVITE_SENTENCE,
  inviteShortfall,
  joinOnEnter,
  loadDisplayName,
  resolveJoin,
  saveDisplayName,
  validateDisplayName,
} from '../src/browser/join.ts';
import {
  describeJoinError,
  describeJoinErrorForDisplay,
  joinFailureDetail,
} from '../src/browser/transport.ts';
import { buildShareLink, pageQueryParams, parsePageLink } from '../src/browser/share.ts';

const BASE = 'ws://127.0.0.1:9';
/** The page a guest is standing on when it is not the room's own page. */
const PAGE = 'http://127.0.0.1:9/';

/** Owner standard: no plumbing in anything the guest can see. */
function assertNoPlumbing(output: string, where: string): void {
  for (const [name, pattern] of [
    ['wire scheme', /ws:\/\//i],
    ['bare server address', /\d+\.\d+\.\d+\.\d+/],
    ['token material', /token=/i],
    ['close code', /400\d/],
    ['close wording', /close/i],
    ['socket wording', /socket/i],
    ['engine wording', /engine/i],
  ] as Array<[string, RegExp]>) {
    assert.ok(!pattern.test(output), `${where} leaks ${name}: ${output}`);
  }
}

/** Every failure reads as a plain situation with one next step. */
function assertOneAction(output: string, where: string): void {
  assert.ok(
    /retry|reload|fresh link|paste the whole link|shorten it to join|paste an invite/i.test(output),
    `${where} names no next step: ${output}`,
  );
}

/** No raw mechanism wording may reach the card on any join failure. */
function assertPlain(output: string): void {
  assertNoPlumbing(output, 'join failure');
  assertOneAction(output, 'join failure');
}

describe('display-name validation', () => {

  it('32 units join; 33 are refused, never shortened', () => {
    assert.equal(validateDisplayName('a'.repeat(32)), 'a'.repeat(32));
    assert.throws(() => validateDisplayName('a'.repeat(33)), /allows 32.*Shorten it to join/);
  });

  it('counts the protocol unit: astral characters cost two', () => {
    assert.equal(validateDisplayName('😀'.repeat(16)).length, 32);
    assert.throws(() => validateDisplayName('😀'.repeat(17)), /34 characters/);
  });
});

describe('join targets', () => {
  it('a link in the address bar names the page\'s own server', () => {
    assert.deepEqual(
      resolveJoin(new URLSearchParams('room=r-1&token=tok'), '', PAGE),
      { base: BASE, room: 'r-1', token: 'tok', fragment: '' },
    );
  });

  it('a server= parameter in the address bar is an unknown parameter', () => {
    // The page was served by the room's server, so its origin is the server;
    // `server` names nothing the page reads.
    assert.deepEqual(
      resolveJoin(new URLSearchParams('room=r-1&token=tok&server=ws://other:8080'), '', PAGE),
      { base: BASE, room: 'r-1', token: 'tok', fragment: '' },
    );
  });

  it('a literal + names one room, read from the bar or pasted', () => {
    const link = 'https://edit.example/?room=r+1&token=tok';
    const fromBar = resolveJoin(pageQueryParams(new URL(link).search), '', link);
    const fromPaste = resolveJoin(new URLSearchParams(), link, PAGE);
    assert.deepEqual(fromBar, fromPaste);
    assert.equal(fromBar.room, 'r+1');
  });

  it('a page link that repeats the room is refused by name, before any socket', () => {
    const bar = 'https://edit.example/?room=r-1&room=r-2&token=tok';
    // The address bar's own link — the page's own address is the link the bar names — and the
    // same link pasted on a bare page. `§5.1` refuses the repeat, and the room it names is not
    // joined at the first of the two values.
    for (const attempt of [
      () => resolveJoin(pageQueryParams(new URL(bar).search), '', bar),
      () => resolveJoin(new URLSearchParams(), bar, PAGE),
    ]) {
      let thrown: Error | undefined;
      try {
        attempt();
      } catch (error: unknown) {
        thrown = error as Error;
      }
      assert.ok(thrown !== undefined, 'a page link that repeats the room was joined');
      // The refusal names the parameter, and that name is what the guest reads.
      assert.equal(describeJoinError(thrown, BASE), 'the invite names `room` twice');
    }
  });

  it('a bare open joins from a pasted page link, at the link\'s own server', () => {
    assert.deepEqual(
      resolveJoin(new URLSearchParams(), 'https://edit.example/?room=r-1&token=tok', PAGE),
      { base: 'wss://edit.example', room: 'r-1', token: 'tok', fragment: '' },
    );
  });

  it('a bare open still accepts a whole wire invite', () => {
    const parsed = parseSessionUrl('ws://other:8080/session?room=r-1&token=tok');
    assert.ok(parsed?.join.room === 'r-1' && parsed?.join.token === 'tok');
    assert.deepEqual(
      resolveJoin(new URLSearchParams(), 'ws://other:8080/session?room=r-1&token=tok', PAGE),
      { base: 'ws://other:8080', room: 'r-1', token: 'tok', fragment: '' },
    );
  });

  it('a pasted wire invite keeps working with extras, fragments and a second ?', () => {
    // Foreign params are ignored; a fragment or an appended `?debug=1` must
    // not glue into the token the way the address-bar `?debug=1` once did. The
    // fragment itself is carried — it is `§5.1`'s fragment, which is how an
    // invite names its two keys, and what it names is read where the link is
    // handed to the engine.
    for (const invite of [
      'ws://other:8080/session?room=r-1&token=tok&debug=1&foo=bar',
      'ws://other:8080/session?token=tok&room=r-1&utm_source=x',
      'ws://other:8080/session?room=r-1&token=tok#frag',
      'ws://other:8080/session?room=r-1&token=tok?debug=1',
    ]) {
      assert.deepEqual(resolveJoin(new URLSearchParams(), invite, PAGE), {
        base: 'ws://other:8080',
        room: 'r-1',
        token: 'tok',
        fragment: invite.includes('#') ? '#frag' : '',
      });
    }
  });

  it('a room without a token is not a link', () => {
    assert.throws(
      () => resolveJoin(new URLSearchParams('room=r-1'), '', PAGE),
      /Paste an invite link to join\./,
    );
  });

  it('a wire invite may name a server, and only one this page can dial', () => {
    // A pasted wire invite names its server in its authority, and the guest's
    // own browser is what would read `<server>/meta` and open a socket at
    // `<server>/session` from it, so only the schemes a room can live on are
    // used: credentials and an unlisted scheme are the two shapes that reach
    // the base from there.
    for (const invite of [
      'ws://user:secret@other:8080/session?room=r-1&token=tok',
      'ws://user@other:8080/session?room=r-1&token=tok',
      'ftp://other:8080/session?room=r-1&token=tok',
      'data:text/html,x/session?room=r-1&token=tok',
    ]) {
      let thrown: Error | undefined;
      try {
        resolveJoin(new URLSearchParams(), invite, PAGE);
      } catch (error: unknown) {
        thrown = error as Error;
      }
      assert.ok(thrown !== undefined, `${invite} was admitted`);
      assertPlain(thrown.message);
    }
  });

});

describe('display-name persistence', () => {
  it('a refusing storage never breaks the card', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    assert.equal(loadDisplayName(broken), '');
    saveDisplayName(broken, 'sam');
  });
});

describe('a damaged invite is a card sentence, not an engine one', () => {
  const key = encodeKey(new Uint8Array(32).fill(7));
  const whole = `#k=${key}&h=${key}`;
  const addressBar = { base: BASE, room: 'r-1', token: 'tok' };

  it('reads a whole fragment, and the cut ones a chat app leaves', () => {
    assert.equal(
      inviteShortfall({ ...addressBar, fragment: whole }),
      undefined,
      'a whole invite was called damaged',
    );
    // A truncation cuts the fragment first: it is the longest part of the link and it sits
    // after the `#`, so the room and the token arrive whole while a key ends mid-spelling.
    const cut = inviteShortfall({ ...addressBar, fragment: whole.slice(0, whole.length - 4) });
    assert.ok(cut !== undefined && /32-byte key/.test(cut), `no shortfall named: ${cut}`);
    assert.ok(
      inviteShortfall({ ...addressBar, fragment: '' }) !== undefined,
      'a link with no fragment at all passed',
    );
    assert.ok(
      inviteShortfall({ ...addressBar, fragment: `#k=${key}` }) !== undefined,
      'a fragment with no host key passed',
    );
  });

});

describe('join failures in plain words', () => {
  const cases: Array<[string, unknown]> = [
    ['unreachable socket', new Error('the WebSocket reported an error')],
    ['close before open', new Error('the socket closed before it opened: 1006 ')],
    ['refused close wins as refusal', new Error('the socket closed before it opened: 4001 room gone')],
    ['closed with refusal code', new Error('the connection closed with 4002')],
    ['bad room refusal', new ProtocolError(errCode.roomUnknown, 'room_unknown')],
    ['bad token refusal', new ProtocolError(errCode.tokenInvalid, 'token_invalid')],
    ['closed room refusal', new ProtocolError(errCode.roomGone, 'the room is gone')],
    ['hello with no answer', new ProtocolError(errCode.helloRequired, 'the server did not answer session.hello in time')],
    ['abandoned attempt', new Error('the connection attempt was abandoned')],
    ['unusable server address', new TypeError("Failed to construct 'WebSocket': The URL 'junk' is invalid.")],
    [
      'capacity close',
      new ProtocolError(TRY_AGAIN_LATER, 'the socket closed before the session was seated: 1013 server full, try again later'),
    ],
    [
      'a capacity close that reached this side in words alone',
      new Error('the socket closed before the session was seated: 1013 server full, try again later'),
    ],
  ];

  for (const [name, error] of cases) {
    it(`${name} reads plainly with a next step`, () => {
      const output = describeJoinError(error, BASE);
      assertPlain(output);
      assert.ok(/retry|reload|fresh/i.test(output), `no next step: ${output}`);
    });
  }

  it('a capacity fault reads as the full server, read from the code and not the words beside it', () => {
    const full = 'The server is full. Retry in a few minutes.';
    // §2.1: at the connection cap the upgrade is answered and the socket closed 1013, whose
    // reason a server need not write — the engine reads the number (`closeCode`), so the
    // sentence holds whatever the server happened to say.
    assert.equal(
      describeJoinError(
        new ProtocolError(TRY_AGAIN_LATER, 'the socket closed before the session was seated: 1013 hold on'),
        BASE,
      ),
      full,
    );
    // §11's reserved namespace: a room mint is answered, so the refusal carries the code, and
    // the reference server's own text for it never says "server full".
    assert.equal(
      describeJoinError(new ProtocolError('x.server_full', 'the server holds at most 1024 rooms'), BASE),
      full,
    );
    // The wording is the fallback: the shape a bare `Error` took before the engine read the
    // close number, which carries the number in words and no code at all.
    assert.equal(
      describeJoinError(
        new Error('the socket closed before the session was seated: 1013 server full, try again later'),
        BASE,
      ),
      full,
    );
  });

  it('a close §11 does not register reads as a dropped socket, never as a session meaning', () => {
    // §11: 4004–4999 is unregistered and a client **MUST NOT** read session meaning into one,
    // whatever reason a server puts beside it. Close 4004 named a refusal here until the
    // vocabulary was removed (`NOTES.md` §B.45), so the reason below is that old refusal's own
    // sentence: the number is what is read, and it is an ordinary drop of the socket.
    const output = describeJoinError(
      new ProtocolError('closed', 'the socket closed before the session was seated: 4004 the room already has a host'),
      BASE,
    );
    assert.equal(output, "Couldn\u2019t reach the session. Check your connection and retry.");
    assert.doesNotMatch(output, /4004|already has its host/);
  });

  it('the card copy still passes through untouched', () => {
    for (const copy of [
      'Type the name other participants will see.',
      'That invite link does not name a session. Paste the whole link.',
      'Paste an invite link to join.',
    ]) {
      assert.equal(describeJoinError(new Error(copy), BASE), copy);
      assertNoPlumbing(copy, 'card copy');
    }
  });
});

describe('joinOnEnter', () => {
  function key(key: string, repeat = false): { key: string; repeat: boolean; prevented: boolean; preventDefault(): void } {
    return {
      key,
      repeat,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
  }

  it('Enter attempts the join exactly once, with no implicit submit after it', () => {
    const event = key('Enter');
    let attempts = 0;
    joinOnEnter(event, () => {
      attempts += 1;
    });
    assert.equal(attempts, 1);
    assert.equal(event.prevented, true);
  });

  it('a held Enter never re-fires', () => {
    const event = key('Enter', true);
    let attempts = 0;
    joinOnEnter(event, () => {
      attempts += 1;
    });
    assert.equal(attempts, 0);
    assert.equal(event.prevented, false);
  });
});

describe('share-link bar', () => {

});

describe('failure display and diagnostics', () => {
  it('default UI stays plain; only ?debug=1 names the server', () => {
    const error = new Error('the WebSocket reported an error');
    const plain = describeJoinErrorForDisplay(error, BASE, false);
    assert.equal(plain, describeJoinError(error, BASE));
    assertNoPlumbing(plain, 'default failure UI');
    assertOneAction(plain, 'default failure UI');
    const debug = describeJoinErrorForDisplay(error, BASE, true);
    assert.ok(debug.includes(BASE), `debug names no server: ${debug}`);
  });

});

