import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPhasmoVote,createPhasmoVoteBridge,normalizePhasmoChatMessage,voteIdentityKey} from '../phasmo-vote-multichat.mjs';

const words=['Spirit','Jinn','Phantom'];
const msg=(overrides={})=>({platform:'tiktok',userId:'user-1',name:'Viewer',text:'Creo que es Jinn',avatar:'https://cdn.example/avatar.jpg',messageId:'m-1',...overrides});

test('un voto por plataforma + ID de usuario; la misma persona en otra plataforma es otra identidad',()=>{
 const votes=new Map();
 assert.equal(applyPhasmoVote(votes,words,'activo',msg()).changed,true);
 assert.equal(applyPhasmoVote(votes,words,'activo',msg({platform:'twitch',messageId:'m-2'})).changed,true);
 assert.equal(votes.size,2);
 assert.ok(votes.has('tiktok:user-1'));
 assert.ok(votes.has('twitch:user-1'));
 assert.equal(applyPhasmoVote(votes,words,'activo',msg({text:'Spirit',messageId:'m-3'})).changed,true);
 assert.equal(votes.size,2);
 assert.equal(votes.get('tiktok:user-1').palabra,'Spirit');
});

test('el mismo usuario puede cambiar su voto y sigue contando como un voto',()=>{
 const votes=new Map();
 assert.equal(applyPhasmoVote(votes,words,'activo',msg()).word,'Jinn');
 const result=applyPhasmoVote(votes,words,'activo',msg({text:'Ahora voto Spirit',messageId:'m-2'}));
 assert.equal(result.changed,true);
 assert.equal(votes.size,1);
 assert.equal(votes.get('tiktok:user-1').palabra,'Spirit');
});

test('una votación pausada no acepta votos',()=>{
 const votes=new Map();
 const result=applyPhasmoVote(votes,words,'final',msg());
 assert.equal(result.changed,false);
 assert.equal(result.reason,'paused');
 assert.equal(votes.size,0);
});

test('mensajes duplicados se descartan por plataforma + ID de mensaje',()=>{
 const bridge=createPhasmoVoteBridge();
 assert.ok(bridge.push(msg()));
 assert.equal(bridge.push(msg()),null);
 assert.ok(bridge.push(msg({platform:'twitch'})));
 assert.equal(bridge.read(0).messages.length,2);
});

test('normaliza plataforma, identidad, texto y foto; requiere ID de usuario',()=>{
 const normalized=normalizePhasmoChatMessage(msg());
 assert.equal(normalized.platform,'tiktok');
 assert.equal(normalized.userId,'user-1');
 assert.equal(normalized.name,'Viewer');
 assert.equal(normalized.text,'Creo que es Jinn');
 assert.equal(normalized.avatar,'https://cdn.example/avatar.jpg');
 assert.equal(normalizePhasmoChatMessage(msg({userId:''})),null);
 assert.equal(voteIdentityKey(normalized),'tiktok:user-1');
});

test('acepta los cuatro identificadores de plataforma y conserva foto opcional',()=>{
 for(const platform of ['tiktok','twitch','kick','youtube']){
  const normalized=normalizePhasmoChatMessage(msg({platform,messageId:platform+'-1'}));
  assert.equal(normalized.platform,platform);
  assert.equal(normalized.userId,'user-1');
  assert.equal(normalized.avatar,'https://cdn.example/avatar.jpg');
 }
 assert.equal(normalizePhasmoChatMessage(msg({avatar:'',messageId:'no-photo'})).avatar,'');
});
