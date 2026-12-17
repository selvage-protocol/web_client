/**
 * One property over the page-link readers in `share.ts`.
 *
 * A generated link round-trips, a pasted link with a literal `+` names the same
 * room on every reader, a second `?` still separates params, and a link that
 * repeats `room` or `token` is refused instead of read at its first value.
 * The room always carries a `+` so the literal-plus case is never vacuous.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as fc from 'fast-check';

import { buildShareLink, pageQueryParams, parsePageLink } from '../src/browser/share.ts';

const value = fc
  .array(fc.constantFrom(...'abcXYZ019-_.~'.split('')), { minLength: 1, maxLength: 10 })
  .map((chars) => chars.join(''));
const roomWithPlus = value.map((text) => `+${text}`);

describe('share link property', () => {
  it('generated, pasted and repeated page links agree on one room and token', () => {
    fc.assert(
      fc.property(roomWithPlus, value, value, value, (room, token, otherRoom, otherToken) => {
        const origin = 'https://edit.example';
        const fragment = '#k=room-key&h=host-key';
        assert.deepEqual(parsePageLink(buildShareLink('wss://edit.example', room, token, fragment)), {
          room,
          token,
          origin,
          fragment,
        });

        const pasted = `${origin}/?room=${room}&token=${token}`;
        const fromPaste = { room, token, origin, fragment: '' };
        assert.deepEqual(parsePageLink(pasted), fromPaste);
        assert.deepEqual(parsePageLink(`${pasted}?debug=1`), fromPaste);
        const params = pageQueryParams(new URL(pasted).search);
        assert.equal(params.get('room'), room);
        assert.equal(params.get('token'), token);

        assert.equal(parsePageLink(`${origin}/?room=${room}&room=${otherRoom}&token=${token}`), undefined);
        assert.equal(parsePageLink(`${origin}/?room=${room}&token=${token}&token=${otherToken}`), undefined);
      }),
    );
  });
});
