import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildSite, parseBenchmarkDoc, parseV2Doc } from '../scripts/build-site.mjs';

// Verifies that site/index.html reflects docs/design/v2.md and docs/autonomy-benchmark.md,
// that the interactive v2 diagram matches its reference table, and that site/app.js works cleanly.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(root, p), 'utf8');
const v2Doc = read('docs/design/v2.md');
const benchmarkDoc = read('docs/autonomy-benchmark.md');
const html = read('site/index.html');
const js = read('site/app.js');

const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const textOf = (fragment) => unesc(fragment.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

const buttons = [...html.matchAll(/<button type="button" class="mod" data-module="([^"]+)" data-kind="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)]
  .map((m) => ({
    id: m[1],
    kind: m[2],
    name: textOf(m[3].match(/<span class="mod-name">([\s\S]*?)<\/span>/)[1]),
    badge: textOf(m[3].match(/<span class="mod-status[^"]*">([\s\S]*?)<\/span>/)[1]),
  }));

const indexTable = html.match(/<details class="module-index" id="component-index" open>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
const rows = [...indexTable.matchAll(/<tr data-module="([^"]+)" data-kind="([^"]+)">([\s\S]*?)<\/tr>/g)].map((m) => {
  const cell = (label) => m[3].match(new RegExp(`data-label="${label}">([\\s\\S]*?)</td>`))[1];
  return {
    id: m[1],
    kind: m[2],
    name: textOf(m[3].match(/<th scope="row">([\s\S]*?)<\/th>/)[1]),
    layer: textOf(cell('Layer')),
    summary: textOf(cell('What it does')),
    contract: textOf(cell('Contract')),
    source: textOf(cell('Source')),
  };
});

test('v2.md and autonomy-benchmark.md parse cleanly and match the rendered site', () => {
  const v2 = parseV2Doc(v2Doc);
  const bench = parseBenchmarkDoc(benchmarkDoc);

  assert.deepEqual(v2.stages, ['implement', 'local-check', 'pr', 'ci-wait', 'review', 'fix', 'merge']);
  for (const st of v2.stages) assert.ok(html.includes(`<code>${st}</code>`), `missing stage ${st}`);
  for (const d of v2.directives) assert.ok(html.includes(`<code>${d}</code>`), `missing directive ${d}`);
  for (const f of v2.roleResultFields) assert.ok(html.includes(`<code>${f}</code>`), `missing RoleResult field ${f}`);
  for (const a of v2.adapters) assert.ok(html.includes(`<code>${a}</code>`), `missing adapter ${a}`);

  assert.ok(html.includes('UPGRADE_RESTART_EXIT'));
  assert.ok(html.includes('pinAfterMerge: true'));
  assert.ok(html.includes('solosteward chat'));
  assert.ok(html.includes('Resolved: owner'));

  assert.ok(html.includes(bench.profile), `missing baseline profile ${bench.profile}`);
  for (const d of bench.dims) {
    if (d.id === 'L') continue; // Legacy L (Self-Loop) is retired from the live §8 table.
    assert.ok(html.includes(`<strong>${d.id}</strong>`), `missing dimension ${d.id}`);
    assert.ok(html.includes(d.levels), `missing levels for ${d.id}`);
  }
  assert.ok(!html.includes('<strong>L</strong>'), 'retired dimension L should not be rendered in live §8 table');
  assert.ok(html.includes('min(floor(mean(levels)), min(levels) + 1)'));
  assert.ok(html.includes('overall = min(U, L, I, D)'));
  assert.ok(html.includes('scope-violation'));
  assert.ok(html.includes('72h effective-time window'));
});

test('every diagram node matches its reference table row and sits in a labelled group', () => {
  assert.ok(buttons.length >= 10);
  assert.equal(buttons.length, rows.length, 'every button has a matching table row');
  assert.deepEqual(buttons.map((b) => b.id), rows.map((r) => r.id));
  for (const b of buttons) {
    const r = rows.find((x) => x.id === b.id);
    assert.equal(b.name, r.name);
    assert.equal(b.kind, r.kind);
    assert.ok(r.summary.length > 10);
    assert.ok(r.contract.length > 10);
    assert.ok(r.source.length > 3);
  }

  for (const b of html.matchAll(/<button type="button" class="mod"([^>]*)>/g)) {
    assert.match(b[1], /aria-expanded="false"/);
    assert.match(b[1], /aria-controls="module-panel"/);
  }
  const groups = [...html.matchAll(/<div class="lane [^"]*" role="group" aria-labelledby="([^"]+)">([\s\S]*?)\n<\/(?:ul|ol)>/g)];
  assert.equal(groups.length, 4);
  for (const [, label] of groups) assert.ok(html.includes(`id="${label}"`), `missing group label ${label}`);
});

test('drift guards: changing v2.md or autonomy-benchmark.md updates the built page or fails loudly', () => {
  const before = buildSite()['index.html'];
  const renamedStage = buildSite({
    v2Doc: v2Doc.replace('`ci-wait`', '`ci-verify`'),
  })['index.html'];
  assert.notEqual(renamedStage, before);
  assert.ok(renamedStage.includes('<code>ci-verify</code>'));

  const changedProfile = buildSite({
    benchmarkDoc: benchmarkDoc.replace('profile U0 L1 I1 D2', 'profile U2 L2 I2 D3'),
  })['index.html'];
  assert.notEqual(changedProfile, before);
  assert.ok(changedProfile.includes('U2 L2 I2 D3'));

  assert.throws(() => buildSite({ v2Doc: '# empty' }), /expected 7 lane stages/);
  assert.throws(() => buildSite({ benchmarkDoc: '# empty' }), /missing scoring row/);
});

function runArch({ wideScreen = true } = {}) {
  class El {
    constructor(tag = 'div', dataset = {}) {
      this.tag = tag; this.dataset = dataset; this.children = []; this.listeners = {}; this.attrs = {};
      this.hidden = false; this.className = ''; this.textContent = ''; this.parent = null; this.focused = 0;
    }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    fire(type, event = {}) { for (const fn of this.listeners[type] ?? []) fn({ key: '', ...event }); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...kids) { for (const k of kids) { k.parent?.children.splice(k.parent.children.indexOf(k), 1); k.parent = this; this.children.push(k); } }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    cloneNode() { const c = new El(this.tag, { ...this.dataset }); c.textContent = this.textContent; return c; }
    closest(sel) { assert.equal(sel, 'li'); return this.item; }
    scrollIntoView(o) { this.scrolled = o; }
    focus() { this.focused++; }
  }
  const make = (tag, text = '') => { const e = new El(tag); e.textContent = text; return e; };
  const sample = rows.slice(0, 3);
  const dock = make('div');
  const panel = make('div');
  panel.hidden = true;
  dock.append(panel);
  const live = make('p');
  const index = make('details');
  index.open = true;
  const arch = make('div');
  const btns = sample.map((m) => {
    const b = new El('button', { module: m.id, kind: m.kind });
    b.attrs['aria-expanded'] = 'false';
    b.item = make('li');
    b.item.append(b);
    return b;
  });
  const rowsByModule = Object.fromEntries(sample.map((m) => {
    const row = new El('tr');
    const cells = {
      Layer: make('td'),
      'What it does': make('td', m.summary),
      Contract: make('td', m.contract),
      Source: make('td', m.source),
    };
    cells.Layer.children = [make('span', m.layer)];
    cells.Layer.firstElementChild = cells.Layer.children[0];
    row.querySelector = (sel) => (sel === 'th' ? make('th', m.name) : cells[/data-label="([^"]+)"/.exec(sel)[1]]);
    return [m.id, row];
  }));
  arch.querySelectorAll = (sel) => { assert.equal(sel, 'button.mod'); return btns; };
  const media = (matches) => { const q = new El(); q.matches = matches; return q; };
  const wide = media(wideScreen);
  const motion = media(false);
  const docStub = {
    querySelector: (sel) => {
      if (sel === '[data-arch]') return arch;
      const row = /^tr\[data-module="([^"]+)"\]$/.exec(sel);
      if (row) return rowsByModule[row[1]] ?? null;
      throw new Error(`stub: unexpected selector ${sel}`);
    },
    getElementById: (id) => ({ 'module-panel': panel, 'panel-slot': dock, 'arch-live': live, 'component-index': index })[id],
    createElement: (tag) => make(tag),
    createTextNode: (text) => make('#text', text),
  };
  const win = {
    matchMedia: (q) => (q === '(min-width: 64rem)' ? wide : q === '(prefers-reduced-motion: reduce)' ? motion : assert.fail(`unexpected media query ${q}`)),
  };
  vm.runInNewContext(js, { document: docStub, window: win });
  return { btns, panel, dock, live, wide, motion, arch, index, sample };
}

test('app.js: selecting a component opens its panel, folds the table, and respects Escape and reduced motion', () => {
  const app = runArch();
  const [first, second] = app.btns;
  assert.equal(app.index.open, false);
  assert.equal(app.panel.hidden, true);

  first.fire('click');
  assert.equal(app.panel.hidden, false);
  assert.equal(first.attrs['aria-expanded'], 'true');
  assert.equal(app.panel.children[0].textContent, app.sample[0].name);
  assert.equal(app.panel.parent, app.dock);
  assert.equal(app.panel.scrolled.behavior, 'smooth');
  assert.match(app.live.textContent, new RegExp(`^${app.sample[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `));

  second.fire('click');
  assert.equal(first.attrs['aria-expanded'], 'false');
  assert.equal(second.attrs['aria-expanded'], 'true');
  second.fire('click');
  assert.equal(app.panel.hidden, true);

  const narrow = runArch({ wideScreen: false });
  narrow.motion.matches = true;
  narrow.btns[0].fire('click');
  assert.equal(narrow.panel.parent, narrow.btns[0].item);
  assert.equal(narrow.panel.scrolled.behavior, 'auto');
  narrow.arch.fire('keydown', { key: 'Escape' });
  assert.equal(narrow.panel.hidden, true);
  assert.equal(narrow.btns[0].focused, 1);
});
