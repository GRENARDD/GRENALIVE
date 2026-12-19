'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const root=join(__dirname,'..');
const read=p=>readFileSync(join(root,p),'utf8');

test('GREÑA Live 0.22 stable release uses ordered 6.0.22 SemVer and guarded Windows publication',()=>{
 const pkg=JSON.parse(read('package.json'));
 const lock=JSON.parse(read('package-lock.json'));
 const build=read('.github/workflows/grena-desktop-from-kit.yml');
 const release=read('.github/workflows/grena-release-v6022.yml');
 const upgrade=read('desktop-build/verify-upgrade-6020-to-6022.ps1');
 assert.ok(['6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(pkg.version));
 assert.ok(['6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(lock.version));
 assert.ok(['6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(lock.packages[''].version));
 assert.ok(build.includes('6.0.22-rc.1'));
 assert.ok(build.includes('Verify official GREÑA Live 6.0.22 version on main'));
 assert.ok(build.includes('GRENA-LIVE-Installer-Windows-v6.0.22'));
 assert.ok(build.includes('verify-upgrade-6020-to-6022.ps1'));
 assert.ok(release.includes("VERSION: '6.0.22'"));
 assert.ok(release.includes('gh release create'));
 assert.ok(release.includes('GRENA-LIVE-Installer-Windows-v6.0.22'));
 assert.ok(release.includes('latest.yml'));
 assert.ok(upgrade.includes("$oldVersion='6.0.20'"));
 assert.ok(upgrade.includes("$newVersion='6.0.22'"));
 assert.ok(upgrade.includes('6.0.20 -> 6.0.22'));
});
