/**
 * Reproducible performance bench for the web client binding hot path.
 *
 * Run with: node scripts/bench-perf.mjs
 * Reports the median of three rounds in milliseconds, with a checksum check.
 * The same script runs against the code before and after a change.
 *
 * Scale is the large end of what a room can hold: the protocol ceiling
 * listing is 100000 paths (see test/tree-view.test.ts), and this scenario
 * uses 4000 open documents, which a monorepo share reaches easily.
 */
import { performance } from 'node:perf_hooks';

/** A DOM double holding only what the binding constructor and dispose touch. */
globalThis.document = {
  createElement: () => ({
    style: {},
    textContent: '',
    append() {},
    remove() {},
  }),
  head: { appendChild: () => {} },
};

const { MonacoBinding } = await import('../src/browser/editor.ts');

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function bench(name, rounds, run, expected) {
  const times = [];
  let checksum = 0;
  for (let round = 0; round < rounds; round += 1) {
    const start = performance.now();
    checksum += run();
    times.push(performance.now() - start);
  }
  if (expected !== undefined && checksum !== expected * rounds) {
    throw new Error(`${name}: checksum ${checksum}, expected ${expected * rounds}`);
  }
  console.log(`${name}: ${median(times).toFixed(1)} ms median of ${rounds} rounds (checksum ${checksum})`);
  return median(times);
}

/** A fake engine with the flow-fixes test shape, over a texts map. */
function makeEngine(texts) {
  const listeners = new Set();
  return {
    listeners,
    session: () => ({ role: 'guest', roomId: 'r-bench', peer: { peer_id: 'self', display_name: 'self', role: 'guest' }, documents: [...texts.keys()].sort() }),
    text: (path) => texts.get(path) ?? '',
    has: (path) => texts.has(path),
    open: async () => {},
    close: async () => {},
    openDocuments: () => [],
    insert: () => {},
    delete: () => {},
    setSelection: () => {},
    setAwareness: () => {},
    presence: () => [],
    resolveSelection: () => undefined,
    peers: () => [],
    // Mirrors the real roomDocuments derivation: a fresh sorted array per call.
    documents: () => [...texts.keys()].sort(),
    grantedPaths: () => [],
    on: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    __emit: (event) => void listeners.forEach((listener) => listener(event)),
  };
}

function makeBindingEngine(texts) {
  const engine = makeEngine(texts);
  const editor = {
    createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
    onDidChangeCursorSelection: () => ({ dispose: () => {} }),
    getSelection: () => null,
    setModel: () => {},
    setPosition: () => {},
    revealPositionInCenter: () => {},
  };
  return new MonacoBinding({
    engine,
    editor,
    onNotice: () => {},
    createModel: (text) => ({
      isDisposed: () => false,
      dispose: () => {},
      getValue: () => text,
      getEOL: () => '\n',
    }),
  });
}

// Scenario 1: the room open set asked about once per listed path.
// 4000 documents held open, one sweep asking isOpenInRoom for every path.
// This is what the tree pays per mark key over a listing of this size.
{
  const texts = new Map();
  for (let index = 0; index < 4000; index += 1) {
    texts.set(`src/mod${index % 40}/file${index}.ts`, 'x'.repeat(64));
  }
  const binding = makeBindingEngine(texts);
  const paths = [...texts.keys()];
  bench('binding isOpenInRoom sweep (4000 docs)', 3, () => {
    let hits = 0;
    for (const path of paths) if (binding.isOpenInRoom(path)) hits += 1;
    for (let index = 0; index < paths.length; index += 2) {
      if (binding.isOpenInRoom(`src/mod00/missing${index}.ts`)) hits += 1;
    }
    return hits;
  }, 4000);
  binding.dispose();
}

