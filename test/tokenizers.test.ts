/**
 * The page's own Monarch sets — JSON, TOML and Nix — driven through the real
 * lexer. `test/languages.test.ts` maps a room path to a language id; nothing
 * tokenized the sets those ids load, so a set that threw on its first
 * assignment line would pass every test. This drives the real lexer over each set.
 *
 * The path here is Monaco's own: `compile()` the language definition, then
 * `MonarchTokenizer` over the lines. That is the whole point of the shape —
 * Monaco's `registerLanguage` hands the tokenizer the *language definition*
 * alone (`_.contribution.js`), so the `brackets` in `conf` never reach it, and
 * a `@brackets` character with no pair in the definition throws on the line
 * that carries it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { compile } from 'monaco-editor/editor/standalone/common/monarch/monarchCompile.js';
import { MonarchTokenizer } from 'monaco-editor/editor/standalone/common/monarch/monarchLexer.js';

import { language as jsonLanguage } from '../src/browser/tokenizers/json.ts';
import { language as nixLanguage } from '../src/browser/tokenizers/nix.ts';
import { language as tomlLanguage } from '../src/browser/tokenizers/toml.ts';

/** The two services `MonarchTokenizer` reads: nothing here needs a DOM. */
const languageService = {
  isRegisteredLanguageId: () => false,
  getLanguageIdByLanguageName: () => null,
  getLanguageIdByMimeType: () => null,
  languageIdCodec: { encodeLanguageId: () => 0 },
};
const configuration = {
  getValue: () => 20_000,
  onDidChangeConfiguration: () => ({ dispose: () => {} }),
};
const theme = { getColorTheme: () => ({ tokenTheme: {} }) };

/** One token as the test reads it: the text it covers, and its class. */
type Piece = [text: string, type: string];

/**
 * Tokenizes a document the way Monaco does: each line through the lexer, the
 * end state carried into the next, so a state opened on one line (a multi-line
 * string) is still open on the one after it.
 */
function tokenize(languageId: string, language: unknown, source: string): Piece[][] {
  const lexer = compile(languageId, language);
  const tokenizer = new MonarchTokenizer(
    languageService as never,
    theme as never,
    languageId,
    lexer as never,
    configuration as never,
  );
  const lines = source.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  let state = tokenizer.getInitialState();
  return lines.map((line, at) => {
    const hasEOL = at < lines.length - 1 || source.endsWith('\n');
    const result = tokenizer.tokenize(line, hasEOL, state);
    state = result.endState;
    return result.tokens.map((token, index) => [
      line.slice(token.offset, result.tokens[index + 1]?.offset ?? line.length),
      token.type,
    ]);
  });
}

/** The pieces of one line. */
function line(pieces: Piece[][], at: number): Piece[] {
  const found = pieces[at];
  assert.ok(found !== undefined, `the document has no line ${at}`);
  return found;
}

/** Every class the document emitted, for the "it still has colour" assertions. */
function classes(pieces: Piece[][]): Set<string> {
  return new Set(pieces.flat().map(([, type]) => type));
}

const CARGO_TOML = `[package]
name = "selvage"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
lib0 = "0.2"
keywords = [
  "one",
  "two",
]

[profile.release]
description = """
line one
line two
"""
truthy = true
count = 1_000
released = 2026-09-18
`;

describe('the TOML set, over a Cargo.toml', () => {
  it('tokenizes every line, assignment and inline table alike', () => {
    const pieces = tokenize('toml', tomlLanguage, CARGO_TOML);
    assert.equal(pieces.length, 21, 'the document lost lines');
    for (const [at, found] of pieces.entries()) {
      assert.ok(
        found.every(([, type]) => type !== undefined),
        `line ${at} tokenized into nothing`,
      );
    }
  });

});

describe('the JSON set, over a package.json', () => {
  const PACKAGE_JSON = `{
  "name": "selvage",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "build": "node scripts/build.mjs"
  },
  "keywords": ["selvage", "monaco"],
  "count": 3,
  "nothing": null
}
`;

  it('tokenizes every line without throwing', () => {
    const pieces = tokenize('json', jsonLanguage, PACKAGE_JSON);
    assert.equal(pieces.length, 11, 'the document lost lines');
  });

});

describe('the Nix set, over a flake.nix', () => {
  const FLAKE_NIX = `{ pkgs, ... }:

let
  # a comment
  inherit (pkgs) lib;
  version = "0.1.0";
  mkVm = name: ''
    ssh \${name} host
  '';
in
{
  buildInputs = with pkgs; [ cargo rustc ];
  flag = true;
  ratio = 1.5;
  home = builtins.getEnv "HOME";
}
`;

  it('tokenizes every line without throwing', () => {
    const pieces = tokenize('nix', nixLanguage, FLAKE_NIX);
    assert.equal(pieces.length, 16, 'the document lost lines');
  });

});
