// GREÑA Desktop regression tests: OBS token, alerts, Studio, Cam Room and TikTok.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ROOT=path.resolve(__dirname,'..');
const get=file=>fs.readFileSync(path.join(ROOT,file),'utf8');
const server=get('server.mjs');
const chat=get('chat-server.mjs');
const overlay=get('multichat-overlay.html');
const widgets=get('widgets.html');
const alertHub=get('alerts.html');
const alertOverlay=get('afterglow-overlay.html');
const picker=get('assets/alerts-theme-picker.js');
const control=get('control-center.js');
const cam=get('cam-room.js');

test('OBS local permite lectura de multichat con token privado y SIN cookie GREÑA',()=>{
  const i=server.indexOf('function obsAuthorized(req){'),j=server.indexOf('\nfunction assignObsCookie',i);
  assert.ok(i>=0&&j>i,'No se encontró la función real obsAuthorized');
  const code=server.slice(i,j);
  assert.doesNotMatch(code,/!CLOUD_MODE/,'OBS local no debe desactivar la autorización por token.');
  const ctx=vm.createContext({
    activeUserId:'profile1',obsToken:'TEST_PRIVATE_TOKEN_1234567890',URL,
    safeTokenEqual:(a,b)=>a===b,parseCookies:()=>({})
  });
  vm.runInContext(code,ctx);
  assert.equal(ctx.obsAuthorized({url:'/chat/multichat-overlay.html?obs=TEST_PRIVATE_TOKEN_1234567890'}),true);
  assert.equal(ctx.obsAuthorized({url:'/chat/multichat-overlay.html?obs=wrong'}),false);
  assert.equal(ctx.obsAuthorized({url:'/chat/multichat-overlay.html'}),false);
  assert.match(server,/obsAuthorized\(req\)&&req\.method==='GET'&&\(chatOverlay\|\|chatApi\|\|chatAvatar\)/);
});
test('Multichat OBS propaga token a API, historial, avatar y WebSocket',()=>{
  assert.match(overlay,/const OBS_ACCESS=new URLSearchParams\(location\.search\)\.get\('obs'\)/);
  assert.match(overlay,/OBS_SUFFIX/);
  assert.match(overlay,/CHAT_WS=.*OBS_ACCESS/);
  assert.match(overlay,/multichat-settings\?ts=.*OBS_SUFFIX/);
  assert.match(overlay,/multichat-history\?limit=.*OBS_SUFFIX/);
  assert.match(overlay,/avatar\?url=.*OBS_SUFFIX/);
  assert.match(widgets,/getElementById\('chatPreview'\)\.src=chat/);
  assert.match(widgets,/chat=protect\('\/chat\/multichat-overlay\.html'\)/);
});
test('se seleccionan PixelCraft, Dominó, Ascensión, las ocho básicas y las dos premium, sin Original',()=>{
  const allowed=['minecraft','domino','ascension','grena_catalog','grena_fullscreen','celestial','sakura','comic','hologram','inferno','arcade','royal','void'];
  for(const name of allowed){
    assert.ok(alertHub.includes('data-grena-theme="'+name+'"'),'Falta tarjeta '+name);
  }
  assert.doesNotMatch(alertHub,/data-grena-theme="original"/,'Afterglow Original no debe estar visible');
  assert.match(alertHub,/Alertas básicas/);
  assert.match(picker,/if\(busy\)return;/);
  assert.doesNotMatch(picker,/busy\|\|next===theme/);
  assert.match(alertOverlay,/GrenaBasicAlerts\.render\(cfg\.theme/);
  assert.match(alertOverlay,/GrenaThemePacks\.play\('domino'/);
  assert.match(alertOverlay,/GrenaBasicAlerts\.play\(cfg\.theme/);
  const premiumScene=get('assets/grena-premium-catalog-obs.html');
  const fullScene=get('assets/grena-fullscreen-gift-obs.html');
  for(const scene of [premiumScene,fullScene]){
    assert.match(scene,/GRENA_OBS_ALERT/);
    assert.match(scene,/giftAnimatedImage/);
    assert.match(scene,/background:transparent!important/);
    assert.match(scene,/GrenaAlert/);
    for(const match of scene.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))if(match[1].trim())new vm.Script(match[1]);
  }
  assert.match(alertOverlay,/grena-premium-catalog-obs\.html/);
  assert.match(alertOverlay,/grena-fullscreen-gift-obs\.html/);
  assert.match(alertOverlay,/giftAnimatedImage:String\(a\.giftAnimatedImage/);
  assert.match(server,/grena_catalog/);
  assert.match(server,/grena_fullscreen/);
  assert.match(alertOverlay,/settingsSyncTimer=setInterval\(syncSettingsFromServer,5000\)/);
  assert.match(server,/\/api\/afterglow-settings.*\/api\/overlay-version/);
});
test('Afterglow Studio abre dentro de la ventana Electron, no mediante pestañas bloqueadas',()=>{
  assert.match(control,/studio:\{path:'\/afterglow-studio\.html\?embed=1'/);
  assert.match(alertHub,/grena-module-open',module:'studio'/);
  const links=alertHub.match(/href="\/afterglow-studio\.html"[^>]*>/g)||[];
  assert.equal(links.length,4);
  for(const link of links)assert.doesNotMatch(link,/target="_blank"/);
});
test('Cam Room verifica el gateway HTTPS y rechaza enlaces viejos o de otro servidor',async()=>{
  const start=server.indexOf('async function camProbeExternalGateway(');
  const end=server.indexOf('\nfunction camHostPayload(',start);
  assert.ok(start>0&&end>start);
  assert.match(server,/lastProbeOk:true,lastProbeAt:Date\.now\(\)/);
  assert.match(server,/await camProbeExternalGateway\(externalBase,3\)/);
  const source=server.slice(start,end);
  const env=vm.createContext({
    URL,AbortController,setTimeout,clearTimeout,
    camCleanBase:(value)=>String(value||'').replace(/\/+$/,''),
    camIsLocalBase:v=>['127.0.0.1','localhost'].includes(new URL(v).hostname),
    fetch:async()=>({ok:true,status:200,json:async()=>({ok:true,app:'GREÑA Cam Gateway'})})
  });
  vm.runInContext(source,env);
  assert.equal(await env.camProbeExternalGateway('https://valid.trycloudflare.com/',1),true);
  env.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true,app:'Servicio equivocado'})});
  await assert.rejects(env.camProbeExternalGateway('https://invalid.trycloudflare.com',1),/no responde desde internet/);
  await assert.rejects(env.camProbeExternalGateway('http://127.0.0.1:8790',1),/HTTPS externo/);
  assert.match(cam,/tunnelError/);
});
test('TikTok reconoce textos anidados y cuenta posibles descartes sin mostrar datos privados',()=>{
  // Cargar los auxiliares reales junto con el extractor: la implementación nueva
  // busca usuarios y texto recorriendo envoltorios del conector.
  const normalizedChat=chat.replace(/\\r\\n/g,'\\n');
  const start=normalizedChat.indexOf('function tiktokChatRecords(data){');
  const end=normalizedChat.indexOf('// OBTENER USUARIO TIKTOK DESDE URL',start);
  assert.ok(start>=0&&end>start,'Faltan los auxiliares de extracción de TikTok');
  const ctx=vm.createContext({
    firstString:(...xs)=>xs.find(x=>(typeof x==='string'&&x.trim())||typeof x==='number')??'',
    findUrl:()=>'',getTikTokFollowerStatus:()=>false,getTikTokSubscriberStatus:()=>false
  });
  vm.runInContext(normalizedChat.slice(start,end)+';this.extract=extractTikTokChat',ctx);
  const d=ctx.extract({data:{data:{msgId:'m-1',user:{uniqueId:'otro_usuario',nickname:'Persona'},comment:{text:'Mensaje con estructura nueva'}}}});
  assert.equal(d.user,'otro_usuario');
  assert.equal(d.text,'Mensaje con estructura nueva');
  assert.equal(d.messageId,'m-1');
  const nested=ctx.extract({payload:{data:{data:{content:{text:'Mensaje profundamente anidado'},user:{uniqueId:'viewer_2'}}}}});
  assert.equal(nested.user,'viewer_2');
  assert.equal(nested.text,'Mensaje profundamente anidado');
  const profileOnly=ctx.extract({data:{user:{nickname:'No debe leerse como comentario'}}});
  assert.equal(profileOnly.text,'');
  assert.match(chat,/const tiktokChatStats=\\{/);
  assert.match(chat,/tiktokChatStats\\.muted\\+\\+/);
  assert.match(chat,/tiktokChatStats\\.forwarded\\+\\+/);
  assert.match(chat,/comments:\\{\\.\\.\\.tiktokChatStats(?:,|\\})/);
  assert.doesNotMatch(chat,/'\\[TIKTOK CHAT\\]'\\s*,\\s*chat\\.user/);
});
