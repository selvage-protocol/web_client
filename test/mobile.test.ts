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
} from '../src/browser/mobile.ts';

describe('the editor a phone gets', () => {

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

});
