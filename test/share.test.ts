/**
 * Page-origin share links: the guest link is the room's own page — its origin
 * is the server the room lives on — carrying `?room=&token=` and nothing else,
 * and a pasted page link reads back into the same join.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildShareLink, pageQueryParams, parsePageLink, repeatedPageName } from '../src/browser/share.ts';

describe('share links', () => {

  it('a plain server is linked over the scheme a browser speaks', () => {
    assert.equal(
      buildShareLink('ws://other:8080', 'r-1', 'tok'),
      'http://other:8080/?room=r-1&token=tok',
    );
    // A trailing slash on the base is not a second path.
    assert.equal(
      buildShareLink('ws://other:8080/', 'r-1', 'tok'),
      'http://other:8080/?room=r-1&token=tok',
    );
  });

  it('a server behind a prefix keeps it: the page is served from the same one', () => {
    assert.equal(
      buildShareLink('wss://host:8443/proxy', 'r-1', 'tok'),
      'https://host:8443/proxy/?room=r-1&token=tok',
    );
  });

  it('carries the fragment, and reads no parameter out of it', () => {
    // `§5.1`'s fragment is the room key and the host key, and it is carried whole so the link can
    // be handed on. What it is never read as is a parameter: `#room=nope` does not rename the
    // room the query named.
    assert.deepEqual(parsePageLink('https://edit.example/?room=r-1&token=tok#frag'), {
      room: 'r-1',
      token: 'tok',
      origin: 'https://edit.example',
      fragment: '#frag',
    });
    assert.deepEqual(parsePageLink('https://edit.example/?room=r-1&token=tok#room=nope'), {
      room: 'r-1',
      token: 'tok',
      origin: 'https://edit.example',
      fragment: '#room=nope',
    });
  });

  it('names the parameter a page link repeats, and no other link', () => {
    assert.equal(
      repeatedPageName('https://edit.example/?room=r-1&room=r-2&token=tok'),
      'the invite names `room` twice',
    );
    assert.equal(
      repeatedPageName('https://edit.example/?room=r-1&token=tok&token=tok-2'),
      'the invite names `token` twice',
    );
    // The positive control: one of each is the ordinary link, whatever else the query carries.
    for (const link of [
      'https://edit.example/?room=r-1&token=tok',
      'https://edit.example/?room=r-1&token=tok&debug=1&server=ws%3A%2F%2Fother%3A8080',
      'https://edit.example/?token=tok&room=r-1#k=room-key&h=host-key',
    ]) {
      assert.equal(repeatedPageName(link), undefined, `${link} was refused`);
    }
    // A page that names one of the two starts a room: a bare page, and not this refusal.
    assert.equal(repeatedPageName('https://edit.example/?room=r-1'), undefined);
    assert.equal(repeatedPageName('https://edit.example/?room=&token='), undefined);
    // A wire invite is not a page: its query is read where the link is taken apart, not by this
    // reader, and a text that is no link at all names no page either.
    assert.equal(repeatedPageName('ws://edit.example/session?room=r-1&room=r-2&token=tok'), undefined);
    assert.equal(repeatedPageName('not a link'), undefined);
  });

  it('decodes values once', () => {
    assert.deepEqual(parsePageLink('https://edit.example/?room=r-1&token=a%26b'), {
      room: 'r-1',
      token: 'a&b',
      origin: 'https://edit.example',
      fragment: '',
    });
    assert.deepEqual(parsePageLink('https://edit.example/?room=r-1&token=a%253Fb'), {
      room: 'r-1',
      token: 'a%3Fb',
      origin: 'https://edit.example',
      fragment: '',
    });
  });
});

describe('page query params', () => {
});
