/**
 * The card's two intents, and which one a person arrives at.
 *
 * So the card is a start card on a bare open: its own heading, the name, and one
 * primary button that starts a room here, with the invite path a disclosure under
 * it. An invite in the address is the guest's card: the room is known, the name
 * is asked, and Join leads — the start action stays, quiet, under it.
 *
 * These are the wiring's decisions, driven through structural doubles the way
 * the rest of this suite drives them (`test/join-card-init.test.ts`); the shell
 * markup they take over from, and the stylesheet that decides which action leads,
 * are read as text.
 */
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HOST_RUNS_IN_A_CLIENT } from '../src/browser/host.ts';
import {
  CARD_JOIN_CLASS,
  CARD_START_CLASS,
  cardIntentOf,
  clearNameFailure,
  initJoinCard,
  primaryActionOf,
  showJoinFailure,
  showNameFailure,
} from '../src/browser/join.ts';
import type { JoinCardElements } from '../src/browser/join.ts';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
const card = html.slice(html.indexOf('<div id="join"'), html.indexOf('id="workspace"'));
const main = readFileSync(new URL('../src/browser/main.ts', import.meta.url), 'utf8');

/** The card's live controls, as the bundle wires them onto the shell. */
function elements(over: Partial<JoinCardElements> = {}): JoinCardElements {
  return {
    pane: { className: '' },
    startHeading: { hidden: false },
    joinHeading: { hidden: false },
    invitePath: { open: false },
    inviteReveal: { hidden: false },
    inviteWrap: { hidden: false },
    inviteInput: { value: '' },
    nameInput: { value: '' },
    ...over,
  };
}

const emptyStorage: Pick<Storage, 'getItem'> = { getItem: () => null };

/** What carries the primary look, and what stands down for it, in one card state. */
function rule(selector: string): string {
  const found = style.match(new RegExp(`${selector.replace(/[.#]/g, '\\$&')}\\s*\\{[^}]*\\}`));
  assert.ok(found !== null, `no ${selector} rule in the shell`);
  return found[0];
}

function sliceBetween(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  assert.ok(start !== -1, `no ${from} in the shell`);
  const end = text.indexOf(to, start);
  assert.ok(end !== -1, `no ${to} after ${from} in the shell`);
  return text.slice(start, end);
}

describe('what the address bar makes the card', () => {
  it('a room and its token are the invite; anything short of both is a bare page', () => {
    assert.equal(cardIntentOf(new URLSearchParams('room=r-1&token=tok')), 'join');
    assert.equal(cardIntentOf(new URLSearchParams('debug=1&room=r-1&token=tok')), 'join');
    assert.equal(cardIntentOf(new URLSearchParams('room=%20r-1%20&token=tok')), 'join');
    for (const bare of ['', 'room=r-1', 'token=tok', 'room=&token=', 'room=%20&token=tok', 'debug=1']) {
      assert.equal(cardIntentOf(new URLSearchParams(bare)), 'start', bare);
    }
  });

});

describe('the start card: what a person with no invite reads first', () => {
});

describe('the invite path: the disclosure a person with a link opens', () => {
});

describe('the join card: what a person who followed a link reads', () => {
  it('asks the name and joins the room the address names', () => {
    const wired = elements();
    const intent = initJoinCard(wired, new URLSearchParams('room=r-1&token=tok'), emptyStorage);
    assert.equal(intent, 'join');
    assert.equal(wired.pane.className, CARD_JOIN_CLASS);
    assert.equal(wired.joinHeading.hidden, false, 'the join heading is not read');
    assert.equal(wired.startHeading.hidden, true, 'the start heading leads a guest\'s page');
    assert.equal(wired.invitePath.open, true, 'the join path is shut on a page an invite named');
    assert.equal(wired.inviteReveal.hidden, true, 'a page with a link asks whether it has one');
    assert.equal(wired.inviteWrap.hidden, true, 'the guest is asked to paste the link they followed');
  });

});

describe('the name error stands where the name was asked for', () => {
  it('the name refusal stands at the field, whichever action asked for it', () => {
    // The refusal is a sentence about the name, so it stands at the field: under the button that was
    // pressed, with focus still on the button and the field unmarked, it would read as the button's
    // own failure. The join is the card's action, and it sends the refusal to the field.
    assert.match(
      main,
      /showNameFailure\(nameField, describe\(error\)\)/,
      'a refused name reaches no field',
    );
    assert.equal(
      (main.match(/showNameFailure\(nameField/g) ?? []).length,
      1,
      'a refused name is reported somewhere other than the field',
    );
    // The field's line is the field's: beside the box it is about, above the invite path, and
    // hidden while it is empty.
    const label = card.indexOf('<label>Your name');
    const input = card.indexOf('id="name"');
    const error = card.indexOf('id="name-error"');
    const path = card.indexOf('id="invite-path"');
    assert.ok(label !== -1 && input !== -1 && error !== -1 && path !== -1, 'the card lost a part');
    assert.ok(label < input && input < error && error < path, 'the refusal is not beside the field');
    assert.match(card, /id="name-error" role="alert"/, 'the refusal line announces nothing');
    assert.match(
      card,
      /<input id="name"[^>]*aria-describedby="name-error"/,
      'the line a screen reader is told about is not associated with the field',
    );
    assert.match(rule('#name-error:empty'), /display:\s*none/, 'an empty refusal line holds a gap');
    assert.match(
      style,
      /#join input\[aria-invalid='true'\] \{[^}]*border-color:/,
      'an invalid field is not drawn as one',
    );
  });

  it('the join path clears the field\u2019s refusal too, and writes no name failure of its own', () => {
    const attempt = sliceBetween(main, 'function attemptJoin', 'async function runJoin');
    assert.ok(
      !/hostError\.textContent = (?!'')/.test(attempt),
      'the join writes its failure into the start action\u2019s error line',
    );
    assert.match(
      attempt,
      /hostError\.textContent = ''/,
      'a stale failure under the start button survives an attempt to join',
    );
    assert.match(attempt, /clearNameFailure\(nameField\)/, 'a stale refusal of the name survives a join');
    assert.match(attempt, /joinError\.textContent = ''/, 'a stale invite refusal survives the next join');
    assert.match(
      attempt,
      /showNameFailure\(nameField, describe\(error\)\)/,
      'a refused name reaches no field on the join path',
    );
  });

});

describe('the name field refuses for itself', () => {
  /** The field and its line, as small as `join.ts` touches them. */
  function fieldDouble() {
    const attributes: Record<string, string> = {};
    const field = {
      focused: 0,
      setAttribute: (name: string, value: string) => void (attributes[name] = value),
      removeAttribute: (name: string) => void delete attributes[name],
      focus: () => void (field.focused += 1),
    };
    return { field, attributes, error: { textContent: '' } };
  }

  it('writes at the field, marks it invalid and puts focus there', () => {
    // Three things go with a refusal at the field: the words beside the box, `aria-invalid` on it,
    // and focus where the person has to type.
    const { field, attributes, error } = fieldDouble();
    showNameFailure({ field, error }, 'Type the name other participants will see.');
    assert.equal(error.textContent, 'Type the name other participants will see.');
    assert.equal(attributes['aria-invalid'], 'true', 'the field is not marked invalid');
    assert.equal(field.focused, 1, 'focus stayed on the button that was pressed');
    clearNameFailure({ field, error });
    assert.equal(error.textContent, '', 'the refusal outlives the value it was about');
    assert.equal(attributes['aria-invalid'], undefined, 'the field is still marked invalid');
  });
});

/**
 * The two states a bare page can be left in before anything the person does:
 * a card that cannot host a room here, and a join that was refused while the
 * invite path was shut. Both are about the same field's own action.
 */
describe('Enter and a refusal where the start card cannot host', () => {
  it('Enter in the name field runs the card\'s own action wherever the card cannot start a room', () => {
    // Where the card cannot start a room — Firefox and Safari, the page-only deploy, `npm run
    // serve` — the invite path is a shut disclosure and is the only action the page has left, so
    // Enter in the name field takes it rather than doing nothing. The join path asks for the link it
    // needs, in its own line, under the button that asked. The reason hosting is not offered already
    // stands beside it, in the card's own words (`#host-note`), so the answer is the action and not
    // a second copy of the sentence.
    assert.equal(primaryActionOf('start', false), 'join', 'Enter did nothing where the card cannot host');
    assert.equal(primaryActionOf('start', true), 'host', 'Enter stopped starting where the card can host');
    assert.equal(primaryActionOf('join', false), 'join', "Enter stopped joining a guest's page");

    const primary = sliceBetween(main, 'function runPrimary', 'hostButton.addEventListener');
    assert.match(
      primary,
      /primaryActionOf\(cardIntent, !hostButton\.hidden\)/,
      'Enter stopped reading whether the card offers to start a room',
    );
    assert.ok(primary.includes('attemptJoin()'), 'Enter with no room to start runs nothing at all');
    assert.ok(!/action === 'none'/.test(primary), 'Enter can still fall through to silence');
    // And the refusal is readable: the join opens the path it writes into.
    assert.match(primary, /attemptJoin\(\)[\s\S]*$/, 'the join is not what Enter runs');
  });

  it('a join refusal opens the invite path it stands in, so it is always read', () => {
    // A bare page's early submit is replayed after the bundle lands with the
    // disclosure still shut; the refusal under Join would be written where nobody
    // can see it.
    const card = { invitePath: { open: false }, joinError: { textContent: '' } };
    showJoinFailure(card, 'Paste an invite link to join.');
    assert.equal(card.invitePath.open, true, 'the refusal was written inside a shut disclosure');
    assert.equal(card.joinError.textContent, 'Paste an invite link to join.');
  });

});
