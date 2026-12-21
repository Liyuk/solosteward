import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../scripts/build-site.mjs';

// Checks for the static v2 site in site/. Verifies build determinism, links/anchors, landmarks,
// headings, WCAG 2.2 AA contrast, responsive CSS safeguards, CSP/hygiene rules, and absence of v1 claims.

const root = fileURLToPath(new URL('..', import.meta.url));
const siteDir = join(root, 'site');
const read = (p) => readFileSync(p, 'utf8');
const html = read(join(siteDir, 'index.html'));
const css = read(join(siteDir, 'styles.css'));
const js = read(join(siteDir, 'app.js'));
const siteFiles = { 'index.html': html, 'styles.css': css, 'app.js': js };

const tags = (name) => [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, 'gi'))].map((m) => m[1]);
const attr = (attrs, name) => attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1];
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const textOf = (fragment) => unesc(fragment.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

const FORBIDDEN_DATA = [
  ['unix home path', /\/home\//],
  ['macOS home path', /\/Users\//],
  ['windows drive path', /\b[A-Za-z]:\\/],
  ['tilde path', /(^|[\s"'`(])~\//],
  ['system path', /(^|[\s"'`(])\/(?:tmp|var|etc|root|opt|mnt|srv)\//],
  ['GitHub token prefix', /\bghp_/],
  ['GitHub fine-grained token prefix', /github_pat_/],
  ['API key prefix', /\bsk-[A-Za-z0-9_-]{16,}/],
  ['private key header', /-----BEGIN/],
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/],
  ['real repo issue or PR link', /github\.com\/Liyuk\/(?:roundtable-work|solosteward)\/(issues|pull)\//],
  ['any URL', /https?:\/\//i],
  ['private deployment directory', /\.roundtable/],
];
const PROMISE_PHRASES = [/24\/7/i, /24x7/i, /around the clock/i, /always[- ]on/i, /guarantee/i,
  /never fails/i, /auto(?:matic(?:ally)?)?[- ]merge/i, /merges? automatically/i, /self[- ]heal/i];
const NEGATION = /\b(?:not|no|cannot|can't|without|doesn't|isn't|aren't|won't|nor|neither)\b|n't\b/i;
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

test('site/ holds exactly the expected static files', () => {
  assert.deepEqual(readdirSync(siteDir).sort(), ['app.js', 'index.html', 'styles.css']);
});

test('the checked-in site equals a fresh build from v2.md and autonomy-benchmark.md', () => {
  const fresh = buildSite();
  for (const [name, text] of Object.entries(fresh)) {
    assert.equal(read(join(siteDir, name)), text, `site/${name} is out of date; run npm run build:site`);
  }
  assert.deepEqual(buildSite(), fresh, 'the build must be deterministic');
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'build-site.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('package.json has the build:site script and no runtime dependencies', () => {
  const pkg = JSON.parse(read(join(root, 'package.json')));
  assert.equal(pkg.scripts['build:site'], 'node scripts/build-site.mjs');
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['build:site', 'check', 'check:architecture-refs', 'check:leaks', 'doctor', 'preview:site', 'setup', 'test', 'typecheck', 'validate:site']);
  assert.equal(pkg.dependencies, undefined);
});

test('all local links, assets and anchors resolve; ids are unique', () => {
  assert.equal(new Set(ids).size, ids.length, 'duplicate ids');
  const refs = [];
  for (const m of html.matchAll(/\s(href|src|poster|action|data|srcset)="([^"]*)"/g)) refs.push([m[1], m[2]]);
  assert.ok(refs.length >= 6);
  for (const [name, value] of refs) {
    if (value.startsWith('data:')) continue;
    if (value.startsWith('#')) { assert.ok(ids.includes(value.slice(1)), `${name}=${value}: no such id`); continue; }
    assert.ok(!/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(value), `${name}=${value} is not a local relative reference`);
    assert.ok(existsSync(join(siteDir, value.split(/[?#]/)[0])), `${name}=${value} does not exist in site/`);
  }
  for (const m of html.matchAll(/\s(aria-labelledby|aria-describedby|aria-controls)="([^"]*)"/g)) {
    for (const id of m[2].split(/\s+/)) assert.ok(ids.includes(id), `${m[1]} points to missing id ${id}`);
  }
  const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1].replace(/["']/g, ''));
  for (const u of urls) assert.ok(u.startsWith('data:'), `css url(${u}) must be a data URI`);
  assert.doesNotMatch(css, /@import/);
  assert.ok(refs.some(([n, v]) => n === 'href' && v === 'styles.css'));
  assert.ok(refs.some(([n, v]) => n === 'src' && v === 'app.js'));
});

test('document language, landmarks, skip link and viewport', () => {
  assert.match(html, /<html lang="en">/);
  assert.equal(tags('main').length, 1);
  assert.equal(tags('header').length, 1);
  assert.equal(tags('footer').length, 1);
  assert.ok(tags('nav').length >= 1 && tags('nav').every((a) => attr(a, 'aria-label')), 'every nav needs a label');
  const firstLink = html.match(/<a\b([^>]*)>/)[1];
  assert.equal(attr(firstLink, 'href'), '#main', 'the skip link must be the first link');
  assert.match(firstLink, /skip-link/);
  assert.ok(ids.includes('main'));
  const viewport = html.match(/<meta name="viewport" content="([^"]*)"/)?.[1];
  assert.ok(viewport?.includes('width=device-width'));
  assert.doesNotMatch(viewport, /user-scalable|maximum-scale/, 'zoom must not be disabled');
  assert.match(css, /@media \(min-width: [^)]+\)/);
  assert.match(css, /@media \(max-width: [^)]+\)/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-color-scheme: dark/);
});

test('one h1, headings never skip a level, and concise v2 sections', () => {
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => [Number(m[1]), textOf(m[2])]);
  assert.equal(headings.filter(([l]) => l === 1).length, 1, 'exactly one h1');
  assert.equal(headings[0][0], 1, 'the first heading is the h1');
  let prev = 0;
  for (const [level, text] of headings) {
    assert.ok(level <= prev + 1, `heading "${text}" (h${level}) skips a level after h${prev}`);
    assert.ok(text.length > 0, 'empty heading');
    prev = level;
  }
  const h2 = headings.filter(([l]) => l === 2).map(([, t]) => t);
  assert.deepEqual(h2, [
    '§0 Abstract & Core Design Thesis',
    '§1 Key Architectural Innovations',
    '§2 Interactive v2 Architecture Diagram',
    '§3 Measurement Goals & Quantitative Exit Criteria (U/L/I/D)',
    '§4 Competitive Landscape & Differentiation Matrix',
    '§5 Formal Safety Invariants & Failure-Mode Enforcement',
    '§6 Lanes Pipeline & RoleResult',
    '§7 Pin Self-Install, Rollback & Chat Unblocking',
    '§8 U/L/I/D Baseline & Sub-Metric Table',
  ]);
  const words = textOf(html).split(/\s+/).length;
  assert.ok(words < 3000, `expected concise v2 spec (<3000 words), got ${words}`);
});

test('no v1 host-script claims, no Chinese text, no forbidden data patterns, and no promises', () => {
  for (const v1Term of [
    /rt-work\.sh/i,
    /rt-sched/i,
    /rtd-watchdog/i,
    /front-chief/i,
    /observe-only supervisor/i,
    /cutover is not done/i,
    /host scripts/i,
  ]) {
    assert.doesNotMatch(html, v1Term, `v1 claim ${v1Term} must not appear in site/index.html`);
  }
  for (const [name, text] of Object.entries(siteFiles)) {
    assert.doesNotMatch(text, CJK, `${name}: unexpected CJK text`);
    const lines = text.split('\n');
    for (const [label, re] of FORBIDDEN_DATA) {
      lines.forEach((line, i) => assert.ok(!re.test(line), `site/${name}:${i + 1} matches forbidden pattern "${label}"`));
    }
    lines.forEach((line, i) => {
      const hit = PROMISE_PHRASES.find((re) => re.test(line));
      if (hit) assert.ok(NEGATION.test(line), `site/${name}:${i + 1} uses a promise phrase (${hit}) without a negation`);
    });
    assert.doesNotMatch(text, /github\.com/i);
  }
});

test('no external requests, third-party code, forms, tracking or privileged actions', () => {
  assert.doesNotMatch(html, /<script\b(?![^>]*\ssrc="app\.js")[^>]*>/, 'only app.js may be a script');
  assert.equal(tags('script').length, 1);
  assert.doesNotMatch(html, /<(?:form|iframe|object|embed|input|select|textarea|link\b[^>]*rel="(?:preconnect|dns-prefetch|prefetch|preload))\b/i);
  assert.doesNotMatch(html, /\son[a-z]+="/i, 'no inline event handlers');
  assert.doesNotMatch(html, /\sstyle="/i, 'no inline styles (the CSP forbids them)');
  assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; script-src 'self'; img-src data:; base-uri 'none'; form-action 'none'"/);
  assert.doesNotMatch(js, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|Worker|ServiceWorker)\b/);
  assert.doesNotMatch(js, /\bimport\b|\beval\s*\(|new Function|\binnerHTML\b|\binsertAdjacentHTML\b|document\.write/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|indexedDB|document\.cookie|navigator\.(?:sendBeacon|clipboard)|window\.open|location\s*[.=]|new Image/);
  assert.doesNotMatch(css, /@font-face|@import|url\(\s*["']?https?:/);
  const links = [...html.matchAll(/<a\b([^>]*)>/g)].map((m) => attr(m[1], 'href'));
  assert.ok(links.every((h) => h.startsWith('#')), 'every link is an in-page anchor');
});

test('every button is a real button with an accessible name and no privileged action', () => {
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  assert.ok(buttons.length >= 10);
  for (const [, attrs, inner] of buttons) {
    assert.equal(attr(attrs, 'type'), 'button', `button without type=button: ${attrs}`);
    const visible = textOf(inner.replace(/<span aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, ''));
    const name = attr(attrs, 'aria-label') || visible;
    assert.ok(name && name.length >= 2, `button without an accessible name: ${attrs}`);
  }
  assert.doesNotMatch(html, /role="button"/);
  assert.doesNotMatch(js, /createElement\(\s*['"]button/);
});

test('contrast: text, UI and focus colors meet WCAG 2.2 AA in light and dark', () => {
  const vars = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
  const light = vars(css.match(/:root \{([\s\S]*?)\n\}/)[1]);
  const dark = { ...light, ...vars(css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([\s\S]*?)\n  \}/)[1]) };
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const text = [['ink', 'bg'], ['ink', 'surface'], ['ink', 'surface-2'], ['muted', 'bg'], ['muted', 'surface'], ['muted', 'surface-2'],
    ['accent', 'bg'], ['accent', 'surface'], ['accent', 'surface-2'], ['accent', 'accent-tint'], ['on-accent', 'accent'],
    ['good', 'good-tint'], ['good', 'surface'], ['good', 'bg'], ['good', 'surface-2'], ['warn', 'warn-tint'], ['warn', 'surface'], ['warn', 'bg'], ['warn', 'surface-2'],
    ['info', 'info-tint'], ['info', 'surface'], ['info', 'bg'], ['info', 'surface-2'], ['bad', 'bad-tint'], ['bad', 'surface'], ['bad', 'bg'], ['bad', 'surface-2'],
    ['ink', 'accent-tint'], ['ink', 'good-tint'], ['ink', 'warn-tint'], ['ink', 'bad-tint'], ['muted', 'accent-tint']];
  const nonText = [['line', 'bg'], ['line', 'surface'], ['line', 'surface-2'], ['focus', 'bg'], ['focus', 'surface'], ['focus', 'surface-2'], ['accent', 'bg'], ['accent', 'surface-2'],
    ['warn', 'bg'], ['bad', 'bg'], ['good', 'bg'], ['info', 'bg']];
  for (const [mode, v] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of text) assert.ok(ratio(v[fg], v[bg]) >= 4.5, `${mode}: ${fg} on ${bg} is ${ratio(v[fg], v[bg]).toFixed(2)}`);
    for (const [fg, bg] of nonText) assert.ok(ratio(v[fg], v[bg]) >= 3, `${mode}: ${fg} vs ${bg} is ${ratio(v[fg], v[bg]).toFixed(2)}`);
  }
});

test('layout and sizing safeguards and reduced motion support', () => {
  assert.match(css, /@media \(max-width: 42rem\)[\s\S]*display: block/);
  for (const m of css.matchAll(/(?<![-a-z])(?:width|min-width):\s*(\d+(?:\.\d+)?)px/g)) {
    assert.ok(Number(m[1]) <= 3, `fixed pixel width ${m[0]} must be <= 3px`);
  }
  for (const m of css.matchAll(/minmax\(([^,]+),/g)) {
    const min = m[1].trim();
    assert.ok(min === '0' || min.startsWith('min(100%'), `grid track minimum "${min}" can force horizontal overflow`);
  }
  assert.doesNotMatch(css, /overflow-x:\s*(?:scroll|auto)/);
  assert.match(css, /overflow-wrap/);
  assert.match(css, /min-height: 2\.75rem/);
  assert.doesNotMatch(css, /font-size:\s*\d+px/);
  const reduceBlock = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(reduceBlock);
  assert.match(reduceBlock, /animation: none !important/);
  assert.match(reduceBlock, /transition: none !important/);
  assert.match(reduceBlock, /scroll-behavior: auto !important/);
  assert.ok(js.includes('prefers-reduced-motion: reduce'));
});
