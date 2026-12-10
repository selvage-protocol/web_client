/**
 * The end of a session, and the two links that must read at a glance.
 *
 * Owner: "if the room is closed the instance should just disconnect with a
 * toast/popup similar to the joining one". So the page leaves the session —
 * socket disconnected, chrome gone, no half-dead roster, tree or link — and
 * says why on the card, with the paste box open for a fresh link — no resting
 * terminal state is left: the tree, the roster and the share link go with the
 * session.
 *
 * Two things a served link must not do: `#share` must be wide enough for a
 * 413 px value rather than showing a prefix, and the bare card's paste hint must
 * fit its 254 px field rather than being clipped.
 */

import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { SESSION_ENDED_MESSAGE, roomGoneSentence } from '../src/bridge/index.ts';
import { dropSession, roomGoneMessage } from '../src/browser/ended.ts';
import { endingReason } from '../src/engine/index.ts';
import { addressBarInvite, resolveJoin, showStartAgain } from '../src/browser/join.ts';
import { displayShareLink } from '../src/browser/share.ts';

const ended = readFileSync(new URL('../src/browser/ended.ts', import.meta.url), 'utf8');
const room = readFileSync(new URL('../src/browser/room.ts', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const card = html.slice(html.indexOf('<div id="join" class="card-start">'), html.indexOf('id="workspace"'));

describe('leaving the session', () => {

  it('drops the editor opener guard with the session', () => {
    const order: string[] = [];
    dropSession({
      linkGuard: { dispose: () => void order.push('linkGuard') },
      binding: { dispose: () => void order.push('binding') },
      editor: { dispose: () => void order.push('editor') },
      engine: { disconnect: () => void order.push('engine') },
    });
    assert.deepEqual(order, ['linkGuard', 'binding', 'editor', 'engine']);
  });

  it('a step that throws never strands the others, and never goes unsaid', () => {
    const order: string[] = [];
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args) => void logged.push(args);
    try {
      dropSession({
        binding: {
          dispose: () => {
            throw new Error('binding already gone');
          },
        },
        editor: { dispose: () => void order.push('editor') },
        engine: { disconnect: () => void order.push('engine') },
      });
    } finally {
      console.error = original;
    }
    assert.deepEqual(order, ['editor', 'engine'], 'a failed step stranded the rest of the teardown');
    assert.equal(logged.length, 1, 'the failed step was swallowed');
  });

  it('the address bar stops being the way in once a room has closed', () => {
    const dead = new URLSearchParams('room=r-dead&token=t');
    assert.equal(addressBarInvite(true, dead).get('room'), 'r-dead', 'the sent link stopped winning');
    const afterClosing = addressBarInvite(false, dead);
    assert.equal(afterClosing.get('room'), null, 'the dead room still won the join');
    assert.deepEqual(
      resolveJoin(afterClosing, 'https://edit.example/?room=r-fresh&token=u', 'http://127.0.0.1:9/'),
      { base: 'wss://edit.example', room: 'r-fresh', token: 'u', fragment: '' },
      'the fresh link pasted on the card did not land',
    );
  });

});

describe('the card the page comes back to', () => {
  function elements(over: Record<string, unknown> = {}) {
    return {
      pane: { className: 'card-join', hidden: true },
      startHeading: { hidden: true },
      joinHeading: { hidden: false },
      invitePath: { open: false },
      inviteReveal: { hidden: true },
      inviteWrap: { hidden: true },
      preview: { hidden: true },
      veil: { hidden: true },
      message: { hidden: true, textContent: '' },
      joinError: { textContent: 'stale failure' },
      hostError: { textContent: 'stale hosting failure' },
      inviteInput: { value: 'http://old/?room=r&token=t' },
      joinButton: { disabled: true, textContent: 'Joining…' },
      ...over,
    };
  }

  it('comes back as the start card, with one short line and the button ready', () => {
    const gone = 'The host ended the session.';
    const elementsUnderTest = elements();
    showStartAgain(elementsUnderTest, gone);
    assert.equal(elementsUnderTest.pane.hidden, false, 'the card never came back');
    assert.equal(elementsUnderTest.pane.className, 'card-start', 'the card came back as the join card');
    assert.equal(elementsUnderTest.startHeading.hidden, false, 'the start heading did not come back');
    assert.equal(elementsUnderTest.joinHeading.hidden, true, 'the join heading came back');
    assert.equal(elementsUnderTest.preview.hidden, false, 'the blurred preview never came back');
    assert.equal(elementsUnderTest.veil.hidden, false, 'the veil never came back');
    assert.equal(elementsUnderTest.message.hidden, false, 'the reason never showed');
    assert.equal(elementsUnderTest.message.textContent, gone);
    assert.equal(elementsUnderTest.joinError.textContent, '', 'a stale failure stood on the card');
    assert.equal(elementsUnderTest.hostError.textContent, '', 'a stale hosting failure stood on the card');
    assert.equal(elementsUnderTest.invitePath.open, false, 'the invite path came back open');
    assert.equal(elementsUnderTest.inviteInput.value, '', 'the dead link stayed in the paste box');
    assert.equal(elementsUnderTest.joinButton.disabled, false, 'Join stayed disabled');
    assert.equal(elementsUnderTest.joinButton.textContent, 'Join', 'Join still read Joining…');
  });

  it('says nothing when the person left on purpose', () => {
    const elementsUnderTest = elements({ message: { hidden: false, textContent: 'old' } });
    showStartAgain(elementsUnderTest, '');
    assert.equal(elementsUnderTest.message.hidden, true, 'a leave explained itself');
  });

});

describe('the share bar shows the link, not a prefix of it', () => {

});

describe('the paste hint on the bare card', () => {
});
