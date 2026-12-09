import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clip, code, fitMessage, oneLine, plain } from '../src/text.js';

test('code: one line, no backtick breaking out, cut to a length', () => {
  assert.equal(code('a`b'), '`aˋb`');
  assert.equal(code('fix\n✅ API 0.4\r\nmore'), '`fix ✅ API 0.4 more`');
  assert.equal(code('x'.repeat(300)).length, 202); // 200 + the two backticks
  assert.equal(code('abcdef', 4), '`abc…`');
});

test('clip and oneLine', () => {
  assert.equal(clip('short', 10), 'short');
  assert.equal(clip('longer text', 6), 'longe…');
  assert.equal(oneLine('a b\tc\u0000d'), 'a b c d');
  assert.equal(oneLine('emoji 👍🏽 and ünïcode stay'), 'emoji 👍🏽 and ünïcode stay');
});

test('fitMessage: the cuttable part is cut first, and marked; the kept part stays whole', () => {
  assert.equal(fitMessage('abc', 'def', 10), 'abcdef');
  const fitted = fitMessage('c'.repeat(100), '\nkeep me', 60);
  assert.ok(fitted.length <= 60);
  assert.ok(fitted.endsWith('…(cut to fit)\nkeep me'));
  assert.equal(fitMessage('c', 'k'.repeat(20), 10), `${'k'.repeat(9)}…`); // kept alone doesn't fit: cut too
});

test('fitMessage cuts at a line break (no code span left open); clip never splits an emoji', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `  • ${code(`fix ${i} ${'x'.repeat(60)}`)}`).join('\n');
  const kept = '\n\n**Dependencies:** `sharp@0.35.5`\nApply?';
  const out = fitMessage(lines, kept, 1900);
  assert.ok(out.length <= 1900 && out.endsWith(kept));
  const cut = out.slice(0, out.indexOf('\n…(cut to fit)'));
  assert.equal((cut.match(/`/g) ?? []).length % 2, 0, 'every code span in the cut part is closed');
  assert.equal(clip('ab😀cd', 3), 'ab…');
  assert.equal(clip('ab😀cd', 4), 'ab…'); // room for 3 units would split the emoji
  assert.equal(clip('ab😀cd', 5), 'ab😀…');
});

test('plain: one line, markdown escaped, so a description shows as written', () => {
  assert.equal(
    plain('**bold** [click](https://x) ||spoiler|| `c` _i_ ~s~'),
    '\\*\\*bold\\*\\* \\[click\\](https://x) \\|\\|spoiler\\|\\| \\`c\\` \\_i\\_ \\~s\\~',
  );
  assert.equal(plain('a\n✅ fake'), 'a ✅ fake');
  assert.equal(plain('x'.repeat(400)).length, 300);
});
