/**
 * The slow-load join card: the shell paints from inline HTML before the bundle
 * arrives, so a guest may type ahead of it — and the wiring must never blow
 * that away. The late bundle must not overwrite the name field with the
 * remembered name, nor park focus pre-load (Firefox: `Layout was forced before
 * the page was fully loaded`).
 */
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DISPLAY_NAME_KEY,
  initJoinCard,
}  from '../src/browser/join.ts';
import type { JoinCardElements } from '../src/browser/join.ts';

function elements(over: Partial<JoinCardElements> = {}): JoinCardElements {
  return {
    pane: { className: 'card-start' },
    startHeading: { hidden: false },
    joinHeading: { hidden: true },
    invitePath: { open: false },
    inviteReveal: { hidden: false },
    inviteWrap: { hidden: false },
    inviteInput: { value: '' },
    nameInput: { value: '' },
    ...over,
  };
}

function storageWith(name: string): Pick<Storage, 'getItem'> {
  return { getItem: (key: string) => (key === DISPLAY_NAME_KEY ? name : null) };
}

const emptyStorage: Pick<Storage, 'getItem'> = { getItem: () => null };

describe('initJoinCard preserves typed state under a slow load', () => {
  it('a name typed before the bundle arrives survives the remembered-name prefill', () => {
    const els = elements({ nameInput: { value: 'typed-ahead' } });
    const intent = initJoinCard(els, new URLSearchParams('room=r-1&token=tok'), storageWith('remembered'));
    assert.equal(els.nameInput.value, 'typed-ahead');
    assert.equal(intent, 'join');
  });

  it('an untouched name field still prefills the remembered name', () => {
    const els = elements();
    initJoinCard(els, new URLSearchParams('room=r-1&token=tok'), storageWith('remembered'));
    assert.equal(els.nameInput.value, 'remembered');
  });

  it('a typed invite on a bare open is kept, and the card stays the one that starts a room', () => {
    const els = elements({ inviteInput: { value: 'https://edit.example/?room=r-1&token=tok' } });
    const intent = initJoinCard(els, new URLSearchParams(), emptyStorage);
    assert.equal(els.inviteInput.value, 'https://edit.example/?room=r-1&token=tok');
    assert.equal(intent, 'start');
    assert.equal(els.invitePath.open, false, 'a bare open asked for a link nobody said they had');
  });

  it('a person who opened the invite path before the bundle arrives keeps it open', () => {
    // The shell paints a bare page with the path shut, so an open one when the bundle
    // lands is the person's own click — and they may be typing in the paste box. The
    // wiring opens the path where the card needs it open; it never shuts what the
    // browser holds open.
    const els = elements({ invitePath: { open: true } });
    const intent = initJoinCard(els, new URLSearchParams(), emptyStorage);
    assert.equal(intent, 'start');
    assert.equal(els.invitePath.open, true, 'the late bundle collapsed the disclosure the person opened');
  });

  it('the join path is opened even where the shell left it shut', () => {
    // On the join intent the disclosure is the way in — Join lives inside it and the
    // paste box is hidden — so it is opened whatever the shell left, never left shut.
    const els = elements({ invitePath: { open: false } });
    const intent = initJoinCard(els, new URLSearchParams('room=r-1&token=tok'), emptyStorage);
    assert.equal(intent, 'join');
    assert.equal(els.invitePath.open, true, 'the join path stayed shut and took the way in with it');
  });

});

describe('join card shell in markup', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

});

describe('join card wiring in main.ts', () => {
  const main = readFileSync(new URL('../src/browser/main.ts', import.meta.url), 'utf8');

});
