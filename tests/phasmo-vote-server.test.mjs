import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startPhasmoVoteServer} from '../phasmo-vote-server.mjs';

test('Phasmophobia vote server preserves the source HTML and state contract',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'grena-phasmo-'));
 try {
  const html='<!doctype html><title>source-preserved</title>';
  await writeFile(join(dir,'votacion-chat.html'),html);
  const app=await startPhasmoVoteServer({root:dir,basePort:0});
  try {
   const page=await fetch(app.panelUrl);
   assert.equal(page.status,200);
   assert.equal(await page.text(),html);
   assert.equal(page.headers.get('content-type'),'text/html; charset=utf-8');

   const initial=await fetch(app.baseUrl+'/estado');
   assert.equal(await initial.text(),'null');

   const payload={palabras:['Espíritu','Demonio'],estado:'activo',votos:[['viewer1',{nombre:'Viewer1',palabra:'Espíritu'}]]};
   const posted=await fetch(app.baseUrl+'/estado',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
   assert.equal(posted.status,200);
   assert.deepEqual(await (await fetch(app.baseUrl+'/estado')).json(),payload);

   const obs=await fetch(app.obsUrl);
   assert.equal(await obs.text(),html);
   assert.equal((await fetch(app.baseUrl+'/avatar?u=usuario-con-guion')).status,404);
  } finally { await app.close(); }
 } finally { await rm(dir,{recursive:true,force:true}); }
});
