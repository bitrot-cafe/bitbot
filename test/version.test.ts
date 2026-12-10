import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkApiVersion, checkFluxerRange, validFluxerRange } from '../src/version.js';

test('compatible: same major, plugin minor not newer than the bot', () => {
  assert.deepEqual(checkApiVersion('1.0', '1.0'), { status: 'ok' });
  assert.deepEqual(checkApiVersion('1.0', '1.3'), { status: 'ok' });
  assert.deepEqual(checkApiVersion('1.3', '1.3'), { status: 'ok' });
});

test('incompatible: needs a newer minor, or a different major', () => {
  for (const [need, have] of [
    ['1.4', '1.3'],
    ['2.0', '1.9'],
    ['1.0', '2.0'],
    ['0.9', '1.0'],
  ] as const) {
    const r = checkApiVersion(need, have);
    assert.equal(r.status, 'incompatible', `${need} on ${have}`);
    assert.match((r as { reason: string }).reason, new RegExp(`needs bot API ${need.replace('.', '\\.')}`));
  }
});

test('missing or malformed: refused', () => {
  const missing = checkApiVersion(undefined);
  assert.equal(missing.status, 'incompatible');
  assert.match((missing as { reason: string }).reason, /doesn't declare the bot API version/);
  for (const bad of ['1', '1.0.0', '^1.0', 'one', '']) {
    const r = checkApiVersion(bad, '1.0');
    assert.equal(r.status, 'incompatible', bad);
    assert.match((r as { reason: string }).reason, /doesn't declare a valid bot API version/, bad);
  }
});

test("API_VERSION is the bot version's major.minor", async () => {
  const { readFile } = await import('node:fs/promises');
  const { API_VERSION } = await import('../src/version.js');
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(API_VERSION, version.split('.').slice(0, 2).join('.'));
  assert.match(API_VERSION, /^\d+\.\d+$/);
});

test('fluxer.js range: a semver range, matched against the installed version', () => {
  const ok = (range: string, installed: string) => checkFluxerRange(range, installed).status === 'ok';
  assert.ok(ok('3', '3.5.0'));
  assert.ok(!ok('3', '4.0.1'));
  assert.ok(ok('3 || 4', '4.0.1'));
  assert.ok(ok('>=3.4 <5', '3.5.0'));
  assert.ok(!ok('>=3.4 <5', '3.3.0'));
  // A pre-release of fluxer.js is in range (or every plugin would be refused on one).
  assert.ok(ok('4', '4.0.0-beta.2'));
  // The refusal names both: what the plugin declared, and what the bot has.
  const r = checkFluxerRange('3', '4.0.1');
  assert.equal(r.status, 'incompatible');
  assert.equal((r as { reason: string }).reason, 'built for fluxer.js `3`, this bot has fluxer.js 4.0.1');
});

test('fluxer.js range: required, and must be a valid range', () => {
  const missing = checkFluxerRange(undefined, '3.5.0');
  assert.equal(missing.status, 'incompatible');
  assert.match((missing as { reason: string }).reason, /doesn't declare the fluxer\.js versions/);
  for (const bad of ['three', '>>3', '3 ||| 4']) {
    const r = checkFluxerRange(bad, '3.5.0');
    assert.equal(r.status, 'incompatible', bad);
    assert.match((r as { reason: string }).reason, /doesn't declare a valid fluxer\.js version range/, bad);
  }
});

test("fluxer.js range: refused when the bot can't read its own fluxer.js version", () => {
  for (const installed of ['', 'unknown', '3']) {
    const r = checkFluxerRange('3', installed);
    assert.equal(r.status, 'incompatible', installed);
    assert.match((r as { reason: string }).reason, /couldn't read its own fluxer\.js version/, installed);
  }
});

test('fluxer.js range: long ranges, backticks and line breaks are refused', () => {
  for (const bad of [`3 || ${'3.0.0 || '.repeat(10)}3`, '3`', '3\n|| 4', '3\u2028']) {
    assert.ok(!validFluxerRange(bad), JSON.stringify(bad));
  }
  assert.ok(validFluxerRange('>=3.4 <5'));
});

test("the bot's own fluxer.js version is a valid semver version", async () => {
  const { valid } = await import('semver');
  const { build } = await import('../src/build.js');
  assert.notEqual(valid(build.fluxer), null, build.fluxer);
});

test("the bot's version is always a semver version (a release's, or package.json's plus the commit)", async () => {
  const { valid } = await import('semver');
  const { build, packageVersion } = await import('../src/build.js');
  assert.notEqual(valid(build.version), null, build.version);
  assert.ok(build.version.startsWith(packageVersion), build.version);
});
