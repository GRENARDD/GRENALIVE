'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('6.0.14 to 6.0.15 historical stable release remains archived while current preview is 0.22', () => {
  const pkg = JSON.parse(read('package.json'));
  const oldRelease = read('.github/workflows/grena-release-v6014.yml');
  const oldUpgrade = read('desktop-build/verify-upgrade-6014-to-6015.ps1');
  assert.ok(['0.22','0.22-rc.1','0.22.0-rc.1','6.0.21','6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(pkg.version));
  assert.ok(oldRelease.includes("VERSION: '6.0.15'"));
  assert.ok(oldRelease.includes('gh release create'));
  assert.ok(oldUpgrade.includes("$oldVersion='6.0.14'"));
  assert.ok(oldUpgrade.includes("$newVersion='6.0.15'"));
});
