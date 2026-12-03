'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const root=join(__dirname,'..');
const read=path=>readFileSync(join(root,path),'utf8');

test('TOP EN VIVO exposes a private OBS browser-source URL and copies the authorized link',()=>{
 const widgets=read('widgets.html');
 assert.match(widgets,/id="topEnVivoUrl" readonly/);
 assert.match(widgets,/copyField\('topEnVivoUrl',this\)/);
 assert.match(widgets,/fetch\('\/api\/obs-token'/);
 assert.match(widgets,/topEnVivo=protect\('\/top-en-vivo\.html'\)/);
 assert.match(widgets,/topEnVivoUrl:topEnVivo/);
 assert.match(widgets,/topPreviewUrl\.searchParams\.set\('preview','1'\)/);
 assert.match(widgets,/document\.getElementById\('topEnVivoPreview'\)\.src=topPreviewUrl\.toString\(\)/);
 assert.match(widgets,/if\(!obsLinksReady\).*Tu enlace OBS privado todavía no está listo/s);
});

test('TOP EN VIVO private OBS token authorizes GET/POST and persists profile settings',()=>{
 const server=read('server.mjs');
 assert.match(server,/function obsAuthorized\(req\)[\s\S]{0,500}safeTokenEqual\(supplied\|\|parseCookies\(req\)\.grena_obs,obsToken\)/);
 assert.match(server,/pathname===\x27\/api\/obs-token\x27&&req\.method===\x27GET\'[\s\S]{0,250}sessionUser\(req\)[\s\S]{0,250}token:obsToken/);
 assert.match(server,/pathname===\x27\/api\/top-en-vivo\x27&&req\.method===\x27GET\'[\s\S]{0,500}obsAuthorized\(req\)[\s\S]{0,500}settings:autoPrefs\.topEnVivo/);
 assert.match(server,/pathname===\x27\/api\/top-en-vivo\x27&&req\.method===\x27POST\'[\s\S]{0,700}obsAuthorized\(req\)[\s\S]{0,700}await persistAutoPrefs\(\)/);
});

test('TOP EN VIVO overlay reads and refreshes shared server state for OBS',()=>{
 const overlay=read('top-en-vivo.html');
 assert.ok(overlay.includes('fetch("/api/top-en-vivo"'));
 assert.ok(overlay.includes('async function loadSharedState()'));
 assert.ok(overlay.includes('async function refreshSharedState()'));
 assert.ok(overlay.includes('setInterval(()=>{render();refreshSharedState()},1000)'));
});
