import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src/index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lint(t, code, filename = 'fixture.tsx') {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-no-stale-effect-state-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  const filePath = join(dir, filename);
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [pluginPath],
      rules: {
        'oxlint-no-stale-effect-state-update/no-stale-effect-state-update': 'error',
      },
    }),
  );
  writeFileSync(filePath, code);
  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', filePath], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 1, result.stderr || result.stdout);
  return JSON.parse(result.stdout).diagnostics;
}

const effect = (body) =>
  `import { useEffect, useState } from 'react';
function View({ id }: { id: string }) {
  const [, set] = useState<unknown>();
  useEffect(() => {
    ${body}
  }, [id]);
}`;

test('flags unguarded .then, .catch, .finally, and async/await state updates inside React effects', (t) => {
  const cases = [
    effect('load(id).then((value) => set(value));'),
    effect('load(id).then(set);'),
    effect("load(id)['then']((value) => set(value));"),
    effect('async function run() { const v = await load(id); set(v); } void run();'),
    effect(
      'const c = new AbortController(); track({ signal: c.signal }); load(id).then((data) => set(data)); return () => c.abort();',
    ),
    effect(
      'const c = new AbortController(); load(c.signal).finally(() => set(false)); return () => c.abort();',
    ),
    effect('const c = new AbortController(); load(c.signal).catch(set); return () => c.abort();'),
    effect(
      'let active = true; load(id).then((value) => { throw new Error(value); }).catch((error) => { set(error.message); }); return () => { active = false; };',
    ),
    effect(
      'let active = true; load().then((x) => { if (active || force) set(x); }); return () => { active = false; };',
    ),
    effect(
      'const c = new AbortController(); async function run() { const [a, b] = await Promise.all([fetch(url, { signal: c.signal }), fetch(url)]); const data = await Promise.all([a.text(), b.text()]); set(data); } void run(); return () => c.abort();',
    ),
    `import * as React from 'react';
function View({ id }: { id: string }) {
  const [, dispatch] = React.useReducer(reducer, null);
  React.useLayoutEffect(() => {
    load(id).then(dispatch);
  }, [id]);
}`,
    `import { useInsertionEffect, useState } from 'react';
function View({ id }: { id: string }) {
  const [, set] = useState<unknown>();
  useInsertionEffect(() => {
    load(id).then(set);
  }, [id]);
}`,
  ];
  for (const code of cases) {
    const diagnostics = lint(t, code);
    assert.equal(diagnostics.length, 1, code);
    assert.equal(
      diagnostics[0].code,
      'oxlint-no-stale-effect-state-update(no-stale-effect-state-update)',
    );
  }
});

test('allows cleanup flags, AbortController cancellation, aborted guards, sequence counters, and sync updates', (t) => {
  const cases = [
    effect(
      'let current = true; load(id).then((value) => { if (current) set(value); }); return () => { current = false; };',
    ),
    effect(
      'let gone = false; load(id).then((data) => { if (gone) return; set(data); }); return () => { gone = true; };',
    ),
    effect(
      'let live = true; async function refresh() { const v = await load(id); if (!live) return; set(v); } void refresh(); return () => { live = false; };',
    ),
    effect(
      'const c = new AbortController(); fetch(url, { signal: c.signal }).then((r) => set(r)); return () => c.abort();',
    ),
    effect(
      'const c = new AbortController(); async function run() { const res = await fetch(url, { signal: c.signal }); const data = await res.json(); set(data); } void run(); return () => c.abort();',
    ),
    effect(
      'const c = new AbortController(); async function run() { const [a, b] = await Promise.all([fetch(url1, { signal: c.signal }), fetch(url2, { signal: c.signal })]); const data = await Promise.all([a.text(), b.text()]); set(data); } void run(); return () => c.abort();',
    ),
    effect(
      'const c = new AbortController(); load(c.signal).finally(() => { if (!c.signal.aborted) set(false); }); return () => c.abort();',
    ),
    effect(
      'let active = true; load(id).then((v) => { throw new Error(v); }).catch((e) => { if (active) set(e.message); }); return () => { active = false; };',
    ),
    effect(
      'const seq = ++generation.current; load().then((x) => { if (seq !== generation.current) return; set(x); });',
    ),
    effect('set(id);'),
    `function View({ id }: { id: string }) {
  function useEffect(fn: () => void) { fn(); }
  useEffect(() => { load(id).then((value) => set(value)); });
}`,
  ];
  for (const code of cases) {
    const diagnostics = lint(t, code);
    assert.deepEqual(diagnostics, [], code);
  }
});

test('exports the rule and default Oxlint plugin metadata', () => {
  assert.equal(plugin.meta.name, 'oxlint-no-stale-effect-state-update');
  assert.equal(plugin.rules['no-stale-effect-state-update'], rule);
  assert.equal(typeof rule.create, 'function');
});
