/**
 * Saving a room path this window has no text for yet.
 *
 * This is a data rule and not a UI one: a download that saves `text(path)` before the room has
 * answered writes an empty file under the right name, and nothing about that file says it is wrong.
 * So the save happens only once text has arrived here, it saves the text that arrived and not the
 * empty string that was there first, and nothing arriving is not the same state as the room
 * answering with an empty document — the page says the wait instead of claiming the room said the
 * file is empty.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FETCH_SETTLE_MS,
  FETCH_STAND_MS,
  fetchAndSave,
  fetchStandMs,
  stillAskingSentence,
  stillEmptySentence,
} from '../src/browser/fetch-download.ts';
import type { FetchSavePorts } from '../src/browser/fetch-download.ts';

/** A room whose answer arrives after `after` polls, the way a real one does over a socket. */
function room(
  text: string,
  { after = 0, fail, present: startsPresent = false }: { after?: number; fail?: string; present?: boolean } = {},
) {
  const saved: Array<[string, string]> = [];
  const polls: number[] = [];
  let present = startsPresent;
  let left = after;
  const ports: FetchSavePorts = {
    has: () => present,
    text: () => (present ? text : ''),
    open: async () => {
      if (fail !== undefined) {
        throw new Error(fail);
      }
      // The room is asked; the answer lands a few turns later.
    },
    save: (path, value) => void saved.push([path, value]),
  };
  return {
    ports,
    saved,
    polls,
    /** The room answers now, which is what a setup does when it does not want to count a poll. */
    deliver() {
      present = true;
    },
    /** One turn of the wait: the room answers when its own count is up. */
    async wait(ms: number) {
      polls.push(ms);
      if (left > 0) {
        left -= 1;
      } else {
        present = true;
      }
    },
  };
}

describe('the stand a fetch waits under', () => {
  it('gives the room a stand derived from the server’s own renewal window', () => {
    // A fold can cost a whole renewal window, so the stand is one window plus the settle, read
    // from the server's number rather than assumed. The fetch cases below pass explicit polls
    // and would not notice the calculation itself changing.
    assert.equal(fetchStandMs(15_000), 15_000 + FETCH_SETTLE_MS);
    assert.ok(fetchStandMs(15_000) > 15_000, 'the stand is shorter than one fold');
    assert.equal(fetchStandMs(30_000), 30_000 + FETCH_SETTLE_MS);
    // With no seated session to read it from, the page falls back to its own number rather than
    // standing for ever or for nothing.
    assert.equal(fetchStandMs(undefined), FETCH_STAND_MS);
  });
});

describe('a path this window already holds', () => {
  it('is saved at once, with no fetch and no message', async () => {
    const held = room('let a = 1;\n');
    held.deliver();
    const outcome = await fetchAndSave('src/main.ts', held.ports, { wait: held.wait });
    assert.deepEqual(outcome, { kind: 'saved', text: 'let a = 1;\n' });
    assert.deepEqual(held.saved, [['src/main.ts', 'let a = 1;\n']]);
    assert.deepEqual(held.polls, [], 'a file this window holds was fetched again');
  });

  it('is saved as it stands when what it holds is nothing, and is never said to be the host’s empty one', async () => {
    // The person's own emptied file, in front of the editor or behind it: it is saved under its own
    // name with nothing in it, and the row says nothing about the host. Reading the empty copy as
    // the room's answer would tell somebody who had cleared a file themselves, and then switched to
    // another one, that `notes.md is still empty — the host sent no text for it`.
    const emptied = room('');
    emptied.deliver();
    const outcome = await fetchAndSave('notes.md', emptied.ports, { wait: emptied.wait });
    assert.notEqual(outcome.kind, 'empty', 'the person’s own emptied file was said to be the host’s');
    assert.deepEqual(outcome, { kind: 'saved', text: '' });
    assert.deepEqual(emptied.saved, [['notes.md', '']], 'the empty file the person asked for was not saved');
    assert.deepEqual(emptied.polls, [], 'a path this window holds was fetched again');
  });
});

describe('a path whose text has not been fetched', () => {
  it('waits for the room and saves the text that arrived, never the empty string', async () => {
    // The heart of it. `text(path)` answers '' the whole time the room is being asked, so a page
    // that saved what it read would hand the person an empty file named `src/main.ts` — with nothing
    // in it to say the real contents were still on their way.
    const arriving = room('fn main() {}\n', { after: 3 });
    const outcome = await fetchAndSave('src/main.rs', arriving.ports, {
      wait: arriving.wait,
      polls: 10,
    });
    assert.deepEqual(outcome, { kind: 'saved', text: 'fn main() {}\n' });
    assert.deepEqual(arriving.saved, [['src/main.rs', 'fn main() {}\n']]);
    assert.equal(arriving.saved.some(([, text]) => text === ''), false, 'an empty file was saved');
    // It really did wait: nothing was saved until the room answered.
    assert.ok(arriving.polls.length >= 3, `the fetch did not wait: ${arriving.polls.length} polls`);
  });

  it('never says a room that has not answered is empty', async () => {
    // The two states share one text — `''` — and differ in whether anything arrived at all. The
    // room answered with an empty document in one, and said nothing in the other; the page cannot
    // read a file out of silence, and saying it is empty is stating a fact it does not have.
    const silent = room('', { after: 99 });
    const outcome = await fetchAndSave('src/main.rs', silent.ports, {
      wait: silent.wait,
      polls: 5,
    });
    assert.equal(outcome.kind, 'pending');
    assert.notEqual(outcome.kind, 'empty', 'silence was reported as the room’s empty answer');
    assert.deepEqual(silent.saved, [], 'a fetch that never landed saved something');
    assert.match(stillAskingSentence('src/main.rs'), /^Still asking the host for src\/main\.rs\. No answer yet\.$/);
    assert.doesNotMatch(stillAskingSentence('src/main.rs'), /empty/i, 'the wait was said as emptiness');
    // The room's own empty answer is the other state, and it is the one `Save empty file` is for.
    const answered = room('', { after: 0 });
    const empty = await fetchAndSave('src/main.rs', answered.ports, {
      wait: answered.wait,
      polls: 3,
    });
    assert.equal(empty.kind, 'empty');
    assert.match(
      stillEmptySentence('src/main.rs'),
      /^src\/main\.rs is still empty\. The host sent no text for it\.$/,
    );
  });

  it('stops at the room’s answer, whether or not that answer carries text', async () => {
    // The answer and the text it carries are one arrival: the room sends one document for the path,
    // and an empty document is its answer that the file it read is empty. A loop that reads on for
    // text past that document waits for a second thing this protocol never sends — against a real
    // `selvaged` the answer landed 101 ms after the ask and the fetch reported it at 3 007 ms, the
    // whole stand, with `Asking the host for …` standing on the screen for all of it.
    const answered = room('', { after: 0 });
    const outcome = await fetchAndSave('empty.txt', answered.ports, {
      wait: answered.wait,
      polls: 5,
    });
    assert.equal(outcome.kind, 'empty');
    assert.deepEqual(answered.saved, [], 'an empty answer was saved without being asked for');
    assert.equal(
      answered.polls.length,
      1,
      `the fetch waited past the answer: ${answered.polls.length} polls of a 5-poll stand`,
    );
  });

  it('reports a fetch the room would not take, and saves nothing', async () => {
    const refusing = room('', { fail: 'the room closed' });
    const outcome = await fetchAndSave('notes.md', refusing.ports, { wait: refusing.wait, polls: 3 });
    assert.equal(outcome.kind, 'failed');
    assert.match(
      outcome.kind === 'failed' ? outcome.sentence : '',
      /^Could not download notes\.md: the room closed$/,
    );
    assert.deepEqual(refusing.saved, []);
  });

});

