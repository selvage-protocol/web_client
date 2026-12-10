/**
 * Leaving a session: the control, the host's question, and the address bar.
 *
 * Review finding. The page provides a way out of a session other than closing
 * the tab: the teardown (`leaveSession`) runs when the room ends under the page,
 * so a guest who wants out must be able to say so, and a host must be able to end
 * the room on purpose.
 *
 * A host's leaving is not the same act as a guest's. The room's state is signed
 * by the host key and the room is destroyed `room_grace_ms` after its **last**
 * connection ends (`PROTOCOL.md` §9), while everyone still in it goes on editing
 * until their own host-away clock passes `awareness_expire_ms` and their sessions
 * end (`§13.8`). So a host's Leave asks before it acts.
 *
 * The page cannot be driven here — `main.ts` is the entry module — so the
 * two-step is `src/browser/leave.ts`, the address-bar rule is `forgetJoinUrl`,
 * and the page's own wiring is pinned by source, the way the reconnecting line
 * is (`test/join-chrome.test.ts`, `scripts/prove-flow2.mjs`).
 */

import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  HOST_LEAVE_QUESTION,
  LEAVE_ASKING_LABEL,
  LEAVE_CANCEL_LABEL,
  LEAVE_HOST_LABEL,
} from '../src/bridge/index.ts';
import { LEAVE_TITLE, wireLeave } from '../src/browser/leave.ts';
import { forgetJoinUrl } from '../src/browser/share.ts';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/browser/main.ts', import.meta.url), 'utf8');

/**
 * A control a test drives: the panel's own DOM, small enough to hold in the hand. Everything the
 * module touches is here — the panel's hidden flag, the question line, the two answers, focus, and
 * the document the outside-press watch hangs on.
 */
function control(hosting: boolean, options: { label?: boolean } = {}) {
  const seen: string[] = [];
  const outside: Array<(event: unknown) => void> = [];
  const make = (tag: string) => {
    const element = {
      tag,
      textContent: '',
      // Hidden to start, as the shell's own `#leave-confirm` is: a panel that begins visible cannot
      // fail the assertions that say a press raised it.
      hidden: true,
      focused: false,
      children: [] as unknown[],
      attributes: {} as Record<string, string>,
      listeners: {} as Record<string, Array<(event: unknown) => void>>,
      setAttribute: (name: string, value: string) => void (element.attributes[name] = value),
      getAttribute: (name: string) => element.attributes[name],
      contains: (node: unknown) => node === element || element.children.includes(node),
      appendChild: (node: unknown) => void element.children.push(node),
      focus: () => void (element.focused = true),
      addEventListener: (type: string, run: (event: unknown) => void) => {
        (element.listeners[type] ??= []).push(run);
      },
      removeEventListener: (type: string, run: (event: unknown) => void) => {
        element.listeners[type] = (element.listeners[type] ?? []).filter((known) => known !== run);
      },
      fire: (type: string, event: unknown = {}) => {
        for (const run of element.listeners[type] ?? []) run(event);
      },
      ownerDocument: {
        addEventListener: (type: string, run: (event: unknown) => void) => {
          if (type === 'pointerdown') outside.push(run);
        },
        removeEventListener: () => {},
      },
    };
    return element;
  };
  const panel = make('div');
  const question = make('p');
  const button = make('button');
  const cancel = make('button');
  const go = make('button');
  // The span a phone's control keeps its words in while the icon takes their place.
  const label = make('span');
  // The panel is what holds its own question and the two answers, which is what makes a press on
  // either of them a press inside the panel.
  panel.children.push(question, cancel, go);
  const leave = wireLeave({
    hosting: () => hosting,
    ...options,
    surface: {
      panel: panel as unknown as HTMLElement,
      question: question as unknown as HTMLElement,
      button: button as unknown as HTMLElement,
      cancel: cancel as unknown as HTMLButtonElement,
      go: go as unknown as HTMLButtonElement,
      ...(options.label === true ? { label: label as unknown as HTMLElement } : {}),
    },
    leave: () => void seen.push('left'),
  });
  return { panel, question, button, label, cancel, go, seen, outside, leave };
}

describe('the way out of a session', () => {
  it('leaves at once for a guest, whose going costs nobody else anything', () => {
    const guest = control(false);
    guest.leave.press();
    assert.deepEqual(guest.seen, ['left'], 'a guest’s press asked a question');
    assert.equal(guest.panel.hidden, true, 'a guest’s press raised a panel');
    assert.equal(guest.button.textContent, '', 'the control’s own words changed');
  });

  it('leaves on the answer that says so, and on nothing else', () => {
    const host = control(true);
    host.leave.press();
    assert.equal(host.button.attributes['aria-expanded'], 'true', 'the control does not say it is open');
    host.cancel.fire('click');
    assert.deepEqual(host.seen, [], 'Cancel left the room');
    assert.equal(host.panel.hidden, true, 'Cancel left the question up');
    assert.equal(
      host.button.attributes['aria-expanded'],
      'false',
      'the control still says it is open after Cancel',
    );
    assert.equal(host.button.focused, true, 'Cancel dropped focus on the floor');
    host.leave.press();
    host.go.fire('click');
    assert.deepEqual(host.seen, ['left'], 'the answer did not leave');
    assert.equal(host.panel.hidden, true, 'the panel outlived the answer');
  });

  it('takes the question away on Escape, and on a press anywhere else', () => {
    const host = control(true);
    host.leave.press();
    let prevented = 0;
    host.panel.fire('keydown', { key: 'Escape', preventDefault: () => void (prevented += 1) });
    assert.equal(prevented, 1, 'Escape was left to the browser');
    assert.equal(host.panel.hidden, true, 'Escape did not take the question away');
    assert.deepEqual(host.seen, [], 'Escape left the room');
    host.leave.press();
    host.outside[0]?.({ target: { tagName: 'DIV' } });
    assert.equal(host.panel.hidden, true, 'a press anywhere else left the question standing');
    // A press inside the panel, or on the control itself, is not a press anywhere else.
    host.leave.press();
    host.outside[0]?.({ target: host.go });
    assert.equal(host.panel.hidden, false, 'a press on the panel’s own answer dismissed it');
    host.outside[0]?.({ target: host.button });
    assert.equal(host.panel.hidden, false, 'a press on the control that asked dismissed it');
  });

  it('owns the panel state, so a room ending under it leaves the control at rest', () => {
    // The page calls `close` when the session ends: a question left open with its flag set would make
    // the next hosted session's first press do nothing visible.
    const host = control(true);
    host.leave.press();
    assert.equal(host.leave.asking(), true);
    host.leave.close();
    assert.equal(host.panel.hidden, true);
    assert.equal(host.button.attributes['aria-expanded'], 'false');
    assert.equal(host.leave.asking(), false);
    host.leave.press();
    assert.equal(host.panel.hidden, false, 'the next press raised nothing');
  });

  it('ends the session, and a host ends the room for its guests first', () => {
    assert.match(
      main,
      /leave: \(\) => void leaveRoom\(\)/,
      'a leave reaches no teardown',
    );
    assert.match(main, /engine\.closeRoom\(\)[\s\S]{0,200}?leaveSession\(''\)/,
      'a host leaves its guests to wait out the grace');
  });
});

describe('the address bar after a leave', () => {
  it('keeps the page and drops the room, its token and its keys', () => {
    const calls: unknown[][] = [];
    forgetJoinUrl(
      { replaceState: (...args: unknown[]) => void calls.push(args) },
      'https://edit.example/?room=r-1&token=tok#k=key&h=host',
    );
    assert.deepEqual(calls, [[null, '', '/']], 'the link the room was joined by stays in the bar');
  });

  it('leaves a page with nothing of the room in its address alone', () => {
    const calls: unknown[][] = [];
    forgetJoinUrl(
      { replaceState: (...args: unknown[]) => void calls.push(args) },
      'https://edit.example/index.html',
    );
    assert.deepEqual(calls, [], 'an untouched address bar was rewritten');
  });

  it('survives a history that refuses the write, which a `file://` page has', () => {
    assert.doesNotThrow(() =>
      forgetJoinUrl(
        {
          replaceState: () => {
            throw new Error('The operation is insecure.');
          },
        },
        'file:///home/me/index.html?room=r-1&token=tok',
      ),
    );
  });

  it('runs in the page’s own teardown, so every leave takes the link with it', () => {
    const teardown = /function leaveSession\(sentence: string\)[\s\S]*?\n\}/.exec(main)?.[0] ?? '';
    assert.ok(teardown !== '', 'the page has no teardown to read');
    assert.match(
      teardown,
      /forgetJoinUrl\(window\.history, window\.location\.href\)/,
      'a page that left the room still carries its way back in',
    );
  });
});
