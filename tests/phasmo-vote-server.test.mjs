import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startPhasmoVoteServer} from '../phasmo-vote-server.mjs';

const ROOT=join(dirname(fileURLToPath(import.meta.url)),'..');

test('Phasmophobia vote server serves the original page and keeps the state contract',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'grena-phasmo-'));
 const html='<!doctype html><title>source-preserved</title>';
 await writeFile(join(dir,'votacion-chat.html'),html);
 await writeFile(join(dir,'phasmo-vote-multichat.mjs'),await readFile(join(ROOT,'phasmo-vote-multichat.mjs')));
 let app;
 try {
  app=await startPhasmoVoteServer({root:dir,basePort:0});
  const page=await fetch(app.panelUrl);
  assert.equal(page.status,200);
  assert.equal(await page.text(),html);
  assert.equal(page.headers.get('content-type'),'text/html; charset=utf-8');
  const logic=await fetch(app.baseUrl+'/phasmo-vote-multichat.mjs');
  assert.equal(logic.status,200);
  assert.match(logic.headers.get('content-type'),/javascript/);
  assert.match(await logic.text(),/applyPhasmoVote/);
  assert.equal(await (await fetch(app.baseUrl+'/estado')).text(),'null');
  const message={platform:'tiktok',userId:'viewer-1',nickname:'Viewer',text:'Jinn',avatar:'https://cdn.example/avatar.jpg',messageId:'tiktok-msg-1'};
  assert.ok(app.pushChatMessage(message));
  assert.equal(app.pushChatMessage(message),null);
  const batch=await (await fetch(app.baseUrl+'/mensajes?after=0')).json();
  assert.equal(batch.messages.length,1);
  assert.equal(batch.messages[0].platform,'tiktok');
  assert.equal(batch.messages[0].userId,'viewer-1');
  assert.equal(batch.messages[0].name,'Viewer');
  assert.equal(batch.messages[0].text,'Jinn');
  assert.equal(batch.messages[0].avatar,'https://cdn.example/avatar.jpg');

  const payload={palabras:['Espíritu','Demonio'],estado:'activo',votos:[['viewer1',{nombre:'Viewer1',palabra:'Espíritu'}]]};
  const posted=await fetch(app.baseUrl+'/estado',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  assert.equal(posted.status,200);
  assert.deepEqual(await (await fetch(app.baseUrl+'/estado')).json(),payload);
  assert.equal(await (await fetch(app.obsUrl)).text(),html);

  const invalid=await fetch(app.baseUrl+'/avatar?u=usuario-con-guion');
  assert.equal(invalid.status,404);
  const badState=await fetch(app.baseUrl+'/estado',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({palabras:[],estado:'pausado',votos:[]})});
  assert.equal(badState.status,400);
  assert.deepEqual(await (await fetch(app.baseUrl+'/estado')).json(),payload);
 } finally { if(app) await app.close(); await rm(dir,{recursive:true,force:true}); }
});

test('Phasmophobia vote server moves to the next loopback port when 8765 is occupied',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'grena-phasmo-port-'));
 await writeFile(join(dir,'votacion-chat.html'),'<!doctype html>');
 await writeFile(join(dir,'phasmo-vote-multichat.mjs'),await readFile(join(ROOT,'phasmo-vote-multichat.mjs')));
 const blocker=net.createServer();
 await new Promise((resolve,reject)=>{blocker.once('error',reject);blocker.listen(0,'127.0.0.1',resolve)});
 const occupied=blocker.address().port;
 let app;
 try {
  app=await startPhasmoVoteServer({root:dir,basePort:occupied});
  assert.ok(app.port>occupied);
  assert.equal(new URL(app.obsUrl).hostname,'127.0.0.1');
  assert.equal(new URL(app.obsUrl).port,String(app.port));
 } finally {
  if(app) await app.close();
  await new Promise(resolve=>blocker.close(resolve));
  await rm(dir,{recursive:true,force:true});
 }
});

test('GREÑA keeps the Phasmophobia panel iframe alive inside the Games page',async()=>{
 const index=await (await import('node:fs/promises')).readFile(join(ROOT,'index.html'),'utf8');
 const server=await (await import('node:fs/promises')).readFile(join(ROOT,'server.mjs'),'utf8');
 assert.ok(index.includes('id="phasmoVotePanel"'));
 assert.ok(index.includes('frame.dataset.loaded!=="1"'));
 assert.ok(index.includes('/api/phasmo-vote/status'));
 assert.ok(server.includes('startPhasmoVoteServer'));
 assert.ok(server.includes('phasmoVoteServer?.close()'));
});
