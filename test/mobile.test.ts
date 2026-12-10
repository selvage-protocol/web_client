/**
 * The mobile pass: what a touch-only browser is given instead of the desktop
 * layout, and what that costs a device with a pointer (nothing).
 *
 * The decision itself: `mobile.ts` is DOM-free, so the editor options a phone
 * gets and the viewport height it follows are asserted without a browser.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  appHeightFor,
  editorOptionsFor,
  watchTouchQuery,
}  from '../src/browser/mobile.ts';

describe('the editor a phone gets', () => {
  it('hands a pointer device the page’s own editor options', () => {
    assert.deepEqual(editorOptionsFor(false), {
      minimap: { enabled: false },
      renderLineHighlight: 'none',
      wordWrap: 'on',
    });
    // The minimap and the current-line highlight are the design's: it draws neither, at any width,
    // so a pointer device and a phone agree about them and differ only in what a small screen needs.
    assert.equal(editorOptionsFor(true).minimap?.enabled, false);
    assert.equal(editorOptionsFor(true).renderLineHighlight, 'none');
  });

  it('drops the minimap, wraps lines and raises the type on a touch device', () => {
    const phone = editorOptionsFor(true);
    assert.equal(phone.minimap?.enabled, false, 'the minimap still eats 38 px of a 390 px screen');
    assert.equal(phone.wordWrap, 'on', 'a long line still scrolls sideways inside a scrolling page');
    assert.equal(phone.fontSize, 16, 'the editor input is under the size iOS zooms at');
    assert.ok((phone.scrollbar?.verticalScrollbarSize ?? 0) >= 14, 'the scrollbar is a hairline');
    assert.equal(phone.minimap?.side, undefined, 'a side without a minimap');
  });

  it('narrows the gutter, and keeps the one column of it this page draws in', () => {
    // A phone narrows the gutter: the line numbers and fold arrows cost a quarter of the screen
    // for things no phone document needs, while the glyph margin is the column a peer's badge is
    // drawn in and stays. The separation left between the number and the code is 4 px.
    const phone = editorOptionsFor(true);
    assert.equal(phone.lineNumbersMinChars, 2, 'the line-number column is wider than a phone document needs');
    assert.equal(phone.folding, false, 'the fold arrows still take a column of a phone\u2019s gutter');
    assert.equal(phone.lineDecorationsWidth, 14, 'the code is left against the line numbers again');
    assert.equal(phone.glyphMargin, true, 'the peer badges lost the column they are drawn in');
  });
});

describe('the visual viewport a soft keyboard shrinks', () => {
  it('follows a viewport that got shorter without a zoom', () => {
    assert.equal(appHeightFor({ height: 420, scale: 1 }, 844), 420);
  });

  it('leaves the app to its own 100dvh when nothing shrank', () => {
    assert.equal(appHeightFor({ height: 844, scale: 1 }, 844), undefined);
    assert.equal(appHeightFor(undefined, 844), undefined);
  });

  it('declines a pinch-zoom, which is a visual-viewport shrink too', () => {
    assert.equal(appHeightFor({ height: 422, scale: 2 }, 844), undefined);
  });

  it('re-decides when a pointer is attached or removed mid-session', () => {
    const listeners: (() => void)[] = [];
    const query = {
      matches: false,
      addEventListener: (type: string, listener: () => void): void => {
        if (type === 'change') listeners.push(listener);
      },
    };
    const seen: boolean[] = [];
    watchTouchQuery(query, (touch) => seen.push(touch));
    assert.deepEqual(seen, [], 'the decision ran before the device changed');
    assert.equal(listeners.length, 1, 'nothing listens on the touch query');
    query.matches = true;
    for (const listener of listeners) listener();
    assert.deepEqual(seen, [true], 'a pointer attached mid-session never re-applied the decision');
  });
});
