/**
 * Shared-text links must never navigate the session page: the editor's
 * default external opener answers any non-http(s) target with
 * `location.href = href`, so a `file:` link from room content drives the page
 * itself at `file:///...` — refused with a Security Error. The guard swallows
 * everything but web and mail links.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  linkOpensExternally,
  linkTargetScheme,
  registerLinkGuard,
} from '../src/browser/links.ts';
import type { GuardableOpenerService, LinkTarget } from '../src/browser/links.ts';

function fakeService(): { service: GuardableOpenerService; openers: Array<(target: LinkTarget) => boolean | Promise<boolean>>; disposals: () => number } {
  const openers: Array<(target: LinkTarget) => boolean | Promise<boolean>> = [];
  let disposed = 0;
  return {
    openers,
    disposals: () => disposed,
    service: {
      registerOpener: (opener) => {
        openers.push((target) => opener.open(target));
        return { dispose: () => void (disposed += 1) };
      },
    },
  };
}

describe('linkOpensExternally', () => {
  it('lets web and mail links through to the default opener', () => {
    for (const scheme of ['http', 'https', 'mailto', 'HTTP', 'MailTo']) {
      assert.equal(linkOpensExternally(scheme), true, scheme);
    }
  });

  it('swallows file, command, and anything else shared text could name', () => {
    for (const scheme of ['file', 'FILE', 'command', 'vsls', 'vscode-file', 'ftp', '', 'notes.md']) {
      assert.equal(linkOpensExternally(scheme), false, scheme || '(empty)');
    }
  });
});

describe('linkTargetScheme', () => {
  it('reads the scheme from a URI or a raw string', () => {
    assert.equal(linkTargetScheme({ scheme: 'file' }), 'file');
    assert.equal(linkTargetScheme({ scheme: 'https' }), 'https');
    assert.equal(linkTargetScheme('file:///etc/passwd'), 'file');
    assert.equal(linkTargetScheme('https://edit.example/?room=r-1'), 'https');
  });

  it('answers empty for relative targets', () => {
    assert.equal(linkTargetScheme('./other.md'), '');
    assert.equal(linkTargetScheme('notes.md'), '');
  });
});

describe('registerLinkGuard', () => {
  it('hands the registration back, so the caller can drop it', () => {
    const { service, disposals } = fakeService();
    const registration = registerLinkGuard(service);
    assert.equal(disposals(), 0, 'the guard disposed itself the moment it registered');
    registration.dispose();
    assert.equal(disposals(), 1, 'the registration cannot be dropped');
  });

  it('swallows file targets before the default opener runs', async () => {
    const { service, openers } = fakeService();
    registerLinkGuard(service);
    assert.equal(openers.length, 1);
    assert.equal(await openers[0]({ scheme: 'file' }), true);
    assert.equal(await openers[0]('file:///etc/passwd'), true);
  });

  it('leaves web and mail links to the default handling', async () => {
    const { service, openers } = fakeService();
    registerLinkGuard(service);
    assert.equal(await openers[0]({ scheme: 'https' }), false);
    assert.equal(await openers[0]({ scheme: 'http' }), false);
    assert.equal(await openers[0]('mailto:someone@example.com'), false);
  });

  it('swallows command and relative targets too', async () => {
    const { service, openers } = fakeService();
    registerLinkGuard(service);
    assert.equal(await openers[0]('command:editor.action.deleteLines'), true);
    assert.equal(await openers[0]('./other.md'), true);
  });

  it('swallows the shapes the editor actually hands over', async () => {
    // Uppercase strings, the editor's relative-file shape
    // (`file://./relativeFile.txt`, links.js), and URI objects with
    // vendor schemes — all reach the guard, none reach the default opener.
    const { service, openers } = fakeService();
    registerLinkGuard(service);
    assert.equal(await openers[0]('FILE:///etc/passwd'), true);
    assert.equal(await openers[0]('file://./relativeFile.txt'), true);
    assert.equal(await openers[0]({ scheme: 'vscode-file' }), true);
    assert.equal(await openers[0]({ scheme: 'FILE' }), true);
  });
});
