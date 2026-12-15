import http from 'node:http';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, copyFile, unlink, access, rename, chmod, appendFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { randomBytes, randomInt, createHash, createVerify, scryptSync, scrypt, timingSafeEqual } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import { TikTokLiveConnection, WebcastEvent, RoomIdRouteConfig, IsLiveRouteConfig } from 'tiktok-live-connector';
import { chromium } from 'playwright-core';
import { createKickViewerStabilizer } from './kick-viewer-stabilizer.mjs';
import {createSharedDynamics} from './dynamics/shared-rooms.mjs';
import {MINECRAFT_QUESTIONS} from './dynamics/questions.mjs';
import {makeBedrockClientBridge} from './dynamics/bedrock-websocket.mjs';

import { normalizeCustomRules, normalizeCustomRule, findCustomRule } from './custom-alerts.mjs';
import { makeLicensing } from './grena-licensing.mjs';
import { oauthCallbackBelongsToProfile } from './oauth-callback-ownership.mjs';
import ownerFishVault from './fish-owner-vault.cjs';
import { loadSpanishWordEngine } from './contexto-spanish-engine.mjs';
import { startPhasmoVoteServer } from './phasmo-vote-server.mjs';
const {readOwnerFishKeys,storeOwnerFishKey}=ownerFishVault;

// GREÑA 3.1.7: evita los fallbacks premium de EulerStream para resolver Room ID / estado LIVE.
// La conexión de lectura usa primero las rutas públicas/directas de TikTok.
RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
IsLiveRouteConfig.skipFetchRoomIdFromEulerRoute = true;

const CLOUD_MODE=process.env.GRENA_CLOUD==='1';
const MOBILE_LAN_ENABLED=!CLOUD_MODE&&process.env.GRENA_MOBILE_LAN==='1';
let mobileLanActive=MOBILE_LAN_ENABLED,mobileGateway=null;
const LAN_IPV4=[...Object.values(networkInterfaces()).flat()].filter(x=>x&&x.family==='IPv4'&&!x.internal).map(x=>x.address);
const MOBILE_HOSTS=new Set(LAN_IPV4.flatMap(ip=>[ip+':'+Number(process.env.PORT||8787),ip+':'+(Number(process.env.PORT||8787)+2)]));
const MOBILE_ORIGINS=new Set(LAN_IPV4.flatMap(ip=>['http://'+ip+':'+Number(process.env.PORT||8787),'http://'+ip+':'+(Number(process.env.PORT||8787)+2)]));

const HOST=process.env.HOST||(CLOUD_MODE||MOBILE_LAN_ENABLED?'0.0.0.0':'127.0.0.1'), PORT=Number(process.env.PORT||8787), APP_ROOT=dirname(fileURLToPath(import.meta.url)), ROOT=APP_ROOT;
let phasmoVoteServer=null;
if(!CLOUD_MODE)try{phasmoVoteServer=await startPhasmoVoteServer({root:APP_ROOT});}catch(e){console.warn('[Phasmophobia Votación] No se pudo iniciar:',e?.message||e)}
const PUBLIC_URL=String(process.env.GRENA_PUBLIC_URL||(process.env.RAILWAY_PUBLIC_DOMAIN?`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`:'')).trim().replace(/\/$/,'');
const BASE=PUBLIC_URL||`http://${HOST}:${PORT}`;
// Stable across Railway containers of the same release; used only to refresh OBS browser pages.
const OVERLAY_BUILD_ID=String(process.env.RAILWAY_GIT_COMMIT_SHA||process.env.RAILWAY_DEPLOYMENT_ID||process.env.GRENA_RELEASE_VERSION||`local-${Date.now()}`).slice(0,96);

// ===== GREÑA FIX5: robustez y endurecimiento =====
// El proceso no debe morir por una petición/errores sueltos en pleno LIVE. El launcher captura stdout/stderr
// y además persistimos una copia de fallos de proceso dentro de la carpeta de datos cuando ya está disponible.
let PROCESS_ERROR_LOG='';
function logProcessFault(kind,e){
  const line=`[${new Date().toISOString()}] ${kind}: ${e?.stack||e?.message||String(e)}\n`;
  console.error(line.trim());
  if(PROCESS_ERROR_LOG)appendFile(PROCESS_ERROR_LOG,line,'utf8').catch(()=>{});
}
process.on('unhandledRejection',e=>logProcessFault('unhandledRejection',e));
process.on('uncaughtException',e=>logProcessFault('uncaughtException',e));
// Token aleatorio por arranque para el puente server<->chat. Lo genera el launcher; si se arranca
// server.mjs directamente se crea aquí y se hereda al proceso de chat que lanza server.mjs.
const BRIDGE_TOKEN=process.env.GRENA_BRIDGE_TOKEN||(process.env.GRENA_BRIDGE_TOKEN=randomBytes(24).toString('hex'));
const MAX_BODY_BYTES=1024*1024, MAX_AI_BODY_BYTES=9*1024*1024;
function bodyLimitFor(req){try{return ['/api/ai-alert','/api/custom-alerts/media'].includes(new URL(String(req.url||'/'),'http://127.0.0.1').pathname)?MAX_AI_BODY_BYTES:MAX_BODY_BYTES}catch{return MAX_BODY_BYTES}}
function readBody(req,limit=bodyLimitFor(req)){
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0,over=false;
    req.on('data',c=>{if(over)return;const b=Buffer.isBuffer(c)?c:Buffer.from(c);size+=b.length;if(size>limit){over=true;chunks.length=0;return}chunks.push(b)});
    req.on('end',()=>{if(over){const e=new Error('El cuerpo de la petición es demasiado grande.');e.statusCode=413;reject(e)}else resolve(Buffer.concat(chunks).toString('utf8'))});
    req.on('error',reject);
    req.on('close',()=>{if(!req.complete)reject(new Error('Petición cancelada'))});
  });
}

const MAX_SOUNDBOARD_BYTES=15*1024*1024;
function readBuffer(req,limit=MAX_SOUNDBOARD_BYTES){
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0,over=false;
    req.on('data',c=>{
      if(over)return;
      const b=Buffer.isBuffer(c)?c:Buffer.from(c);
      size+=b.length;
      if(size>limit){over=true;chunks.length=0;return}
      chunks.push(b);
    });
    req.on('end',()=>{
      if(over){const e=new Error('El audio supera el máximo de 15 MB.');e.statusCode=413;reject(e)}
      else resolve(Buffer.concat(chunks));
    });
    req.on('error',reject);
    req.on('close',()=>{if(!req.complete)reject(new Error('Carga de audio cancelada'))});
  });
}
const LOCAL_ORIGINS=new Set([`http://127.0.0.1:${PORT}`,`http://localhost:${PORT}`,'http://127.0.0.1:8788','http://localhost:8788']);
if(PUBLIC_URL)LOCAL_ORIGINS.add(PUBLIC_URL);
function requestHost(req){return String(req?.headers?.['x-forwarded-host']||req?.headers?.host||'').split(',')[0].trim().toLowerCase()}
function sameOriginRequest(req,origin){if(!origin)return true;try{return new URL(String(origin)).host.toLowerCase()===requestHost(req)}catch{return false}}
function localOriginOk(origin,req){return CLOUD_MODE?sameOriginRequest(req,origin):(!origin||LOCAL_ORIGINS.has(origin)||(mobileLanActive&&MOBILE_ORIGINS.has(origin)))}
const STATIC_EXT=new Set(['.html','.css','.js','.png','.jpg','.jpeg','.webp','.gif','.svg','.ico','.mp3','.wav','.ogg','.woff','.woff2','.ttf','.webmanifest']);
// Lista blanca: solo archivos de la raíz con extensión web, o cualquier cosa dentro de /assets.
function resolveStaticFile(pathname){
  let rel;try{rel=pathname==='/'?'index.html':decodeURIComponent(pathname.slice(1))}catch{return null}
  if(!rel||rel.includes('\0')||rel.includes('\\'))return null;
  const parts=rel.split('/');
  if(parts.some(p=>!p||p==='.'||p==='..'||p.startsWith('.')))return null;
  if(parts.length>1&&parts[0].toLowerCase()!=='assets')return null;
  if(!STATIC_EXT.has(extname(rel).toLowerCase()))return null;
  return rel;
}
function safeReqPath(u){return typeof u==='string'&&/^\/(?![\/\\])/.test(u)}
const OAUTH_BASE=PUBLIC_URL||`http://localhost:${PORT}`;
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.mp3':'audio/mpeg','.wav':'audio/wav','.ogg':'audio/ogg'};

// El servidor principal también levanta GREÑA Chat (8788). Así el multichat funciona
// incluso si el usuario ejecuta `node server.mjs` directamente en lugar de `npm start`.
let chatChild=null,chatEnsureTimer=null;
async function chatHealthy(){
  const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),900);
  try{const r=await fetch('http://127.0.0.1:8788/health',{cache:'no-store',signal:ac.signal});return r.ok}catch{return false}finally{clearTimeout(timer)}
}
async function ensureChatServer(){
  if(await chatHealthy())return true;
  if(chatChild && chatChild.exitCode===null)return false;
  try{
    chatChild=spawn(process.execPath,[join(APP_ROOT,'chat-server.mjs')],{cwd:APP_ROOT,windowsHide:true,stdio:CLOUD_MODE?['ignore','inherit','inherit']:'ignore',env:process.env});
    chatChild.once('exit',()=>{chatChild=null});
  }catch{chatChild=null}
  return false;
}
// Cuando GREÑA se abre con launcher.mjs, el launcher administra 8788 como servicio
// independiente. Si el usuario ejecuta `node server.mjs` manualmente, mantenemos
// el arranque de respaldo para que el chat también se levante.
const chatManagedByLauncher=process.env.GRENA_CHAT_MANAGED_BY_LAUNCHER==='1';
if(!chatManagedByLauncher){
  await ensureChatServer();
  chatEnsureTimer=setInterval(()=>ensureChatServer().catch(()=>{}),3000);
}
let phasmoChatSocket=null,phasmoChatRetryTimer=null,phasmoChatStopped=false;
function connectPhasmoMultichat(){
  if(CLOUD_MODE||!phasmoVoteServer||phasmoChatStopped||phasmoChatSocket&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(phasmoChatSocket.readyState))return;
  const socket=new WebSocket('ws://127.0.0.1:8788/ws',{headers:{Origin:`http://127.0.0.1:${PORT}`,Host:'127.0.0.1:8788','x-grena-internal':BRIDGE_TOKEN}});
  phasmoChatSocket=socket;
  socket.on('open',()=>console.log('[Phasmophobia Votación] Multichat GREÑA conectado.'));
  socket.on('message',raw=>{
    let event;try{event=JSON.parse(String(raw))}catch{return}
    if(event?.type!=='chat')return;
    const accepted=phasmoVoteServer?.pushChatMessage?.(event);
    if(accepted)console.log('[Phasmophobia Votación] Mensaje recibido desde multichat:',String(event.platform||'').toLowerCase());
  });
  const retry=()=>{if(phasmoChatSocket===socket)phasmoChatSocket=null;if(!phasmoChatStopped&&!phasmoChatRetryTimer){phasmoChatRetryTimer=setTimeout(()=>{phasmoChatRetryTimer=null;connectPhasmoMultichat()},2500);phasmoChatRetryTimer.unref?.()}};
  socket.on('close',retry);socket.on('error',retry);
}
connectPhasmoMultichat();
function stopOwnedChat(){phasmoChatStopped=true;if(phasmoChatRetryTimer)clearTimeout(phasmoChatRetryTimer);try{phasmoChatSocket?.close()}catch{};if(chatEnsureTimer)clearInterval(chatEnsureTimer);try{chatChild?.kill()}catch{};try{phasmoVoteServer?.close()}catch{}}
function stopCamTunnelProcess(){try{camTunnelProcess?.kill()}catch{}}
// No anulamos la terminación normal del proceso: limpiamos hijos y dejamos terminar Node.
process.once('SIGINT',()=>{stopOwnedChat();stopCamTunnelProcess();process.exit(0)});
process.once('SIGTERM',()=>{stopOwnedChat();stopCamTunnelProcess();process.exit(0)});
process.once('exit',()=>{stopOwnedChat();stopCamTunnelProcess()});
// ===== Ciclo de vida de la ventana portable =====
// Solo se arma después de que la página principal/login envía su primer heartbeat.
// Una navegación interna cancela el cierre; cerrar la X deja expirar el aviso y apaga GREÑA.
let appWindowSeen=false,appWindowReadyNotified=false,appWindowLastHeartbeat=0,appWindowCloseTimer=null;
function notifyLauncher(type,extra={}){
  try{if(typeof process.send==='function'&&process.connected){process.send({type,...extra});return true}}catch{}
  return false;
}
function appWindowHeartbeat(){
  appWindowSeen=true;appWindowLastHeartbeat=Date.now();
  // Un heartbeat nuevo significa que la ventana sigue viva. Esto también cubre
  // navegación interna, reanudación tras suspensión de Windows y pausas temporales
  // del renderer por carga alta/TTS/WebRTC.
  if(appWindowCloseTimer){clearTimeout(appWindowCloseTimer);appWindowCloseTimer=null}
  if(!appWindowReadyNotified){appWindowReadyNotified=true;notifyLauncher('grena-app-window-ready')}
}
function requestFullShutdown(reason='ventana-cerrada'){
  console.log(`[GREÑA ciclo-vida] cierre solicitado: ${reason}`);
  if(notifyLauncher('grena-shutdown-request',{reason}))return;
  // Respaldo cuando server.mjs se ejecuta manualmente, sin launcher.
  stopOwnedChat();stopCamTunnelProcess();setTimeout(()=>process.exit(0),80);
}
function appWindowClosing(){
  // pagehide también puede ocurrir durante una navegación/reload. Damos margen
  // suficiente para que la página nueva vuelva a enviar heartbeat y cancele el cierre.
  if(appWindowCloseTimer)clearTimeout(appWindowCloseTimer);
  appWindowCloseTimer=setTimeout(()=>{
    appWindowCloseTimer=null;
    // Si hubo un heartbeat reciente, no era un cierre real de la app.
    if(appWindowLastHeartbeat && Date.now()-appWindowLastHeartbeat < 7000)return;
    requestFullShutdown('ventana-principal-cerrada');
  },10000);
}
// IMPORTANTE: no apagamos GREÑA solo porque falten heartbeats. Windows puede suspender
// el equipo, Edge puede congelar timers o una carga pesada puede pausar el renderer.
// Antes FIX7 interpretaba 12 s sin heartbeat como cierre y podía apagar la app sola.
// El cierre normal sigue cubierto por pagehide + appWindowClosing y por el botón Salir.

const status={tiktok:{connected:false,label:'No conectado'},twitch:{connected:false,label:'No conectado'},kick:{connected:false,label:'No conectado'},youtube:{connected:false,label:'No conectado'},starvios:{connected:false,label:'No conectado'}};
let tiktok=null,tiktokLoginContext=null,twitchWS=null,twitchCfg=null,twitchViewerTimer=null,twitchViewerRefreshing=false,twitchValidationTimer=null;
let counterTikTok=null,counterTikTokUser='',counterTikTokPollTimer=null,counterTikTokReconnectTimer=null,counterTikTokConnecting=false,counterTikTokPollBusy=false,counterTikTokLastSignalAt=0,counterTikTokPollFailures=0,tiktokBridgeDisconnectGraceTimer=null,counterTwitchLogin='',counterTwitchTimer=null,counterTwitchRefreshing=false;
const viewers={tiktok:0,twitch:0,kick:0,youtube:0,starvios:0};
let starviosLive={live:false,known:false,updatedAt:0};
const viewerMeta={youtube:{lastGood:0,lastGoodAt:0,source:'waiting',zeroHits:0},tiktok:{lastGood:0,lastGoodAt:0,source:'waiting',zeroHits:0,lastZeroAt:0,spikeValue:0,spikeHits:0,spikeAt:0,spikeSources:[]},twitch:{lastGood:0,lastGoodAt:0,source:'waiting',zeroHits:0},kick:{lastGood:0,lastGoodAt:0,source:'waiting',zeroHits:0,lastZeroAt:0},starvios:{lastGood:0,lastGoodAt:0,source:'waiting',zeroHits:0,available:false,live:null}};
const kickViewerStabilizer=createKickViewerStabilizer();
const viewerTest={enabled:false,tiktok:0,twitch:0,kick:0};
let viewerTestTimer=null;
const clients=new Set(), chatProxyClients=new Set(), oauthState=new Map(), twitchAvatarCache=new Map();
const camRooms=new Map(), camSocketMeta=new Map(), camRoomPeers=new Map(), camHostGraceTimers=new Map();
const TWITCH_SCOPES='moderator:read:followers channel:read:subscriptions bits:read moderator:manage:banned_users moderator:manage:chat_messages';
const KICK_SCOPES='user:read channel:read events:subscribe moderation:ban moderation:chat_message:manage kicks:read';
const twitchDeviceSessions=new Map();
// Datos persistentes fuera de la carpeta del programa. Así no se pierden al reemplazar/actualizar el ZIP.
// GREÑA LIVE 3.0: los datos del creador se separan por perfil. Las credenciales de la app
// (Client ID/Secret) siguen siendo globales y nunca tienen que escribirlas los usuarios finales.
const DATA_DIR=process.env.GRENA_DATA_DIR || join(process.env.APPDATA || join(homedir(),'AppData','Roaming'),'GREÑA LIVE PRO');
await mkdir(DATA_DIR,{recursive:true}).catch(()=>{});
const LOG_DIR=join(DATA_DIR,'logs');await mkdir(LOG_DIR,{recursive:true}).catch(()=>{});PROCESS_ERROR_LOG=join(LOG_DIR,'server-errors.log');
const PROFILES_DIR=join(DATA_DIR,'profiles');
const USERS_FILE=join(DATA_DIR,'grena-users.json');
const SESSIONS_FILE=join(DATA_DIR,'grena-sessions.json');
const ACTIVE_PROFILE_FILE=join(DATA_DIR,'active-profile.json');
const RECOVERY_FILE=join(DATA_DIR,'grena-recovery.json');
const CONFIG_FILE=join(DATA_DIR,'config.local.json');
const LEGACY_AUTH_FILE=join(DATA_DIR,'grena-auth.json');
const LEGACY_ALERTS_FILE=join(DATA_DIR,'grena-alert-designs.json');
const LEGACY_SOCIAL_FILE=join(DATA_DIR,'grena-social-gadget.json');
const LEGACY_AUTO_FILE=join(DATA_DIR,'grena-auto-connect.json');
await mkdir(PROFILES_DIR,{recursive:true}).catch(()=>{});
let ownerFishKeys=[];
try{ownerFishKeys=await readOwnerFishKeys(DATA_DIR)}catch{console.warn('[GREÑA Fish] No se pudo abrir la bóveda local protegida. Tu configuración sigue intacta.')}

async function safeWriteJson(file,data){
  const text=JSON.stringify(data,null,2);
  JSON.parse(text);
  await mkdir(dirname(file),{recursive:true}).catch(()=>{});
  const tmp=`${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp,text,'utf8');
  try{await copyFile(file,`${file}.bak`)}catch{}
  try{await copyFile(tmp,file)}finally{await unlink(tmp).catch(()=>{})}
}
async function readJsonWithLegacy(primary,legacy,fallback={}){
  try{return JSON.parse(await readFile(primary,'utf8'))}catch{}
  try{const data=JSON.parse(await readFile(legacy,'utf8'));await safeWriteJson(primary,data).catch(()=>{});return data}catch{}
  return fallback;
}
async function readJson(file,fallback={}){try{return JSON.parse(await readFile(file,'utf8'))}catch{return fallback}}

// ===== CATÁLOGO UNIVERSAL DE APOYOS / REGALOS =====
// TikTok: catálogo regional DO (metadatos + iconos estáticos) con caché local.
// Twitch: Cheermotes oficiales desde Helix cuando la cuenta está vinculada.
// Kick: niveles base + Gifts reales observados por el webhook kicks.gifted.
const GIFT_CATALOG_CACHE_FILE=join(DATA_DIR,'gift-catalog-cache.json');
const TIKTOK_GIFT_SOURCE_URL='https://beetgames.com/tiktok-gifts.json';
const TIKTOK_GIFT_IMAGE_BASE='https://beetgames.com';
const KICK_GIFT_ICON_BASE='/assets/kick-gifts';
const GIFT_CATALOG_REFRESH_MS=6*60*60*1000;
const TIKTOK_GIFT_ES={
 'rose':'Rosa','white rose':'Rosa blanca','finger heart':'Corazón con dedos','heart':'Corazón','heart me':'Corazón para mí','thumbs up':'Pulgar arriba','ice cream cone':'Cono de helado','cake slice':'Porción de pastel','birthday cake':'Pastel de cumpleaños','coffee':'Café','balloons':'Globos','chocolate':'Chocolate','friendship necklace':'Collar de amistad','perfume':'Perfume','doughnut':'Dona','cap':'Gorra','confetti':'Confeti','game controller':'Control de videojuego','hand hearts':'Corazones con las manos','sunglasses':'Gafas de sol','star goggles':'Gafas de estrella','music album':'Álbum de música','music bubbles':'Burbujas musicales','rose hand':'Mano con rosa','rose bear':'Oso de rosas','candy bouquet':'Ramo de dulces','boxing gloves':'Guantes de boxeo','butterfly for you':'Mariposa para ti','tiktok crown':'Corona de TikTok','live ranking crown':'Corona de clasificación LIVE','air dancer':'Bailarín inflable','night star':'Estrella nocturna','guitar':'Guitarra','panda climb':'Panda escalador','panda hug':'Abrazo de panda','fireworks':'Fuegos artificiales','firework':'Fuego artificial','money gun':'Pistola de dinero','galaxy':'Galaxia','lion':'León','tiktok universe':'Universo TikTok','paper crane':'Grulla de papel','little crown':'Corona pequeña','love glasses':'Gafas de amor','love painting':'Pintura de amor','marked with love':'Marcado con amor','mark of love':'Marca de amor','forever rosa':'Rosa para siempre','flower headband':'Diadema de flores','gold medal':'Medalla de oro','magic genie':'Genio mágico','tulip box':'Caja de tulipanes','cheer mic':'Micrófono de ánimo','dreamy strings':'Cuerdas de ensueño','forest elf':'Elfo del bosque','music mate':'Compañero musical','rock star':'Estrella de rock','united heart':'Corazón unido','super gg':'Súper GG','bravo!':'¡Bravo!','so cute':'Qué lindo','you\'re awesome':'Eres increíble','love you':'Te quiero','love you so much':'Te quiero mucho','congratulations':'Felicitaciones','maracas':'Maracas','glow stick':'Barra luminosa','team bracelet':'Pulsera de equipo','wave firework':'Fuego artificial de ola','cheer you up':'Animarte','super popular':'Súper popular','heart gaze':'Mirada de corazón','lucky pony':'Poni de la suerte','slow motion':'Cámara lenta','style me up':'Cámbiame el estilo','bubble gum':'Chicle','hat and mustache':'Sombrero y bigote','level-up sparks':'Chispas de nivel','greeting heart':'Corazón de saludo','balloon crown':'Corona de globos','big shout out':'Gran saludo','love call':'Llamada de amor','melody glasses':'Gafas musicales','play for you':'Tocar para ti','puppy kisses':'Besos de cachorro','spring bouquet':'Ramo de primavera','blossom fairy':'Hada de flores','confetti bear':'Oso de confeti'
};
function giftTextKey(v){return String(v||'').trim().toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g,' ')}
function tiktokGiftSpanishName(name){const raw=String(name||'').trim();return TIKTOK_GIFT_ES[giftTextKey(raw)]||raw}
function catalogPlatform(v){const p=String(v||'').toLowerCase();return p==='tiktok'?'TikTok':p==='twitch'?'Twitch':p==='kick'?'Kick':String(v||'')}
function catalogItemKey(x={}){const p=catalogPlatform(x.platform);const id=String(x.id||'').trim();if(id)return `${p}|id:${id}`;return `${p}|name:${giftTextKey(x.name||x.nameEs)}|${Number(x.amount||0)||0}|${String(x.unit||'')}`}
function normalizeCatalogItem(x={}){
 const platform=catalogPlatform(x.platform),name=String(x.name||x.nameEs||'Apoyo').trim(),nameEs=String(x.nameEs||(platform==='TikTok'?tiktokGiftSpanishName(name):name)).trim();
 return {platform,id:String(x.id||''),name,nameEs,category:String(x.category||'gift'),giftKind:String(x.giftKind||''),amount:Math.max(0,Number(x.amount||0)||0),unit:String(x.unit||''),image:String(x.image||''),animatedImage:String(x.animatedImage||''),source:String(x.source||'GREÑA'),region:String(x.region||''),observed:!!x.observed,updatedAt:Number(x.updatedAt||Date.now()),meta:x.meta&&typeof x.meta==='object'?x.meta:{}};
}
let giftCatalogCache=await readJson(GIFT_CATALOG_CACHE_FILE,{version:1,updatedAt:0,sources:{},items:[]});
if(!giftCatalogCache||typeof giftCatalogCache!=='object')giftCatalogCache={version:1,updatedAt:0,sources:{},items:[]};
if(!Array.isArray(giftCatalogCache.items))giftCatalogCache.items=[];
if(!giftCatalogCache.sources||typeof giftCatalogCache.sources!=='object')giftCatalogCache.sources={};
giftCatalogCache.items=giftCatalogCache.items.map(normalizeCatalogItem).filter(item=>item.platform!=='Starvios');
let giftCatalogSaveTimer=null;
function scheduleGiftCatalogSave(){if(giftCatalogSaveTimer)return;giftCatalogSaveTimer=setTimeout(async()=>{giftCatalogSaveTimer=null;giftCatalogCache.updatedAt=Date.now();await safeWriteJson(GIFT_CATALOG_CACHE_FILE,giftCatalogCache).catch(e=>console.warn('Catálogo regalos:',e?.message||e))},400)}
function upsertCatalogItem(raw,{preferName=false}={}){
 const item=normalizeCatalogItem(raw);
 if(item.platform==='Starvios')return null;let i=giftCatalogCache.items.findIndex(x=>catalogItemKey(x)===catalogItemKey(item));
 if(i<0&&preferName)i=giftCatalogCache.items.findIndex(x=>x.platform===item.platform&&giftTextKey(x.name)===giftTextKey(item.name));
 if(i<0){giftCatalogCache.items.push(item);scheduleGiftCatalogSave();return item}
 const old=giftCatalogCache.items[i];const merged=normalizeCatalogItem({...old,...item,name:old.name||item.name,nameEs:item.nameEs||old.nameEs,image:item.image||old.image,animatedImage:item.animatedImage||old.animatedImage,observed:old.observed||item.observed,meta:{...(old.meta||{}),...(item.meta||{})}});giftCatalogCache.items[i]=merged;scheduleGiftCatalogSave();return merged;
}
function ensureBuiltInGiftCatalog(){
 const now=Date.now();
 // Identidades ilustrativas de eventos. No equivalen a regalos comprables oficiales.

 // Catalog event categories supported by YouTube, not an inventory of all paid stickers.
 {
  for(const [id,name,unit] of [['superchat','Super Chat','USD'],['supersticker','Super Sticker','USD'],['membership','Nueva membresía','membership'],['membershipgift','Membresías regaladas','membership'],['membermilestone','Hito de membresía','membership'],['membershipreceived','Membresía recibida','membership']]){
   upsertCatalogItem({id:'youtube:'+id,platform:'YouTube',name,nameEs:name,amount:0,unit,giftKind:id,category:id,image:'/assets/youtube-events/'+id+'.svg',source:'YouTube event types',observed:false});
  }
 }

 if(!giftCatalogCache.items.some(x=>x.platform==='TikTok')){
  const fallback=[
   ['Cake Slice',1],['Club Cheers',1],['Congratulations',1],['Creeper',1],['Freestyle',1],['GG',1],['Glow Stick',1],['Go Popular',1],['Guardian Wings',1],['Heart',1],['Heart Me',1],['Ice Cream Cone',1],["It's corn",1],['Love you',1],['Love you so much',1],['Maracas',1],['Music Album',1],['Oldies',1],['Pop',1],['Rose',1],['So Cute',1],['Thumbs Up',1],['TikTok',1],['White Rose',1],['Wink Charm',1],['Wink wink',1],["You're awesome",1],['Team Bracelet',2],['Finger Heart',5],['Wave Firework',5],['Cheer You Up',9],['Club Power',9],['Super Popular',9],['Balloons',10],['Chocolate',10],['Friendship Necklace',10],['Furious Fire',10],['Heart Gaze',10],['Lucky Pony',10],['Rosa',10],['Bravo!',15],['Perfume',20],['Capybara',30],['Doughnut',30],['Bubble Gum',99],['Cap',99],['Hat and Mustache',99],['Little Crown',99],['Confetti',100],['Game Controller',100],['Hand Hearts',100],['Super GG',100],['Gold Medal',200],['Rose Bear',214],['Candy Bouquet',249],['Cheer Mic',249],['Star Goggles',249],['Boxing Gloves',299],['Butterfly for You',299],['LIVE Ranking Crown',299],['Music Mate',299],['Rock Star',299],['TikTok Crown',299],['United Heart',299],['Air Dancer',300],['Sunglasses',199],['Night Star',199]
  ];
  for(const [name,coins] of fallback){const slug=giftTextKey(name).replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'');upsertCatalogItem({platform:'TikTok',id:`fallback:${slug}`,name,nameEs:tiktokGiftSpanishName(name),category:'gift',giftKind:'tiktok-gift',amount:coins,unit:'coins',image:`${TIKTOK_GIFT_IMAGE_BASE}/images/gifts/${slug}.webp`,source:'GREÑA fallback',region:'DO',updatedAt:now})}
 }
 for(const amount of [1,10,50,100,500,1000,2000,5000,10000,50000])upsertCatalogItem({platform:'Kick',id:`kicks:${amount}`,name:`${amount.toLocaleString('en-US')} KICKs`,nameEs:`${amount.toLocaleString('es-DO')} KICKs`,category:'support',giftKind:'kicks',amount,unit:'KICKs',image:`${KICK_GIFT_ICON_BASE}/kicks-${amount}.svg`,source:'GREÑA · visual Kick',updatedAt:now});
 upsertCatalogItem({platform:'Kick',id:'subscription-gift',name:'Gifted subscription',nameEs:'Suscripción regalada',category:'subscription',giftKind:'subscription',amount:1,unit:'sub',image:`${KICK_GIFT_ICON_BASE}/subscription-gift.svg`,source:'GREÑA · visual Kick',updatedAt:now});
 for(const amount of [1,100,500,1000,5000,10000,100000])upsertCatalogItem({platform:'Twitch',id:`bits:${amount}`,name:`${amount.toLocaleString('en-US')} Bits`,nameEs:`${amount.toLocaleString('es-DO')} Bits`,category:'bits',giftKind:'bits',amount,unit:'bits',source:'Twitch',updatedAt:now});
 for(const tier of ['Tier 1','Tier 2','Tier 3'])upsertCatalogItem({platform:'Twitch',id:`sub:${tier.toLowerCase().replace(/\s+/g,'-')}`,name:`Gifted subscription · ${tier}`,nameEs:`Suscripción regalada · ${tier}`,category:'subscription',giftKind:'subscription',amount:1,unit:'sub',source:'Twitch',updatedAt:now});
}
ensureBuiltInGiftCatalog();
const AFTERGLOW_DEFAULTS={mascotCharacter:'zp',streamerNames:{tiktok:'',twitch:'',kick:'',starvios:'',youtube:''},theme:'minecraft',intensity:65,volume:54,soundEnabled:true,soundOnly:false,audioRoute:'both',sounds:{follow:true,gift:true,sub:true,raid:true,share:true,likes:true},audioFiles:{},eventLevels:{},eventIntensity:{},fontFamily:'Inter',textColor:'#ffffff',accentMode:'platform',accent:'#caff5f'};
function normalizeAfterglowSettings(input={}){
 const x=input&&typeof input==='object'&&!Array.isArray(input)?input:{};
 const number=(v,d)=>Number.isFinite(Number(v))?Math.max(0,Math.min(100,Number(v))):d;
 const color=(v,d)=>/^#[0-9a-f]{6}$/i.test(String(v||''))?String(v).toLowerCase():d;
 const sounds=Object.fromEntries(Object.keys(AFTERGLOW_DEFAULTS.sounds).map(k=>[k,x.sounds?.[k]!==false]));
 const audioFiles=Object.fromEntries(Object.keys(AFTERGLOW_DEFAULTS.sounds).map(k=>[k,/^\/api\/custom-alerts\/media\/[A-Za-z0-9_-]{10,80}\.(?:mp3|wav|ogg)$/.test(String(x.audioFiles?.[k]||''))?x.audioFiles[k]:'']));
 const eventLevels=Object.fromEntries(Object.keys(AFTERGLOW_DEFAULTS.sounds).map(k=>[k,number(x.eventLevels?.[k],54)]));
 const eventIntensity=Object.fromEntries(Object.keys(AFTERGLOW_DEFAULTS.sounds).map(k=>[k,number(x.eventIntensity?.[k],65)]));
 const fontFamily=['Inter','Segoe UI','Arial','Impact','Trebuchet MS'].includes(x.fontFamily)?x.fontFamily:'Inter';
 const streamerNames=Object.fromEntries(['tiktok','twitch','kick','youtube'].map(p=>[p,String(x.streamerNames?.[p]||'').trim().slice(0,64)]));
 return {streamerNames,theme:['minecraft','domino','ascension','grena_catalog','grena_fullscreen','grena_mascots','grena_grenito','celestial','sakura','comic','hologram','inferno','arcade','royal','void'].includes(x.theme)?x.theme:'minecraft',mascotCharacter:['zp','pg','bm','sk','dg'].includes(x.mascotCharacter)?x.mascotCharacter:'zp',intensity:number(x.intensity,65),volume:number(x.volume,54),soundEnabled:x.soundEnabled!==false,soundOnly:x.soundOnly===true,audioRoute:['both','vertical','horizontal','muted'].includes(x.audioRoute)?x.audioRoute:'both',sounds,audioFiles,eventLevels,eventIntensity,fontFamily,textColor:color(x.textColor,'#ffffff'),accentMode:x.accentMode==='custom'?'custom':'platform',accent:color(x.accent,'#caff5f')};
}
const socialDefaults={socialLayout:'classic',tiktokUser:'',instagramUser:'',twitchUser:'',kickUser:'',youtubeUser:'',starviosUser:'',enabledNetworks:['tiktok','instagram','twitch','kick','youtube'],fontFamily:'Segoe UI',fontSize:18,iconSize:22,textColor:'#ffffff',accent:'#22d3ee',panelOpacity:78,holdSeconds:4,transitionSeconds:0.65,style:'glass',uppercase:false,showAt:true,edge:'left',edgeOffset:0};
const autoDefaults={enabled:true,counterTikTok:'',counterTwitch:'',counterKick:'',counterTikTokEnabled:false,counterTwitchEnabled:false,counterKickEnabled:false,counterStyle:'classic',counterCardColor:'#18232c',counterEdge:'left',counterEdgeOffset:0,alertStyle:'classic'};
let usersStore=await readJson(USERS_FILE,{version:1,users:[]});
if(!Array.isArray(usersStore.users))usersStore={version:1,users:[]};
let sessionsStore=await readJson(SESSIONS_FILE,{version:1,sessions:{}});
if(!sessionsStore.sessions||typeof sessionsStore.sessions!=='object')sessionsStore={version:1,sessions:{}};
let recoveryStore=await readJson(RECOVERY_FILE,{version:1,requests:{}});
if(!recoveryStore.requests||typeof recoveryStore.requests!=='object')recoveryStore={version:1,requests:{}};
const recoveryRate=new Map();
let activeUserId=String((await readJson(ACTIVE_PROFILE_FILE,{})).userId||'');
if(activeUserId&&!usersStore.users.some(u=>u.id===activeUserId))activeUserId='';
function profileDir(userId=activeUserId){return userId?join(PROFILES_DIR,String(userId)):DATA_DIR}
function profileFile(name,userId=activeUserId){return join(profileDir(userId),name)}
function stateFile(name,legacy,userId=activeUserId){return userId?profileFile(name,userId):legacy}
function currentTikTokProfileDir(){return activeUserId?join(profileDir(),'tiktok-browser-profile'):join(DATA_DIR,'tiktok-browser-profile')}

// ===== GREÑA SOUNDBOARD · 5 botones persistentes por cuenta =====
const SOUNDBOARD_SLOT_COUNT=5;
const SOUNDBOARD_EXTS=new Set(['.mp3','.wav','.ogg','.m4a','.aac','.webm']);
function soundboardDir(userId){return join(profileDir(userId),'soundboard')}
function soundboardMetaFile(userId){return join(profileDir(userId),'soundboard.json')}
function soundboardSlotNumber(value){const n=Number(value);return Number.isInteger(n)&&n>=1&&n<=SOUNDBOARD_SLOT_COUNT?n:0}
function soundboardSafeName(value=''){
  let name=String(value||'audio').trim();
  try{name=decodeURIComponent(name)}catch{}
  name=name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,100);
  return name||'audio';
}
function soundboardLabel(value=''){return String(value||'').replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,32)}
function soundboardShortcut(value=''){
 const chord=String(value||'').trim();if(!chord)return '';
 if(chord.length>64||!/^(?:(?:Ctrl|Alt|Shift|Meta)\+){0,4}(?:Key[A-Z]|Digit[0-9]|Numpad[0-9]|F(?:[1-9]|1[0-2]))$/.test(chord))return null;
 return chord;
}
function soundboardMime(ext,type=''){
  const clean=String(type||'').split(';')[0].trim().toLowerCase();
  if(clean.startsWith('audio/'))return clean;
  return ({'.mp3':'audio/mpeg','.wav':'audio/wav','.ogg':'audio/ogg','.m4a':'audio/mp4','.aac':'audio/aac','.webm':'audio/webm'})[ext]||'application/octet-stream';
}
async function soundboardState(userId){
  const raw=await readJson(soundboardMetaFile(userId),{version:1,slots:{}});
  if(!raw.slots||typeof raw.slots!=='object')raw.slots={};
  const slots=[];
  for(let slot=1;slot<=SOUNDBOARD_SLOT_COUNT;slot++){
    const m=raw.slots[String(slot)]||null;
    const uploaded=!!(m?.ext&&SOUNDBOARD_EXTS.has(String(m.ext).toLowerCase()));
     const item={slot,empty:!uploaded,label:soundboardLabel(m?.label),shortcut:soundboardShortcut(m?.shortcut)||'',fade:m?.fade!==false,volume:Math.round(Math.max(0,Math.min(100,Number.isFinite(Number(m?.volume))?Number(m.volume):100)))};
     if(uploaded)Object.assign(item,{name:String(m.name||('Audio '+slot)),type:String(m.type||''),size:Number(m.size||0),updatedAt:Number(m.updatedAt||0),url:`/api/soundboard/audio/${slot}?v=${Number(m.updatedAt||0)}`});
     slots.push(item);
  }
  return {version:1,slots,raw};
}
async function serveSoundboardAudio(req,res,userId,slot){
  const state=await soundboardState(userId),meta=state.raw.slots[String(slot)];
  if(!meta?.ext)return json(res,404,{ok:false,error:'Ese botón todavía no tiene audio.'});
  const ext=String(meta.ext||'').toLowerCase();
  if(!SOUNDBOARD_EXTS.has(ext))return json(res,404,{ok:false,error:'Audio no disponible.'});
  const file=join(soundboardDir(userId),`slot-${slot}${ext}`);
  let st;try{st=await fs.promises.stat(file)}catch{return json(res,404,{ok:false,error:'Archivo de audio no encontrado.'})}
  const total=st.size,range=String(req.headers.range||'');
  res.setHeader('Content-Type',soundboardMime(ext,meta.type));
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Cache-Control','private, max-age=31536000, immutable');
  if(range){
    const m=/bytes=(\d*)-(\d*)/.exec(range);
    if(m){
      let start=m[1]?Number(m[1]):0,end=m[2]?Number(m[2]):total-1;
      if(!m[1]&&m[2]){const tail=Math.min(total,Number(m[2])||0);start=Math.max(0,total-tail);end=total-1}
      start=Math.max(0,Math.min(total-1,start));end=Math.max(start,Math.min(total-1,end));
      res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${total}`,'Content-Length':end-start+1});
      return fs.createReadStream(file,{start,end}).pipe(res);
    }
  }
  res.writeHead(200,{'Content-Length':total});
  return fs.createReadStream(file).pipe(res);
}
function publicUser(u){return u?{id:u.id,username:u.username,displayName:u.displayName||u.username,createdAt:u.createdAt}:null}
function accountUser(u){return u?{...publicUser(u),email:u.email||'',recoveryEmailConfigured:!!u.email}:null}
function normalizeGrenaUsername(v){return String(v||'').trim().toLowerCase().replace(/[^a-z0-9_.-]/g,'').slice(0,32)}
function normalizeEmail(v){return String(v||'').trim().toLowerCase().slice(0,254)}
function validEmail(v){const e=normalizeEmail(v);return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)}
function maskEmail(v){const e=normalizeEmail(v),i=e.indexOf('@');if(i<1)return '';const a=e.slice(0,i),d=e.slice(i+1);return `${a.slice(0,Math.min(2,a.length))}${'*'.repeat(Math.max(2,Math.min(6,a.length-2)))}@${d}`}
function hashPassword(password,salt){return scryptSync(String(password),salt,64).toString('hex')}
function verifyPassword(password,user){try{const a=Buffer.from(hashPassword(password,user.salt),'hex'),b=Buffer.from(user.passwordHash,'hex');return a.length===b.length&&timingSafeEqual(a,b)}catch{return false}}
// ===== GREÑA FIX4: límite de intentos y scrypt asíncrono =====
// scryptSync bloqueaba todo el servidor (overlays incluidos) en cada intento. El login usa scrypt asíncrono
// (mismos parámetros, mismo hash) y hay bloqueo progresivo por usuario + tope global de intentos por minuto.
const scryptAsync=(pw,salt)=>new Promise((ok,ko)=>scrypt(String(pw),String(salt),64,(e,k)=>e?ko(e):ok(k)));
async function verifyPasswordAsync(password,user){try{const a=await scryptAsync(password,user.salt),b=Buffer.from(user.passwordHash,'hex');return a.length===b.length&&timingSafeEqual(a,b)}catch{return false}}
const DUMMY_SALT=randomBytes(16).toString('hex');
const loginRate=new Map(),authWindow=[];
function authThrottle(){const now=Date.now();while(authWindow.length&&now-authWindow[0]>60e3)authWindow.shift();if(authWindow.length>=30)return Math.ceil((60e3-(now-authWindow[0]))/1000);authWindow.push(now);return 0}
function loginLockedSeconds(key){const r=loginRate.get(key);return r&&r.until>Date.now()?Math.ceil((r.until-Date.now())/1000):0}
function loginFailed(key){const now=Date.now();let r=loginRate.get(key);if(!r||now-r.last>15*60e3)r={fails:0,until:0,last:now};r.fails++;r.last=now;if(r.fails>=5)r.until=now+Math.min(15*60e3,30e3*2**(r.fails-5));loginRate.set(key,r)}
function tooMany(res,secs){res.setHeader('Retry-After',String(secs));return json(res,429,{ok:false,error:`Demasiados intentos. Espera ${secs>=60?Math.ceil(secs/60)+' min':secs+' s'} e inténtalo de nuevo.`})}
function sessionHash(token){return createHash('sha256').update(String(token||'')).digest('hex')}
function codeHash(code,id){return createHash('sha256').update(`${id}:${String(code||'')}`).digest('hex')}
function parseCookies(req){const out=Object.create(null),dec=x=>{try{return decodeURIComponent(x)}catch{return x}};for(const part of String(req.headers.cookie||'').split(';')){const i=part.indexOf('=');if(i>0)out[dec(part.slice(0,i).trim())]=dec(part.slice(i+1).trim())}return out}
function sessionUser(req){const token=parseCookies(req).grena_session;if(!token)return null;const rec=sessionsStore.sessions[sessionHash(token)];if(!rec||Number(rec.expiresAt||0)<Date.now()||!activeUserId||rec.userId!==activeUserId)return null;return usersStore.users.find(u=>u.id===rec.userId)||null}
function safeTokenEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&x.length>0&&timingSafeEqual(x,y)}
function obsAuthorized(req){if(!activeUserId||!obsToken)return false;let supplied='';try{supplied=new URL(req.url||'/','http://127.0.0.1').searchParams.get('obs')||''}catch{};return safeTokenEqual(supplied||parseCookies(req).grena_obs,obsToken)}
function assignObsCookie(req,res){let token='';try{token=new URL(req.url||'/','http://127.0.0.1').searchParams.get('obs')||''}catch{};if(token&&safeTokenEqual(token,obsToken))res.setHeader('Set-Cookie',`grena_obs=${encodeURIComponent(obsToken)}; HttpOnly; SameSite=Lax; Path=/${CLOUD_MODE?'; Secure':''}`)}
let accountTransition=Promise.resolve();
async function withAccountTransition(fn){let release;const prev=accountTransition;accountTransition=new Promise(resolve=>{release=resolve});await prev;try{return await fn()}finally{release()}}
function disconnectPrivateSockets(){for(const ws of [...clients,...chatProxyClients])try{ws.close(4001,'GRENA profile changed')}catch{try{ws.terminate()}catch{}}}
function purgeExpiredSessions(){const now=Date.now();let n=0;for(const [k,v] of Object.entries(sessionsStore.sessions||{}))if(!v||Number(v.expiresAt||0)<now){delete sessionsStore.sessions[k];n++}return n}
async function purgeSessionsAndPersist(){try{if(purgeExpiredSessions())await safeWriteJson(SESSIONS_FILE,sessionsStore);const now=Date.now();for(const [k,r] of loginRate)if(now-r.last>30*60e3)loginRate.delete(k)}catch(e){console.warn('Purga de sesiones:',e?.message||e)}}
async function createSession(res,user,{preserveExisting=false}={}){if(!activeUserId||user.id!==activeUserId)throw Error('El perfil activo no coincide con esta sesión.');const token=randomBytes(32).toString('base64url'),expiresAt=Date.now()+30*24*60*60*1000;/* GREÑA es de perfil activo único: invalida sesiones anteriores para que una pestaña vieja no controle otro perfil. */if(!preserveExisting)sessionsStore.sessions={};sessionsStore.sessions[sessionHash(token)]={userId:user.id,expiresAt};await safeWriteJson(SESSIONS_FILE,sessionsStore);res.setHeader('Set-Cookie',`grena_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30*24*60*60}${CLOUD_MODE?'; Secure':''}`);return token}
async function destroySession(req,res){const token=parseCookies(req).grena_session;if(token)delete sessionsStore.sessions[sessionHash(token)];await safeWriteJson(SESSIONS_FILE,sessionsStore).catch(()=>{});res.setHeader('Set-Cookie',`grena_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${CLOUD_MODE?'; Secure':''}`)}
async function migrateLegacyIntoProfile(userId){
  const copies=[
    [LEGACY_AUTH_FILE,profileFile('auth.json',userId)],
    [LEGACY_ALERTS_FILE,profileFile('alert-designs.json',userId)],
    [LEGACY_SOCIAL_FILE,profileFile('social.json',userId)],
    [LEGACY_AUTO_FILE,profileFile('auto-connect.json',userId)],
    [join(DATA_DIR,'grena-chat-connections.json'),profileFile('chat-connections.json',userId)],
    [join(APP_ROOT,'multichat-settings.json'),profileFile('chat-settings.json',userId)]
  ];
  await mkdir(profileDir(userId),{recursive:true});
  for(const [src,dst] of copies){try{await readFile(dst);continue}catch{}try{await copyFile(src,dst)}catch{}}
  // Solo el primer perfil puede importar el antiguo localStorage del chat de voz.
  await writeFile(profileFile('migrate-legacy-chat.flag',userId),'1','utf8').catch(()=>{});
}
let customAlerts=[];
const customAlertCooldowns=new Map();
let savedAuth={},savedAlertDesigns={},socialSettings={...socialDefaults},afterglowSettings=normalizeAfterglowSettings(),autoPrefs={...autoDefaults},obsToken='';

// ===== GREÑA FIDELIDAD · ESTADO =====
const loyaltyDefaults={rotateSeconds:8,topN:5,activeWindowMinutes:10};
let loyaltyState={version:1,settings:{...loyaltyDefaults},users:{tiktok:{},twitch:{},kick:{},youtube:{},starvios:{}}};
const loyaltyRuntime=new Map();

// ===== GREÑA TOP 5 ESPECTADORES · PRESENCIA ESTIMADA =====
// La identidad siempre se separa por plataforma. Solo se suma tiempo con señales
// de presencia; si no hay señal durante 5 minutos, la sesión se pausa.
const VIEWER_WATCH_INACTIVE_MS=5*60*1000;
let viewerWatchState={version:1,day:loyaltyDay(),users:{tiktok:{},twitch:{},kick:{},youtube:{}}};
let viewerWatchSaveTimer=null;
function viewerWatchKey(value=''){return String(value||'').trim().replace(/^@/,'').toLowerCase().slice(0,100)}
function viewerWatchPlatform(value=''){const p=String(value||'').toLowerCase();return ['tiktok','twitch','kick','youtube'].includes(p)?p:''}
function viewerWatchDayReset(now=Date.now()){
 const day=loyaltyDay(now);if(viewerWatchState.day===day)return false;
 viewerWatchState={version:1,day,users:{tiktok:{},twitch:{},kick:{},youtube:{}}};return true;
}
function viewerWatchAccrue(u,until=Date.now()){
 if(!u?.active||!Number(u.lastSignalAt))return 0;
 const elapsed=Math.max(0,Math.min(VIEWER_WATCH_INACTIVE_MS,until-Number(u.lastSignalAt)));
 u.watchMs=Math.max(0,Number(u.watchMs)||0)+elapsed;return elapsed;
}
function viewerWatchPublic(now=Date.now(),limit=5){
 viewerWatchDayReset(now);const all=[];
 for(const p of ['tiktok','twitch','kick','youtube'])for(const u of Object.values(viewerWatchState.users[p]||{})){
  const elapsed=u.active?Math.max(0,Math.min(VIEWER_WATCH_INACTIVE_MS,now-Number(u.lastSignalAt||now))):0;
  const watchMs=Math.max(0,Number(u.watchMs)||0)+elapsed;
  if(watchMs>0)all.push({platform:p,userId:u.userId||u.id,nickname:u.nickname||u.user||'Espectador',user:u.user||u.nickname||'Espectador',avatar:u.avatar||'',watchMs:Math.floor(watchMs),active:!!u.active&&now-Number(u.lastSignalAt||0)<VIEWER_WATCH_INACTIVE_MS,estimated:true,lastSeen:Number(u.lastSignalAt)||0});
 }
 all.sort((a,b)=>b.watchMs-a.watchMs||a.nickname.localeCompare(b.nickname,'es'));
 return {top:all.slice(0,Math.max(1,Math.min(5,Number(limit)||5))).map((u,i)=>({...u,rank:i+1})),updatedAt:now,inactivityMs:VIEWER_WATCH_INACTIVE_MS,estimated:true,day:viewerWatchState.day};
}
async function persistViewerWatch(){if(activeUserId)await safeWriteJson(profileFile('viewer-watchtime.json'),viewerWatchState).catch(()=>{})}
function scheduleViewerWatchSave(){clearTimeout(viewerWatchSaveTimer);viewerWatchSaveTimer=setTimeout(()=>persistViewerWatch(),500)}
function pushViewerWatch(){broadcast({type:'viewer-watchtime-update',viewerWatchtime:viewerWatchPublic(Date.now(),5)})}
function recordViewerWatchPresence(body={}){
 const p=viewerWatchPlatform(body.platform),kind=String(body.kind||body.event||'activity').toLowerCase();
 const identity=String(body.userId||body.user||body.nickname||'').trim();
 const key=viewerWatchKey(identity);if(!p||!key||/^usuario$|^unknown$|^anonymous$/i.test(key))return null;
 const now=Date.now();viewerWatchDayReset(now);
 const bucket=viewerWatchState.users[p]||(viewerWatchState.users[p]={});
 let u=bucket[key];
 if(!u)u=bucket[key]={id:key,userId:String(body.userId||''),user:String(body.user||body.nickname||key).slice(0,100),nickname:String(body.nickname||body.user||key).slice(0,100),avatar:'',watchMs:0,active:false,lastSignalAt:0,firstSeen:now};
 if(body.userId)u.userId=String(body.userId).slice(0,120);
 if(body.user)u.user=String(body.user).slice(0,100);
 if(body.nickname)u.nickname=String(body.nickname).slice(0,100);
 if(body.avatar&&/^https:\/\//i.test(String(body.avatar)))u.avatar=String(body.avatar).slice(0,1000);
 if(kind==='leave'||kind==='part'||kind==='exit'){
  if(u.active){viewerWatchAccrue(u,now);u.active=false;u.lastSignalAt=0;u.leftAt=now}
 }else{
  if(u.active&&now-Number(u.lastSignalAt||0)>VIEWER_WATCH_INACTIVE_MS){viewerWatchAccrue(u,Number(u.lastSignalAt||now)+VIEWER_WATCH_INACTIVE_MS);u.active=false}
  if(u.active)viewerWatchAccrue(u,now);
  else {u.active=true;u.sessionStartedAt=now}
  u.lastSignalAt=now;u.leftAt=0;
 }
 scheduleViewerWatchSave();pushViewerWatch();
 return {platform:p,user:key,active:u.active,watchMs:Math.floor(Number(u.watchMs)||0)};
}
function sweepViewerWatch(){
 const now=Date.now();let changed=viewerWatchDayReset(now);
 for(const p of ['tiktok','twitch','kick','youtube'])for(const u of Object.values(viewerWatchState.users[p]||{})){
  if(u.active&&now-Number(u.lastSignalAt||0)>=VIEWER_WATCH_INACTIVE_MS){
   viewerWatchAccrue(u,Number(u.lastSignalAt||now)+VIEWER_WATCH_INACTIVE_MS);
   u.active=false;u.leftAt=now;u.lastSignalAt=0;changed=true;
  }
 }
 if(changed){scheduleViewerWatchSave();pushViewerWatch()}
}
const viewerWatchTicker=setInterval(sweepViewerWatch,15000);viewerWatchTicker.unref?.();

async function loadProfileState(userId=activeUserId){
  activeUserId=String(userId||'');
  if(activeUserId)await mkdir(profileDir(),{recursive:true}).catch(()=>{});
  savedAuth=activeUserId?await readJson(profileFile('auth.json'),{}):await readJsonWithLegacy(LEGACY_AUTH_FILE,join(ROOT,'.grena-auth.json'),{});
  savedAlertDesigns=activeUserId?await readJson(profileFile('alert-designs.json'),{}):await readJsonWithLegacy(LEGACY_ALERTS_FILE,join(ROOT,'.grena-alert-designs.json'),{});
   try{customAlerts=activeUserId?normalizeCustomRules(await readJson(profileFile('custom-alerts.json'),[])):[]}catch(e){console.warn('Alertas personalizadas invalidas:',e.message);customAlerts=[]}
   customAlertCooldowns.clear();
  socialSettings={...socialDefaults,...(activeUserId?await readJson(profileFile('social.json'),{}):await readJsonWithLegacy(LEGACY_SOCIAL_FILE,join(ROOT,'.grena-social-gadget.json'),{}))};
 afterglowSettings=normalizeAfterglowSettings(activeUserId?await readJson(profileFile('afterglow-settings.json'),{}):{});
  autoPrefs={...autoDefaults,...(activeUserId?await readJson(profileFile('auto-connect.json'),{}):await readJson(LEGACY_AUTO_FILE,{}))};
  obsToken='';
  if(activeUserId){
    const record=await readJson(profileFile('obs-token.json'),{});
    obsToken=typeof record.token==='string'&&/^[A-Za-z0-9_-]{40,}$/.test(record.token)?record.token:'';
    if(!obsToken){obsToken=randomBytes(32).toString('base64url');await safeWriteJson(profileFile('obs-token.json'),{token:obsToken,createdAt:Date.now()})}
  }
  const savedLoyalty=activeUserId?await readJson(profileFile('loyalty.json'),{}):{};
  const savedViewerWatch=activeUserId?await readJson(profileFile('viewer-watchtime.json'),{}):{};
  const todayViewerWatch=loyaltyDay();
  viewerWatchState={version:1,day:savedViewerWatch.day===todayViewerWatch?todayViewerWatch:todayViewerWatch,
    users:savedViewerWatch.day===todayViewerWatch?{
      tiktok:{...(savedViewerWatch.users?.tiktok||{})},twitch:{...(savedViewerWatch.users?.twitch||{})},
      kick:{...(savedViewerWatch.users?.kick||{})},youtube:{...(savedViewerWatch.users?.youtube||{})}
    }:{tiktok:{},twitch:{},kick:{},youtube:{}}};
  loyaltyState={version:1,settings:{...loyaltyDefaults,...(savedLoyalty.settings||{})},users:{tiktok:{...(savedLoyalty.users?.tiktok||{})},twitch:{...(savedLoyalty.users?.twitch||{})},kick:{...(savedLoyalty.users?.kick||{})},youtube:{...(savedLoyalty.users?.youtube||{})},starvios:{...(savedLoyalty.users?.starvios||{})}}};
  loyaltyRuntime.clear();
  await safeWriteJson(ACTIVE_PROFILE_FILE,{userId:activeUserId,updatedAt:Date.now()}).catch(()=>{});
}
await loadProfileState(activeUserId);
async function persistAutoPrefs(){await safeWriteJson(stateFile('auto-connect.json',LEGACY_AUTO_FILE),autoPrefs).catch(()=>{})}
let oauthConfig={auth:{},tiktok:{},twitch:{},kick:{},openai:{},mail:{}};
oauthConfig={...oauthConfig,...await readJsonWithLegacy(CONFIG_FILE,join(ROOT,'config.local.json'),{})};
const packagedPublicConfig=await readJson(join(APP_ROOT,'grena-public-config.json'),{});
// Variables de entorno opcionales
Object.assign(oauthConfig.tiktok,{clientKey:process.env.TIKTOK_CLIENT_KEY||oauthConfig.tiktok.clientKey,clientSecret:process.env.TIKTOK_CLIENT_SECRET||oauthConfig.tiktok.clientSecret,researchClientKey:process.env.TIKTOK_RESEARCH_CLIENT_KEY||oauthConfig.tiktok.researchClientKey,researchClientSecret:process.env.TIKTOK_RESEARCH_CLIENT_SECRET||oauthConfig.tiktok.researchClientSecret});
Object.assign(oauthConfig.twitch,{clientId:process.env.TWITCH_CLIENT_ID||oauthConfig.twitch.clientId||packagedPublicConfig.twitchClientId,clientSecret:process.env.TWITCH_CLIENT_SECRET||oauthConfig.twitch.clientSecret});
Object.assign(oauthConfig.kick,{clientId:process.env.KICK_CLIENT_ID||oauthConfig.kick.clientId,clientSecret:process.env.KICK_CLIENT_SECRET||oauthConfig.kick.clientSecret,slug:process.env.KICK_CHANNEL||oauthConfig.kick.slug});
Object.assign(oauthConfig.openai,{apiKey:process.env.OPENAI_API_KEY||oauthConfig.openai?.apiKey});
Object.assign(oauthConfig.mail,{
  provider:process.env.GRENA_MAIL_PROVIDER||oauthConfig.mail?.provider||'gmail',
  apiKey:process.env.RESEND_API_KEY||process.env.GRENA_MAIL_API_KEY||oauthConfig.mail?.apiKey,
  from:process.env.GRENA_MAIL_FROM||oauthConfig.mail?.from,
  name:process.env.GRENA_MAIL_NAME||oauthConfig.mail?.name||'GREÑA ID',
  gmailUser:process.env.GRENA_GMAIL_USER||oauthConfig.mail?.gmailUser,
  gmailAppPassword:process.env.GRENA_GMAIL_APP_PASSWORD||oauthConfig.mail?.gmailAppPassword
});

// GREÑA Auth central: los usuarios finales nunca escriben Client ID ni Client Secret.
// El propietario de GREÑA configura esta URL una sola vez antes de distribuir la aplicación.
const AUTH_SERVICE_URL=String(process.env.GRENA_AUTH_URL||oauthConfig.auth?.serviceUrl||packagedPublicConfig.authServiceUrl||'').trim().replace(/\/+$/,'');
let authService={configured:!!AUTH_SERVICE_URL,reachable:false,providers:{},lastError:'',checkedAt:0};
function isBrokerProvider(p){return !!(AUTH_SERVICE_URL&&authService.providers?.[p]?.enabled)}
async function authServiceFetch(path,opts={}){
 if(!AUTH_SERVICE_URL)throw Error('GREÑA Auth todavía no está configurado por el administrador de la aplicación.');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),6500);let r;try{r=await fetch(AUTH_SERVICE_URL+path,{...opts,signal:opts.signal||controller.signal,headers:{'accept':'application/json',...(opts.headers||{})}})}finally{clearTimeout(timer)};
 const text=await r.text();let d={};try{d=text?JSON.parse(text):{}}catch{d={error:text}}
 if(!r.ok)throw Error(d.error||d.message||`GREÑA Auth HTTP ${r.status}`);return d;
}
async function loadAuthServiceConfig(){
 if(!AUTH_SERVICE_URL){authService={configured:false,reachable:false,providers:{},lastError:'Falta GRENA_AUTH_URL',checkedAt:Date.now()};return authService}
 try{
  const d=await authServiceFetch('/v1/config');
  authService={configured:true,reachable:true,providers:d.providers||{},lastError:'',checkedAt:Date.now()};
  // Los IDs son públicos; solo se mantienen en memoria para cabeceras API. Los secrets jamás llegan al PC del usuario.
  if(d.providers?.tiktok?.clientKey)oauthConfig.tiktok={...(oauthConfig.tiktok||{}),clientKey:d.providers.tiktok.clientKey};
  if(d.providers?.twitch?.clientId)oauthConfig.twitch={...(oauthConfig.twitch||{}),clientId:d.providers.twitch.clientId};
  if(d.providers?.kick?.clientId)oauthConfig.kick={...(oauthConfig.kick||{}),clientId:d.providers.kick.clientId};
 }catch(e){authService={configured:true,reachable:false,providers:{},lastError:e?.message||String(e),checkedAt:Date.now()}}
 return authService;
}
await loadAuthServiceConfig();
function normalizeKickSlug(value=''){const raw=String(value||'').trim();const m=raw.match(/kick\.com\/([^/?#]+)/i);return (m?.[1]||raw).replace(/^@/,'').trim()}
function currentKickSlug(){return normalizeKickSlug(savedAuth.kick?.slug||savedAuth.kick?.username||autoPrefs.counterKick||oauthConfig.kick?.slug||'')}
function mailConfigured(){
 const m=oauthConfig.mail||{},provider=String(m.provider||'gmail').toLowerCase();
 if(provider==='gmail')return !!(m.gmailUser&&m.gmailAppPassword);
 if(provider==='resend')return !!(m.apiKey&&m.from);
 return false;
}
function htmlEscape(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function smtpHeaderEncode(value=''){return '=?UTF-8?B?'+Buffer.from(String(value),'utf8').toString('base64')+'?='}
function createSmtpReader(socket){
 let buffer='',current=[],responses=[],waiters=[],failed=null;
 const settle=reply=>{
   if(waiters.length)waiters.shift().resolve(reply);
   else responses.push(reply);
 };
 const fail=err=>{
   failed=err instanceof Error?err:new Error(String(err||'Error SMTP'));
   while(waiters.length)waiters.shift().reject(failed);
 };
 socket.on('data',chunk=>{
   buffer+=chunk.toString('utf8');
   for(;;){
     const i=buffer.indexOf('\r\n');
     if(i<0)break;
     const line=buffer.slice(0,i);buffer=buffer.slice(i+2);
     if(!line)continue;
     current.push(line);
     const m=line.match(/^(\d{3})([ -])/);
     if(m&&m[2]===' '){
       const code=Number(m[1]),text=current.join('\n');current=[];
       settle({code,text});
     }
   }
 });
 socket.on('error',fail);
 socket.on('close',()=>{if(waiters.length)fail(new Error('La conexión SMTP se cerró antes de tiempo.'))});
 return {
   read(){
     if(responses.length)return Promise.resolve(responses.shift());
     if(failed)return Promise.reject(failed);
     return new Promise((resolve,reject)=>waiters.push({resolve,reject}));
   }
 };
}
async function gmailSmtpCommand(socket,reader,command,expected){
 if(command!==null)socket.write(command+'\r\n');
 const reply=await reader.read();
 const ok=(Array.isArray(expected)?expected:[expected]).includes(reply.code);
 if(!ok)throw Error('Gmail SMTP rechazó la operación ('+reply.code+').');
 return reply;
}
async function sendRecoveryEmailViaGmail(user,code,m){
 const gmailUser=String(m.gmailUser||'').trim();
 const appPassword=String(m.gmailAppPassword||'').replace(/\s+/g,'');
 if(!gmailUser||!appPassword)throw Error('Falta configurar el Gmail de recuperación de GREÑA.');

 const socket=tls.connect({host:'smtp.gmail.com',port:465,servername:'smtp.gmail.com',rejectUnauthorized:true});
 const reader=createSmtpReader(socket);
 await new Promise((resolve,reject)=>{
   if(socket.authorized||socket.encrypted&&socket.readyState==='open')return resolve();
   socket.once('secureConnect',resolve);
   socket.once('error',reject);
 });
 try{
   await gmailSmtpCommand(socket,reader,null,220);
   await gmailSmtpCommand(socket,reader,'EHLO grenalive',250);
   await gmailSmtpCommand(socket,reader,'AUTH LOGIN',334);
   await gmailSmtpCommand(socket,reader,Buffer.from(gmailUser).toString('base64'),334);
   await gmailSmtpCommand(socket,reader,Buffer.from(appPassword).toString('base64'),235);
   await gmailSmtpCommand(socket,reader,'MAIL FROM:<'+gmailUser.replace(/[<>\r\n]/g,'')+'>',250);
   await gmailSmtpCommand(socket,reader,'RCPT TO:<'+String(user.email).replace(/[<>\r\n]/g,'')+'>',[250,251]);
   await gmailSmtpCommand(socket,reader,'DATA',354);

   const fromName=String(m.name||'GREÑA ID').replace(/[\r\n<>]/g,'').trim()||'GREÑA ID';
   const subject=smtpHeaderEncode('Código para recuperar tu GREÑA ID');
   const username=htmlEscape(user.username),safeCode=htmlEscape(code);
   const html=`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#141722"><h2 style="margin:0 0 14px">Recuperación de GREÑA ID</h2><p>Recibimos una solicitud para recuperar tu cuenta.</p><p><b>Usuario:</b> ${username}</p><p style="font-size:30px;letter-spacing:6px;font-weight:800;background:#f4f2ff;padding:16px 18px;border-radius:12px;text-align:center">${safeCode}</p><p>Este código vence en <b>10 minutos</b> y solo se puede usar una vez.</p><p style="color:#666">GREÑA nunca te enviará tu contraseña anterior. Si no pediste este código, ignora este mensaje.</p></div>`;
   const message=[
     'From: '+smtpHeaderEncode(fromName)+' <'+gmailUser.replace(/[<>\r\n]/g,'')+'>',
     'To: <'+String(user.email).replace(/[<>\r\n]/g,'')+'>',
     'Subject: '+subject,
     'Date: '+new Date().toUTCString(),
     'MIME-Version: 1.0',
     'Content-Type: text/html; charset=UTF-8',
     'Content-Transfer-Encoding: 8bit',
     '',
     html
   ].join('\r\n').replace(/\r\n\./g,'\r\n..');

   socket.write(message+'\r\n.\r\n');
   const sent=await reader.read();
   if(sent.code!==250)throw Error('Gmail SMTP no aceptó el correo ('+sent.code+').');
   try{await gmailSmtpCommand(socket,reader,'QUIT',221)}catch{}
   return {ok:true,provider:'gmail'};
 }finally{
   try{socket.end()}catch{}
 }
}
async function sendRecoveryEmail(user,code){
 const m=oauthConfig.mail||{};if(!mailConfigured())throw Error('El correo de recuperación todavía no está configurado por el administrador de GREÑA.');
 const provider=String(m.provider||'gmail').toLowerCase();
 if(provider==='gmail')return sendRecoveryEmailViaGmail(user,code,m);

 const fromName=String(m.name||'GREÑA ID').replace(/[\r\n<>]/g,'').trim()||'GREÑA ID';
 const from=`${fromName} <${String(m.from).trim()}>`;
 const subject='Código para recuperar tu GREÑA ID';
 const username=htmlEscape(user.username),safeCode=htmlEscape(code);
 const html=`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#141722"><h2 style="margin:0 0 14px">Recuperación de GREÑA ID</h2><p>Recibimos una solicitud para recuperar tu cuenta.</p><p><b>Usuario:</b> ${username}</p><p style="font-size:30px;letter-spacing:6px;font-weight:800;background:#f4f2ff;padding:16px 18px;border-radius:12px;text-align:center">${safeCode}</p><p>Este código vence en <b>10 minutos</b> y solo se puede usar una vez.</p><p style="color:#666">GREÑA nunca te enviará tu contraseña anterior. Si no pediste este código, ignora este mensaje.</p></div>`;
 const text=`Recuperación GREÑA ID\n\nUsuario: ${user.username}\nCódigo: ${code}\n\nEl código vence en 10 minutos y solo se puede usar una vez. GREÑA nunca envía la contraseña anterior.`;
 const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${m.apiKey}`,'content-type':'application/json'},body:JSON.stringify({from,to:[user.email],subject,html,text,tags:[{name:'category',value:'password_reset'}]})});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d?.message||d?.error?.message||`No se pudo enviar el correo (HTTP ${r.status}).`);return d;
}
async function persistRecovery(){await safeWriteJson(RECOVERY_FILE,recoveryStore)}
function clearExpiredRecovery(){const now=Date.now();for(const [id,r] of Object.entries(recoveryStore.requests||{}))if(!r||Number(r.expiresAt||0)<now||r.used)delete recoveryStore.requests[id]}
function invalidateUserSessions(userId){for(const [k,v] of Object.entries(sessionsStore.sessions||{}))if(v?.userId===userId)delete sessionsStore.sessions[k]}

function broadcast(payload){const m=JSON.stringify(payload);for(const ws of clients)if(ws.readyState===1)ws.send(m)}
// Reenvía alertas del servidor al canal autenticado del Multichat Browser Source.
function broadcastChat(payload){const m=JSON.stringify(payload);for(const ws of chatProxyClients)if(ws.readyState===1)ws.send(m)}
 // ===== GREÑA DINÁMICAS (experimental, en esta instancia de servidor) =====
 const minecraftBridgeToken=String(process.env.GRENA_MINECRAFT_BRIDGE_TOKEN||'');
 const minecraftBedrockBridge=makeBedrockClientBridge();
 minecraftBedrockBridge.start();
  const minecraftGameEvents=[];
 let minecraftGameSeq=0;
 function minecraftQueueEvent(type,info){
   minecraftGameEvents.push({id:++minecraftGameSeq,type,ts:Date.now(),...info});
   minecraftBedrockBridge.dispatch({type,...info});
   while(minecraftGameEvents.length>300)minecraftGameEvents.shift();
 }
 const minecraftDynamics = createSharedDynamics({notify:event=>{
   broadcast({type:'dynamics',event});
   if(event.type==='vote-start'&&event.room?.active&&!minecraftCentralRoomCache.get(event.room.ownerId)?.room){
     const a=event.room.active;
     minecraftQueueEvent('vote_open',{roomId:event.roomId,user:a.followerName||'Seguidor',platform:a.platform||'TikTok',pregunta:a.questionId,duration:Math.max(10,Math.ceil((a.endsAt-Date.now())/1000))});
   }
   if(event.type==='result'&&event.result&&!minecraftCentralRoomCache.get(event.result.streamerId)?.room){
     const r=event.result;
     minecraftQueueEvent('voted_result',{roomId:event.roomId,user:r.followerName||'Seguidor',platform:r.platform,pregunta:r.questionId,choice:r.winner,a:r.votes.A,b:r.votes.B});
   }
 }});
 const minecraftRoomsByUser=new Map();
 const minecraftResults=[];
 const minecraftSettings=new Map();
 const minecraftCentralRoomCache=new Map();
 const minecraftCentralRoomPending=new Map();
 async function minecraftCentralRoom(userId,{create=false}={}){
   const rec=minecraftCentralRoomCache.get(userId);
   if(rec?.room&&Date.now()-rec.at<10000)return rec.room;
   if(minecraftCentralRoomPending.has(userId))return minecraftCentralRoomPending.get(userId);
   const work=(async()=>{
     try{
       const answer=await licensing.requestDynamics(userId,'/api/dynamics/rooms');
       let room=answer.rooms?.[0]?.id||null;
       if(!room&&create){
         const created=await licensing.requestDynamics(userId,'/api/dynamics/rooms','POST',{});
         room=created.roomId;
       }
       minecraftCentralRoomCache.set(userId,{room,at:Date.now()});
       return room;
     }catch(e){
       minecraftCentralRoomCache.delete(userId);
       if(create)console.warn('[Dinámicas] No se pudo crear la sala compartida:',String(e.message||e).slice(0,120));
       return null;
     }
   })();
   minecraftCentralRoomPending.set(userId,work);
   try{return await work}finally{minecraftCentralRoomPending.delete(userId)}
 }
 async function minecraftForwardFollow(userId,platform,followerName,eventId,question){
   if(!eventId)return; // No event identity: do not produce duplicate remote challenges.
   const roomId=await minecraftCentralRoom(userId,{create:true});if(!roomId)return;
   try{
     await licensing.requestDynamics(userId,'/api/dynamics/rooms/follow','POST',{
       roomId,platform:String(platform||'').toLowerCase(),followerName,
       eventId:String(eventId).slice(0,128),questionId:question.id,
       optionA:question.optionA,optionB:question.optionB
     });
   }catch(e){console.warn('[Dinámicas] No se pudo sincronizar follow remoto:',String(e.message||e).slice(0,100))}
 }
 async function minecraftForwardVote(userId,platform,viewerId,choice){
   const roomId=await minecraftCentralRoom(userId);if(!roomId)return;
   try{await licensing.requestDynamics(userId,'/api/dynamics/rooms/vote','POST',{roomId,platform,viewerId,choice})}
   catch(e){console.warn('[Dinámicas] No se pudo sincronizar voto remoto:',String(e.message||e).slice(0,100))}
 }

 function minecraftRoomFor(userId){
   if(!userId)return null;
   const existing=minecraftRoomsByUser.get(userId);
   if(existing){try{return minecraftDynamics.getRoom(existing)}catch{minecraftRoomsByUser.delete(userId)}}
   const room=minecraftDynamics.create({ownerId:userId,voteSeconds:20});
   minecraftRoomsByUser.set(userId,room.id);
   return room;
 }
 function minecraftFollow(platform,name,id='',isTest=false){
   if(!activeUserId)return;
   const room=minecraftRoomFor(activeUserId);
   if(!minecraftSettings.get(activeUserId)?.enabled)return;
   const questionId=1+Math.floor(Math.random()*MINECRAFT_QUESTIONS.length);
   const question=MINECRAFT_QUESTIONS[questionId-1];
   const accepted=minecraftDynamics.follow({roomId:room.id,streamerId:activeUserId,platform:String(platform||'').toLowerCase(),followerName:String(name||'Seguidor').slice(0,64),questionId,optionA:question.optionA.replaceAll('{user}',String(name||'Seguidor').slice(0,64)),optionB:question.optionB.replaceAll('{user}',String(name||'Seguidor').slice(0,64)),eventId:id});
   if(accepted.accepted){
     broadcast({type:'dynamics-follow',streamerId:activeUserId,platform,name,questionId});
     if(!isTest)void minecraftForwardFollow(activeUserId,platform,String(name||'Seguidor').slice(0,64),id,question);
   }
 }
 function minecraftVoteFromChat(data,isTest=false){
   if(!activeUserId||!minecraftSettings.get(activeUserId)?.enabled)return;
   const room=minecraftRoomsByUser.get(activeUserId);if(!room)return;
   const platform=String(data.platform||'').toLowerCase();
   if(!['tiktok','twitch','kick','youtube'].includes(platform))return;
   const viewerId=String(data.userId||data.user||'').slice(0,128);
   const choice=String(data.text||'').trim().toUpperCase();
   minecraftDynamics.vote({roomId:room,streamerId:activeUserId,platform,userId:viewerId,message:choice});
   if(!isTest&&viewerId&&['A','B'].includes(choice))void minecraftForwardVote(activeUserId,platform,viewerId,choice);
 }
 const minecraftDynamicsTicker=setInterval(()=>{
   for(const result of minecraftDynamics.tick()){
     minecraftResults.push({...result,at:Date.now()});
     if(minecraftResults.length>100)minecraftResults.shift();
     broadcast({type:'dynamics-result',result});
   }
 },500);
 minecraftDynamicsTicker.unref?.();

 // Bring the shared result feed from Cloudflare back to the local Minecraft bridge.
 const minecraftRemoteSeen=new Map();
 let minecraftRemoteSyncBusy=false;
 const minecraftRemoteTicker=setInterval(async()=>{
   if(minecraftRemoteSyncBusy||!activeUserId||!minecraftSettings.get(activeUserId)?.enabled)return;
   minecraftRemoteSyncBusy=true;
   try{
     const roomId=await minecraftCentralRoom(activeUserId);if(!roomId)return;
     const data=await licensing.requestDynamics(activeUserId,'/api/dynamics/rooms/'+roomId);
     for(const event of (data.events||[]).slice().reverse()){
       if(!event?.id||minecraftRemoteSeen.has(event.id))continue;
       minecraftRemoteSeen.set(event.id,Date.now());
       if(Date.now()-Number(event.created_at)>60000)continue;
       const p=event.payload||{};
       if(event.event_type==='vote_open'){
         minecraftQueueEvent('vote_open',{roomId,user:p.followerName||'Seguidor',platform:p.platform,pregunta:p.questionId,optionA:p.optionA,optionB:p.optionB,duration:Math.max(1,Math.ceil((Number(p.endsAt)-Date.now())/1000)),challengeId:p.challengeId});
       }else if(event.event_type==='voted_result'){
         minecraftQueueEvent('voted_result',{roomId,user:p.followerName||'Seguidor',platform:p.platform,pregunta:p.questionId,choice:p.choice,a:p.a,b:p.b,players:Array.isArray(p.players)?p.players:[],challengeId:p.challengeId});
       }
     }
     if(minecraftRemoteSeen.size>400){
       for(const [id,t] of minecraftRemoteSeen)if(Date.now()-t>180000)minecraftRemoteSeen.delete(id);
     }
   }catch(e){/* Remote offline: keep the local UI available without mutating licenses. */}
   finally{minecraftRemoteSyncBusy=false}
 },2500);
 minecraftRemoteTicker.unref?.();

 

// ===== GREÑA FIDELIDAD =====
// Ranking separado por plataforma. El "tiempo" es tiempo activo estimado entre señales del usuario,
// no tiempo de visualización exacto: TikTok/Twitch/Kick no exponen una identidad fiable de cada viewer silencioso.
function loyaltyPlatform(v=''){const p=String(v||'').toLowerCase();return ['tiktok','twitch','kick','youtube'].includes(p)?p:''}
function loyaltyKey(v=''){return String(v||'').trim().replace(/^@/,'').toLowerCase().slice(0,80)}
function loyaltyDay(ts=Date.now()){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Santo_Domingo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ts))}
function loyaltyLevel(score=0){const n=Number(score)||0;if(n>=6000)return {name:'Leyenda',icon:'★',next:null};if(n>=3000)return {name:'Diamante',icon:'◆',next:6000};if(n>=1500)return {name:'Platino',icon:'⬟',next:3000};if(n>=700)return {name:'Oro',icon:'●',next:1500};if(n>=250)return {name:'Plata',icon:'◈',next:700};return {name:'Bronce',icon:'◇',next:250}}
function publicLoyaltyUser(u={}){const score=Math.round((Number(u.score)||0)*10)/10;return {...u,score,level:loyaltyLevel(score)}}
function loyaltyTop(platform,limit=10){const p=loyaltyPlatform(platform);if(!p)return [];return Object.values(loyaltyState.users[p]||{}).map(publicLoyaltyUser).sort((a,b)=>(b.score-a.score)||(b.lastSeen-a.lastSeen)).slice(0,Math.max(1,Math.min(50,Number(limit)||10))).map((u,i)=>({...u,rank:i+1,platform:p}))}
function loyaltyDailyTop(platform,limit=10){const p=loyaltyPlatform(platform),today=loyaltyDay();if(!p)return [];return Object.values(loyaltyState.users[p]||{}).filter(u=>u.daily?.day===today&&Number(u.daily.score)>0).map(u=>({...publicLoyaltyUser(u),dailyScore:u.daily.score,dailyStats:u.daily.stats})).sort((a,b)=>b.dailyScore-a.dailyScore).slice(0,Math.max(1,Math.min(50,Number(limit)||10)));}
function publicLoyaltyState(limit=10){return {settings:{...loyaltyState.settings},tops:{tiktok:loyaltyTop('tiktok',limit),twitch:loyaltyTop('twitch',limit),kick:loyaltyTop('kick',limit),youtube:loyaltyTop('youtube',limit)},dailyTops:{kick:loyaltyDailyTop('kick',limit),twitch:loyaltyDailyTop('twitch',limit),tiktok:loyaltyDailyTop('tiktok',limit),youtube:loyaltyDailyTop('youtube',limit)},day:loyaltyDay(),updatedAt:Date.now()}}
async function persistLoyalty(){if(activeUserId)await safeWriteJson(profileFile('loyalty.json'),loyaltyState).catch(()=>{})}
let loyaltySaveTimer=null;
function scheduleLoyaltySave(){clearTimeout(loyaltySaveTimer);loyaltySaveTimer=setTimeout(()=>persistLoyalty(),700)}
function pushLoyalty(){broadcast({type:'loyalty-update',loyalty:publicLoyaltyState(Math.max(10,loyaltyState.settings.topN||5))})}
function ensureLoyaltyUser(platform,user,nickname='',avatar=''){
 const p=loyaltyPlatform(platform),key=loyaltyKey(user||nickname);if(!p||!key)return null;
 const bucket=loyaltyState.users[p]||(loyaltyState.users[p]={});
 const u=bucket[key]||(bucket[key]={id:key,user:key,nickname:String(nickname||user||key).slice(0,80),avatar:String(avatar||''),score:0,firstSeen:Date.now(),lastSeen:0,activeDays:0,lastDay:'',stats:{minutes:0,comments:0,likes:0,shares:0,follows:0,subs:0,gifts:0,support:0,raids:0}});
 if(nickname)u.nickname=String(nickname).slice(0,80);if(avatar)u.avatar=String(avatar);u.stats=u.stats||{};return {p,key,u};
}
function loyaltyAdd(u,points,stat='',amount=1){const pts=Math.max(0,Number(points)||0);u.score=(Number(u.score)||0)+pts;if(stat)u.stats[stat]=(Number(u.stats[stat])||0)+(Number(amount)||0);if(u.daily?.day===loyaltyDay()){u.daily.score=(Number(u.daily.score)||0)+pts;if(stat)u.daily.stats[stat]=(Number(u.daily.stats[stat])||0)+(Number(amount)||0)}return pts}
function estimateActiveTime(u,now){const last=Number(u.lastSeen||0);if(last>0){const mins=Math.min(Number(loyaltyState.settings.activeWindowMinutes||10),Math.max(0,(now-last)/60000));if(mins>=0.35){loyaltyAdd(u,mins*0.6,'minutes',mins)}}u.lastSeen=now}
function recordLoyaltyEvent(evt={}){
 const p=loyaltyPlatform(evt.platform),kind=String(evt.kind||evt.event||'').toLowerCase();
 const rec=ensureLoyaltyUser(p,evt.user||evt.name,evt.nickname||evt.name||evt.user,evt.avatar||'');if(!rec)return null;
 const {key,u}=rec,now=Date.now();const today=loyaltyDay(now);if(u.daily?.day!==today)u.daily={day:today,score:0,stats:{minutes:0,comments:0,shares:0,likes:0,subs:0,follows:0,gifts:0,raids:0,support:0}};estimateActiveTime(u,now);
 const day=loyaltyDay(now);if(u.lastDay!==day){u.lastDay=day;u.activeDays=(Number(u.activeDays)||0)+1;loyaltyAdd(u,10);}
 const runtimeKey=`${p}:${key}`,rt=loyaltyRuntime.get(runtimeKey)||{lastCommentAt:0,lastText:'',lastLikeAt:0};
 let awarded=0;
 if(kind==='chat'||kind==='comment'){
  const text=String(evt.text||'').trim().replace(/\s+/g,' ').toLowerCase();
  const same=text&&text===rt.lastText&&now-rt.lastCommentAt<120000;
  if(text&&!same&&now-rt.lastCommentAt>=18000){awarded+=loyaltyAdd(u,2.5,'comments',1);rt.lastCommentAt=now;rt.lastText=text}
 }else if(kind==='like'){
  const n=Math.max(1,Number(evt.amount??evt.likes??1)||1);u.stats.likes=(Number(u.stats.likes)||0)+n;u.daily.stats.likes=(Number(u.daily.stats.likes)||0)+n;
  // Rendimiento decreciente: 1 tap casi no pesa; una ráfaga grande suma, pero no domina el ranking.
  awarded+=loyaltyAdd(u,Math.min(8,0.28*Math.sqrt(n)), '',0);rt.lastLikeAt=now;
 }else if(kind==='share'){awarded+=loyaltyAdd(u,12,'shares',1)}
 else if(kind==='follow'){awarded+=loyaltyAdd(u,25,'follows',1)}
 else if(kind==='sub'||kind==='subscribe'){awarded+=loyaltyAdd(u,60,'subs',Math.max(1,Number(evt.count)||1))}
 else if(kind==='gift'||kind==='cheer'||kind==='support'){
  const count=Math.max(1,Number(evt.count)||1),value=Math.max(0,Number(evt.value??evt.totalDiamonds??evt.bits??evt.amount??0)||0);
  let pts=value>0?10+Math.min(80,4*Math.sqrt(value)):18+Math.min(50,count*8);
  awarded+=loyaltyAdd(u,pts,'gifts',count);u.stats.support=(Number(u.stats.support)||0)+value;u.daily.stats.support=(Number(u.daily.stats.support)||0)+value;
 }else if(kind==='raid'){
  const viewers=Math.max(0,Number(evt.viewers)||0);awarded+=loyaltyAdd(u,20+Math.min(80,3*Math.sqrt(viewers)),'raids',1)
 }else if(kind==='join'||kind==='presence'){awarded+=0}
 loyaltyRuntime.set(runtimeKey,rt);scheduleLoyaltySave();pushLoyalty();return {platform:p,user:key,awarded,score:u.score};
}


const bridgeRuntime={tiktok:false,twitch:false,kick:false,youtube:false,starvios:false};
let starviosRealEventAt=0;
let starviosLastRealKind='';
let starviosLastRealNameAvailable=false;
const bridgeSignals={
 tiktok:{lastSeenAt:0,lastEventAt:0,lastKind:'',counts:{}},
 twitch:{lastSeenAt:0,lastEventAt:0,lastKind:'',counts:{}},
 kick:{lastSeenAt:0,lastEventAt:0,lastKind:'',counts:{}},
 youtube:{lastSeenAt:0,lastEventAt:0,lastKind:'',counts:{}},
 starvios:{lastSeenAt:0,lastEventAt:0,lastKind:'',counts:{}}
};
function bridgeKey(v=''){const p=String(v||'').toLowerCase();return ['tiktok','twitch','kick','youtube'].includes(p)?p:''}
function noteBridgeSignal(platform,kind,meta={}){
 const p=bridgeKey(platform);if(!p)return;
 const s=bridgeSignals[p],k=String(kind||'signal').toLowerCase(),now=Date.now();
 s.lastSeenAt=now;s.lastKind=k;s.counts[k]=(Number(s.counts[k])||0)+1;
 if(k==='event'||k==='follow'||k==='gift'||k==='sub'||k==='share'||k==='like'||k==='cheer'||k==='raid')s.lastEventAt=now;
 if(meta&&typeof meta==='object')s.lastMeta={...meta,at:now};
}
const twitchFollowerCache=new Map();
const twitchEventHealth={ready:false,active:[],failed:[],lastError:'',updatedAt:0};
const kickEventHealth={subscriptionsReady:false,active:[],failed:[],lastError:'',updatedAt:0,lastWebhookAt:0};
function eventHealthSnapshot(){
 const ps=publicStatus(),now=Date.now();
 const stateFor=(ok,waiting='waiting')=>ok?'ready':waiting;
 const sig=p=>{const x=bridgeSignals[p]||{};return {lastSeenAt:Number(x.lastSeenAt||0),lastEventAt:Number(x.lastEventAt||0),lastKind:x.lastKind||'',counts:{...(x.counts||{})},ageSeconds:x.lastSeenAt?Math.round((now-x.lastSeenAt)/1000):null}};
 const twitchEvents=!ps.twitch?.authenticated?'off':twitchEventHealth.ready?'ready':twitchEventHealth.active.length?'degraded':(twitchCfg?'connecting':'waiting');
 const ttSig=sig('tiktok'),ttEvents=!ps.tiktok?.authenticated?'off':!bridgeRuntime.tiktok?'waiting':ttSig.lastEventAt?'ready':'waiting';
 const kickSig=sig('kick'),kickEvents=!ps.kick?.authenticated?'off':kickEventHealth.lastWebhookAt?'ready':bridgeRuntime.kick?'fallback':kickEventHealth.subscriptionsReady?'degraded':'waiting';
 return {
  tiktok:{account:ps.tiktok?.authenticated?'ready':'off',chat:stateFor(bridgeRuntime.tiktok,ps.tiktok?.authenticated?'waiting':'off'),events:ttEvents,source:'TikTok LIVE connector · FOLLOW + SOCIAL fallback · SUB_NOTIFY',diagnostics:ttSig},
  twitch:{account:ps.twitch?.authenticated?'ready':'off',chat:stateFor(bridgeRuntime.twitch,ps.twitch?.authenticated?'waiting':'off'),events:twitchEvents,source:'Twitch EventSub + IRC',active:[...twitchEventHealth.active],failed:[...twitchEventHealth.failed],lastError:twitchEventHealth.lastError||'',diagnostics:sig('twitch')},
  kick:{account:ps.kick?.authenticated?'ready':'off',chat:stateFor(bridgeRuntime.kick,ps.kick?.authenticated?'waiting':'off'),events:kickEvents,source:'Kick Events API + browser/Pusher realtime fallback',active:[...kickEventHealth.active],failed:[...kickEventHealth.failed],lastError:kickEventHealth.lastError||'',subscriptionsReady:!!kickEventHealth.subscriptionsReady,lastWebhookAt:Number(kickEventHealth.lastWebhookAt||0),webhookDeliveryVerified:!!kickEventHealth.lastWebhookAt,requiresPublicWebhook:true,diagnostics:kickSig},
  youtube:{account:ps.youtube?.authenticated?'ready':'off',
   chat:stateFor(bridgeRuntime.youtube,ps.youtube?.authenticated?'waiting':'off'),
   events:!ps.youtube?.authenticated?'off':!bridgeRuntime.youtube?'waiting':sig('youtube').lastEventAt?'ready':'waiting',
   source:'YouTube Data API v3 · comentarios, Super Chats, Super Stickers y membresías',
   diagnostics:sig('youtube'),viewerSource:String(viewerMeta.youtube?.source||'esperando API')},
  starvios:{account:ps.starvios?.account?'ready':'off',chat:stateFor(bridgeRuntime.starvios,ps.starvios?.account?'waiting':'off'),events:!ps.starvios?.account?'off':starviosRealEventAt?'ready':'waiting',source:'StarVios public chat records + follower totals · verificación de eventos LIVE',lastRealEventAt:starviosRealEventAt,lastRealEventKind:starviosLastRealKind,lastRealNameAvailable:starviosLastRealNameAvailable,diagnostics:sig('starvios')}
 };
}
function pushEventHealth(){broadcast({type:'event-health',eventHealth:eventHealthSnapshot()})}

// ===== TAP TAP TOP =====
// Top 5 por likes reales de TikTok. Se alimenta del mismo evento LIKE que GREÑA Chat,
// por lo que no depende del milestone de 100 usado para la alerta sonora.
const tapTapUsers=new Map();
let tapTapUpdatedAt=0,tapTapSessionRoomId='',tapTapPreviewTimer=null;
function beginTapTapSession(roomId=''){
 const next=String(roomId||'').trim();
 if(!next)return false;
 if(tapTapSessionRoomId===next)return false;
 tapTapSessionRoomId=next;resetTapTap();
 return true;
}
function endTapTapSession(){tapTapSessionRoomId='';return resetTapTap()}
function tapTapKey(v=''){return String(v||'').trim().replace(/^@/,'').toLowerCase().slice(0,100)}
function publicTapTapState(){
 const leaderboard=[...tapTapUsers.values()].sort((a,b)=>(b.likes-a.likes)||(b.updatedAt-a.updatedAt)).slice(0,5).map((x,i)=>({...x,rank:i+1}));
 return {type:'taptap',leaderboard,updatedAt:tapTapUpdatedAt||Date.now(),sessionRoomId:tapTapSessionRoomId};
}
function recordTapTap(evt={}){
 const id=tapTapKey(evt.userId||evt.user||evt.nickname||evt.name);if(!id)return null;
 const n=Math.max(1,Number(evt.amount??evt.likes??1)||1),now=Date.now();
 const old=tapTapUsers.get(id)||{userId:id,name:String(evt.nickname||evt.name||evt.user||id).slice(0,80),avatar:String(evt.avatar||''),likes:0,updatedAt:0};
 old.likes=(Number(old.likes)||0)+n;old.updatedAt=now;if(evt.nickname||evt.name)old.name=String(evt.nickname||evt.name).slice(0,80);if(evt.avatar)old.avatar=String(evt.avatar);
 tapTapUsers.set(id,old);tapTapUpdatedAt=now;const state=publicTapTapState();broadcast(state);return old;
}
function resetTapTap(){tapTapUsers.clear();tapTapUpdatedAt=Date.now();const state=publicTapTapState();broadcast(state);return state}
function tapTapPreviewState(amount=0){const names=['GreñaFan','TapMaster','LunaXF','TeamGreña','JugadorRD'];const leaderboard=names.map((name,i)=>({userId:`preview_${i}`,name,avatar:'',likes:Math.max(1,Number(amount)||((5-i)*137+i*19)),updatedAt:Date.now(),rank:i+1}));return {type:'taptap',leaderboard,updatedAt:Date.now(),preview:true,sessionRoomId:tapTapSessionRoomId}}
const activityHistory=[];
const recentAlerts=new Map();
function accountFromAuth(p){if(p==='youtube')return savedAuth.youtube?.displayName||savedAuth.youtube?.channelId||'';if(p==='tiktok')return savedAuth.tiktok?.username||'';if(p==='twitch')return twitchCfg?.displayName||twitchCfg?.login||savedAuth.twitch?.displayName||savedAuth.twitch?.login||'';if(p==='kick')return savedAuth.kick?.username||savedAuth.kick?.slug||'';if(p==='starvios')return status.starvios?.account||'';return ''}
function publicStatus(){const out={};for(const p of ['tiktok','twitch','kick','youtube']){const raw=status[p]||{};const authenticated=p==='tiktok'?!!(savedAuth.tiktok?.username||savedAuth.tiktok?.sessionId||savedAuth.tiktok?.access_token):p==='twitch'?!!(savedAuth.twitch?.access_token||savedAuth.twitch?.login||savedAuth.twitch?.displayName||twitchCfg?.login):p==='kick'?!!savedAuth.kick?.access_token:p==='youtube'?!!savedAuth.youtube?.channelId:false;const account=raw.account||accountFromAuth(p);const runtimeLabel=raw.label||'No conectado';let label=runtimeLabel;if(authenticated&&!raw.connected){const showTikTokWait=p==='tiktok'&&/reconexi[oó]n|límite temporal|conectando al LIVE|LIVE no disponible/i.test(runtimeLabel);if(!showTikTokWait)label=`${account?account+' · ':''}cuenta vinculada${p==='tiktok'?' · esperando LIVE':' · sesión guardada'}`;}out[p]={...raw,connected:!!raw.connected||authenticated,authenticated,configured:p==='starvios'?!!account:authenticated,runtimeConnected:!!raw.connected,account,label,runtimeLabel,...(p==='starvios'?{live:starviosLive.known?starviosLive.live:null,liveKnown:starviosLive.known}:{})}}return out}
function pushStatus(){broadcast({type:'platform-status',status:publicStatus()})}
function normalizeCounterWidgetSettings(input={}){
 const requestedStyle=String(input.counterStyle||input.style||'');
 const style=['classic','trio','vertical','grena-total'].includes(requestedStyle)?requestedStyle:'classic';
 const raw=String(input.counterCardColor||input.cardColor||'').trim();
 const counterCardColor=/^#[0-9a-fA-F]{6}$/.test(raw)?raw.toLowerCase():'#18232c';
 const edge=(input.counterEdge||input.edge)==='right'?'right':'left';
 const edgeOffset=Math.max(0,Math.min(80,Number(input.counterEdgeOffset??input.edgeOffset)||0));
 return {style,counterCardColor,edge,edgeOffset};
}
function publicCounterSettings(){return normalizeCounterWidgetSettings({counterStyle:autoPrefs.counterStyle,counterCardColor:autoPrefs.counterCardColor,counterEdge:autoPrefs.counterEdge,counterEdgeOffset:autoPrefs.counterEdgeOffset})}
function currentViewers(){return viewerTest.enabled?{tiktok:viewerTest.tiktok,twitch:viewerTest.twitch,kick:viewerTest.kick,youtube:viewers.youtube}:{tiktok:viewers.tiktok,twitch:viewers.twitch,kick:viewers.kick,youtube:viewers.youtube}}
// For OBS widgets, being LINKED is not the same as being LIVE. Ignore zero audience,
// disconnected accounts and explicitly ended directos. The demo counter keeps its test mode.
function activeWidgetPlatforms(){
 const counts=currentViewers(),states=publicStatus();
 return ['tiktok','twitch','kick','youtube'].filter(p=>{
  const n=Number(counts[p]);
  const st=states[p]||{};
  if(!Number.isFinite(n)||n<=0)return false;
  if(viewerTest.enabled&&p!=='youtube')return true;
  // Chat connection state is not evidence of audience size.
  // Require a recent verified audience reading so a stale value expires.
  if(p==='twitch'||p==='youtube'){
   const m=viewerMeta[p],fresh=Number(m?.lastGoodAt||0)>0&&Date.now()-Number(m.lastGoodAt)<90000;
   return st.live!==false&&m?.available!==false&&fresh&&(p==='twitch'?/Twitch Helix/i:/YouTube LIVE/i).test(String(m.source||''));
  }
  return st.live!==false&&(st.authenticated===true||st.runtimeConnected===true||st.live===true);
 });
}

function pushViewers(){const v=currentViewers();broadcast({type:'viewers',viewers:v,activePlatforms:activeWidgetPlatforms(),accounts:Object.fromEntries(['tiktok','kick','twitch','youtube'].map(p=>[p,accountFromAuth(p)])),meta:viewerMeta,total:Object.values(v).reduce((a,n)=>a+(Number(n)||0),0),testMode:viewerTest.enabled,updatedAt:Date.now()})}
function tiktokViewerSourceFamily(source=''){
 const x=String(source||'').toLowerCase();
 if(x.includes('room_user')||x.includes('room user')||x.includes('live fallback'))return 'roomUser';
 if(x.includes('room/info'))return 'roomInfo';
 if(x.includes('conexión inicial')||x.includes('conexion inicial'))return 'initial';
 if(x.includes('bridge'))return 'bridge';
 return 'other';
}
function acceptTikTokViewerJump(n,source,meta,now){
 const prev=Math.max(0,Number(viewers.tiktok)||0);
 // Solo vigilamos saltos GRANDES hacia arriba. Las bajadas reales deben verse de inmediato.
 if(prev<=0||n<=prev){meta.spikeValue=0;meta.spikeHits=0;meta.spikeAt=0;meta.spikeSources=[];return true}
 const gap=n-prev,ratio=n/Math.max(1,prev);
 if(gap<120||ratio<3.5){meta.spikeValue=0;meta.spikeHits=0;meta.spikeAt=0;meta.spikeSources=[];return true}
 const tolerance=Math.max(10,Math.round(n*0.08));
 const same=Math.abs(Number(meta.spikeValue||0)-n)<=tolerance&&now-Number(meta.spikeAt||0)<30000;
 const family=tiktokViewerSourceFamily(source);
 if(!same){meta.spikeValue=n;meta.spikeHits=1;meta.spikeAt=now;meta.spikeSources=[family]}
 else{meta.spikeHits=(Number(meta.spikeHits)||0)+1;if(!Array.isArray(meta.spikeSources))meta.spikeSources=[];if(!meta.spikeSources.includes(family))meta.spikeSources.push(family)}
 // Un salto enorme se acepta si ROOM_USER y room/info coinciden, o si persiste durante varios ciclos.
 const confirmed=meta.spikeSources.includes('roomUser')&&meta.spikeSources.includes('roomInfo');
 const persistent=(Number(meta.spikeHits)||0)>=4&&now-Number(meta.spikeAt||0)>=20000;
 if(confirmed||persistent){meta.spikeValue=0;meta.spikeHits=0;meta.spikeAt=0;meta.spikeSources=[];return true}
 meta.source=`${source} · pico ${n} descartado provisionalmente`;
 return false;
}
function setViewers(platform,count,source='live'){
 const raw=Number(count);if(!Number.isFinite(raw)||!viewerMeta[platform])return false;
 const n=Math.max(0,Math.trunc(raw)),meta=viewerMeta[platform],now=Date.now();
 const previousAvailability=platform==='starvios'?meta.available:undefined;
 if(platform==='starvios')meta.available=!/desconect|disconnect|unavailable/i.test(source);
 const forceZero=/offline|desconect|disconnect|reset|apagado|stopped|stream_end/i.test(String(source||''));
 // Las lecturas antiguas (incluido un 0 por API) no pueden sobrescribir el
 // contador actual del sitio de Kick. Desconexiones reales y fin de LIVE sí reinician.
 const kickReset=platform==='kick'&&/livestream\.status\.updated|desconectado por bridge|desconectado contador|reset/i.test(String(source||''));
 if(kickReset)kickViewerStabilizer.reset();
 if(platform==='kick'&&!kickReset&&!kickViewerStabilizer.shouldAccept({count:n,source,current:viewers.kick,now})){
   meta.source=`${source} · lectura de respaldo ignorada (contador de Kick más reciente)`;
   return false;
 }
 // TikTok/Kick a veces entregan un 0 transitorio entre dos cifras reales. No borramos
 // un dato sano por un único paquete vacío; exigimos tres ceros separados salvo offline real.
 if(n===0&&!forceZero&&(platform==='tiktok'||platform==='kick')&&viewers[platform]>0&&now-Number(meta.lastGoodAt||0)<30000){
   if(now-Number(meta.lastZeroAt||0)>=3000)meta.zeroHits=(Number(meta.zeroHits)||0)+1;
   meta.lastZeroAt=now;meta.source=`${source} · 0 pendiente (${meta.zeroHits||1}/3)`;
   if((meta.zeroHits||0)<3)return false;
 }
 // TikTok puede mezclar contadores acumulados con viewers actuales. Un salto absurdo no
 // llega al overlay hasta ser confirmado por las dos fuentes reales o mantenerse estable.
 if(platform==='tiktok'&&n>0&&!acceptTikTokViewerJump(n,source,meta,now))return false;
 if(n>0){meta.lastGood=n;meta.lastGoodAt=now;meta.zeroHits=0;meta.lastZeroAt=0}
 if(platform==='youtube'||platform==='twitch')meta.available=true;
 else if(forceZero){meta.zeroHits=0;meta.lastZeroAt=now;meta.spikeValue=0;meta.spikeHits=0;meta.spikeAt=0;meta.spikeSources=[]}
 meta.source=source;
 if(viewers[platform]!==n){viewers[platform]=n;pushViewers()}
 else if(['youtube','twitch'].includes(platform)||platform==='starvios'&&previousAvailability!==meta.available)pushViewers();
 return true;
}
function readTikTokViewerCount(d,{roomUser=false}={}){
 // Solo usamos campos que significan espectadores ACTUALES. totalUser/memberCount son
 // acumulados/auxiliares en ciertos payloads y provocaban saltos falsos (ej. 20 -> 700 -> 20).
 const candidates=[
  d?.viewerCount,d?.viewer_count,d?.userCount,d?.user_count,
  d?.stats?.viewerCount,d?.stats?.viewer_count,d?.stats?.userCount,d?.stats?.user_count,
  d?.roomInfo?.viewerCount,d?.roomInfo?.viewer_count,d?.roomInfo?.userCount,d?.roomInfo?.user_count,
  d?.roomInfo?.data?.viewerCount,d?.roomInfo?.data?.viewer_count,d?.roomInfo?.data?.userCount,d?.roomInfo?.data?.user_count,
  d?.data?.viewerCount,d?.data?.viewer_count,d?.data?.userCount,d?.data?.user_count,
  d?.data?.stats?.viewerCount,d?.data?.stats?.viewer_count,d?.data?.stats?.userCount,d?.data?.stats?.user_count,
  d?.data?.room?.viewerCount,d?.data?.room?.viewer_count,d?.data?.room?.userCount,d?.data?.room?.user_count,
  d?.liveRoomStats?.viewerCount,d?.liveRoomStats?.viewer_count,d?.liveRoomStats?.userCount,d?.liveRoomStats?.user_count,
  d?.live_room_stats?.viewerCount,d?.live_room_stats?.viewer_count,d?.live_room_stats?.userCount,d?.live_room_stats?.user_count,
  d?.data?.liveRoomStats?.viewerCount,d?.data?.liveRoomStats?.viewer_count,d?.data?.liveRoomStats?.userCount,d?.data?.liveRoomStats?.user_count,
  d?.data?.live_room_stats?.viewerCount,d?.data?.live_room_stats?.viewer_count,d?.data?.live_room_stats?.userCount,d?.data?.live_room_stats?.user_count,
  // tiktok-live-connector 2.5/proto v3 llama `total` al campo #3 que en v2 era viewerCount.
  ...(roomUser?[d?.total]:[])
 ];
 let sawExplicitZero=false;
 for(const v of candidates){
  if(v===null||v===undefined||v===''||typeof v==='boolean')continue;
  const n=Number(v);if(!Number.isFinite(n)||n<0)continue;
  if(n>0)return Math.trunc(n);
  if(n===0)sawExplicitZero=true;
 }
 return sawExplicitZero?0:null;
}
function setTikTokViewersFromEvent(d,source='TikTok ROOM_USER'){const n=readTikTokViewerCount(d,{roomUser:true});if(n!==null){counterTikTokLastSignalAt=Date.now();counterTikTokPollFailures=0;setViewers('tiktok',n,source);return true}return false}
function tiktokDedicatedCounterHealthy(){
 const c=counterTikTok;if(!c)return false;
 try{if(c.isConnected===true)return true}catch{}
 const last=Number(counterTikTokLastSignalAt||0);
 return !!last&&Date.now()-last<30000;
}
function clearTikTokBridgeDisconnectGrace(){
 if(tiktokBridgeDisconnectGraceTimer)clearTimeout(tiktokBridgeDisconnectGraceTimer);
 tiktokBridgeDisconnectGraceTimer=null;
}
function scheduleTikTokBridgeDisconnectGrace(account=''){
 if(tiktokBridgeDisconnectGraceTimer)return;
 tiktokBridgeDisconnectGraceTimer=setTimeout(()=>{
  tiktokBridgeDisconnectGraceTimer=null;
  if(bridgeRuntime.tiktok||tiktokDedicatedCounterHealthy()||tiktok)return;
  setViewers('tiktok',0,'TikTok chat desconectado confirmado');
  const who=String(account||accountFromAuth('tiktok')||'').trim();
  setStatus('tiktok',false,`${who?`@${who.replace(/^@/,'')} · `:''}chat desconectado`,who);
 },15000);
 tiktokBridgeDisconnectGraceTimer.unref?.();
}
function clearTikTokCounterTimers(){
 if(counterTikTokPollTimer)clearInterval(counterTikTokPollTimer);counterTikTokPollTimer=null;
 if(counterTikTokReconnectTimer)clearTimeout(counterTikTokReconnectTimer);counterTikTokReconnectTimer=null;
}
async function refreshCounterTikTok(c=counterTikTok,source='TikTok room/info'){
 if(!c||counterTikTok!==c||counterTikTokPollBusy)return false;
 counterTikTokPollBusy=true;
 try{
  const info=await c.fetchRoomInfo();
  if(counterTikTok!==c)return false;
  const n=readTikTokViewerCount(info);
  if(n===null){viewerMeta.tiktok.source=`${source} · respuesta sin viewer count`;return false}
  counterTikTokLastSignalAt=Date.now();counterTikTokPollFailures=0;
  setViewers('tiktok',n,source);return true;
 }finally{counterTikTokPollBusy=false}
}
function scheduleTikTokCounterReconnect(username=''){
 if(counterTikTokReconnectTimer||!autoPrefs.enabled||!autoPrefs.counterTikTokEnabled||!autoPrefs.counterTikTok)return;
 counterTikTokReconnectTimer=setTimeout(async()=>{
  counterTikTokReconnectTimer=null;
  if(counterTikTok||counterTikTokConnecting||!autoPrefs.counterTikTokEnabled)return;
  try{await connectCounterTikTok(autoPrefs.counterTikTok||username)}catch(e){viewerMeta.tiktok.source='reconexión pendiente';console.warn('Reconexión contador TikTok:',e?.message||e)}
 },2500);
 counterTikTokReconnectTimer.unref?.();
}
function restartTikTokCounterIfStuck(c,username='',reason='sin datos'){
 if(!c||counterTikTok!==c)return false;
 const silence=Date.now()-Number(counterTikTokLastSignalAt||0);
 // No reiniciar por un fallo aislado. Tres fallos de room/info o ~24 s sin una sola
 // cifra válida indican una conexión zombi aunque TikTok no haya emitido disconnected.
 if(counterTikTokPollFailures<3&&counterTikTokLastSignalAt&&silence<24000)return false;
 counterTikTok=null;
 if(counterTikTokPollTimer){clearInterval(counterTikTokPollTimer);counterTikTokPollTimer=null}
 viewerMeta.tiktok.source=`contador atascado · ${reason} · reconectando`;
 try{c.disconnect()}catch{}
 scheduleTikTokCounterReconnect(username);
 return true;
}
function setStatus(p,connected,label,account){status[p]={...(status[p]||{}),connected:!!connected,label:String(label|| (connected?'Conectado':'No conectado')),...(account?{account}: {})};pushStatus()}
const INTERNAL_BRIDGE_KEY=BRIDGE_TOKEN;
function internalBridgeAllowed(req){return String(req.headers['x-grena-internal']||'')===INTERNAL_BRIDGE_KEY}
function requireInternalBridge(req,res){if(internalBridgeAllowed(req))return true;json(res,403,{ok:false,error:'Forbidden'});return false}
const SOUND_PROFILE_VERSION=3;
const LEGACY_DEFAULT_ALERT_SOUNDS={follow:'/assets/sounds/follow.wav',sub:'/assets/sounds/sub.wav',gift:'/assets/sounds/gift.wav',cheer:'/assets/sounds/cheer.wav',share:'/assets/sounds/share.wav',raid:'/assets/sounds/raid.wav',like:'/assets/sounds/like.wav',superchat:'/assets/sounds/superchat.wav',supersticker:'/assets/sounds/supersticker.wav',membergift:'/assets/sounds/membergift.wav'};
const DEFAULT_ALERT_SOUNDS={follow:'/assets/sounds/follow-grena.mp3',sub:'/assets/sounds/gift-bits-v2.mp3',gift:'/assets/sounds/gift-bits-v2.mp3',cheer:'/assets/sounds/gift-bits-v2.mp3',share:'/assets/sounds/share-grena.mp3',raid:'/assets/sounds/gift-bits-v2.mp3',like:'/assets/sounds/like-grena.mp3',superchat:'/assets/sounds/gift-bits-v2.mp3',supersticker:'/assets/sounds/gift-bits-v2.mp3',membergift:'/assets/sounds/gift-bits-v2.mp3'};
function resolveAlertSound(savedPreset,event){const raw=typeof savedPreset?.sound==='string'?savedPreset.sound.trim():'';const needsProfileMigration=Number(savedPreset?.soundProfileVersion||0)<SOUND_PROFILE_VERSION;const wasDefault=needsProfileMigration||!raw||savedPreset?.soundName==='Predeterminado'||raw===LEGACY_DEFAULT_ALERT_SOUNDS[event]||raw===DEFAULT_ALERT_SOUNDS[event]||raw==='/assets/sounds/gift-bits-grena.mp3';return wasDefault?(DEFAULT_ALERT_SOUNDS[event]||DEFAULT_ALERT_SOUNDS.follow):raw;}
function eventLabel(event){return ({follow:'Nuevo seguidor',sub:'Suscripción',gift:'Regalo',cheer:'Bits',share:'Compartió el LIVE',raid:'Raid',like:'Likes'})[event]||'Evento'}
let alertSoundProfilesMigrated=false;
for(const [ev,preset] of Object.entries(savedAlertDesigns||{})){
 if(Number(preset?.soundProfileVersion||0)<SOUND_PROFILE_VERSION){
  savedAlertDesigns[ev]={...preset,sound:DEFAULT_ALERT_SOUNDS[ev]||DEFAULT_ALERT_SOUNDS.follow,soundName:'Predeterminado',soundProfileVersion:SOUND_PROFILE_VERSION};
  alertSoundProfilesMigrated=true;
 }
}
if(alertSoundProfilesMigrated)await safeWriteJson(stateFile('alert-designs.json',LEGACY_ALERTS_FILE),savedAlertDesigns).catch(()=>{});

function extractFirstMediaUrl(value,depth=0,seen=new Set()){
 if(!value||depth>5)return '';
 if(typeof value==='string')return /^(https?:\/\/|data:image\/)/i.test(value)?value:'';
 if(typeof value!=='object')return '';
 if(seen.has(value))return '';
 seen.add(value);
 if(Array.isArray(value)){
  for(const item of value){const url=extractFirstMediaUrl(item,depth+1,seen);if(url)return url}
  return '';
 }
 const priority=['url','urlList','url_list','uri','imageUrl','image_url','pictureUrl','picture_url','iconUrl','icon_url','src'];
 for(const key of priority){if(key in value){const url=extractFirstMediaUrl(value[key],depth+1,seen);if(url)return url}}
 for(const [key,val] of Object.entries(value)){
  if(/(gift|image|img|icon|picture|thumbnail)/i.test(key)){
   const url=extractFirstMediaUrl(val,depth+1,seen);if(url)return url;
  }
 }
 return '';
}
function extractTikTokGiftImage(d={}){
 const candidates=[
  d?.giftPictureUrl,d?.giftPictureUrlNoWebp,d?.giftPicture,
  d?.giftImage,d?.giftIcon,d?.giftDetails?.giftPictureUrl,
  d?.giftDetails?.giftPictureUrlNoWebp,d?.giftDetails?.giftPicture,
  d?.giftDetails?.giftImage,d?.giftDetails?.giftIcon,d?.giftDetails?.image,
  d?.giftDetails?.icon,d?.gift?.giftPicture,d?.gift?.giftImage,
  d?.gift?.image,d?.gift?.icon,d?.gift?.previewImage,d?.gift?.giftLabelIcon,
  d?.giftInfo,d?.giftDetails,d?.extendedGiftInfo,
  d?.extendedGiftInfo?.image,d?.extendedGiftInfo?.giftImage,d?.extendedGiftInfo?.icon
 ];
 for(const candidate of candidates){const url=extractFirstMediaUrl(candidate);if(url)return url}
 return '';
}
function extractAnimatedMediaUrl(value,depth=0,seen=new Set(),hint=''){
 if(!value||depth>6)return '';
 if(typeof value==='string'){
  if(!/^(https?:\/\/|data:image\/)/i.test(value))return '';
  return (/\.gif(?:$|\?)/i.test(value)||/(animat|effect|motion|webm|lottie)/i.test(hint))?value:'';
 }
 if(typeof value!=='object'||seen.has(value))return '';
 seen.add(value);
 if(Array.isArray(value)){for(const v of value){const u=extractAnimatedMediaUrl(v,depth+1,seen,hint);if(u)return u}return ''}
 const priority=['animatedImage','animated_image','animationUrl','animation_url','gifUrl','gif_url','webmUrl','webm_url','effectUrl','effect_url','animation','effect'];
 for(const key of priority){if(key in value){const u=extractAnimatedMediaUrl(value[key],depth+1,seen,key);if(u)return u}}
 for(const [key,val] of Object.entries(value)){if(/(animat|effect|gif|motion|webm|lottie)/i.test(key)){const u=extractAnimatedMediaUrl(val,depth+1,seen,key);if(u)return u}}
 return '';
}
function extractTikTokGiftAnimatedImage(d={}){return extractAnimatedMediaUrl(d)||extractAnimatedMediaUrl(d?.giftDetails)||extractAnimatedMediaUrl(d?.gift)||extractAnimatedMediaUrl(d?.extendedGiftInfo)||''}
function normalizeTikTokGift(d={},connection=tiktok){
 const giftId=String(d?.giftId||d?.giftDetails?.giftId||d?.gift?.id||d?.extendedGiftInfo?.id||'');
 const cached=Array.isArray(connection?.availableGifts)?connection.availableGifts.find(g=>String(g?.id??g?.giftId??'')===giftId):null;
 const ext=d?.extendedGiftInfo||cached||{};
 const giftNameOriginal=String(d?.giftDetails?.giftName||d?.giftName||d?.gift?.name||d?.gift?.describe||ext?.giftName||ext?.name||ext?.displayName||'Regalo de TikTok').trim();
 const giftName=tiktokGiftSpanishName(giftNameOriginal);
 const count=Math.max(1,Number(d?.repeatCount||d?.repeat_count||1)||1);
 const unitDiamonds=Math.max(0,Number(d?.giftDetails?.diamondCount??d?.diamondCount??d?.gift?.diamondCount??ext?.diamondCount??ext?.diamond_count??ext?.cost??ext?.price??0)||0);
 const giftImage=extractTikTokGiftImage({...d,extendedGiftInfo:ext});
 const giftAnimatedImage=extractTikTokGiftAnimatedImage({...d,extendedGiftInfo:ext});
 return {giftId,giftName,giftNameOriginal,count,unitDiamonds,totalDiamonds:unitDiamonds*count,giftImage,giftAnimatedImage};
}
function absoluteGiftUrl(v){const raw=String(v||'').trim();if(!raw)return '';if(/^https?:\/\//i.test(raw)||/^data:image\//i.test(raw))return raw;return raw.startsWith('/')?TIKTOK_GIFT_IMAGE_BASE+raw:''}
function sourceIsFresh(key){return Date.now()-Number(giftCatalogCache.sources?.[key]?.updatedAt||0)<GIFT_CATALOG_REFRESH_MS}
async function refreshTikTokGiftCatalog(force=false){
 if(!force&&sourceIsFresh('tiktok')&&giftCatalogCache.items.filter(x=>x.platform==='TikTok'&&x.region==='DO').length>100)return {ok:true,cached:true,count:giftCatalogCache.items.filter(x=>x.platform==='TikTok'&&x.region==='DO').length};
 const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),12000);
 try{
  const r=await fetch(TIKTOK_GIFT_SOURCE_URL,{headers:{'User-Agent':'GRENA-LIVE/4.0 Gift Catalog','Accept':'application/json'},signal:ac.signal,cache:'no-store'});if(!r.ok)throw Error(`TikTok catálogo HTTP ${r.status}`);
  const data=await r.json();const gifts=Array.isArray(data?.gifts)?data.gifts:[];const rows=gifts.filter(g=>Array.isArray(g?.regions)&&g.regions.includes('DO')).map(g=>normalizeCatalogItem({platform:'TikTok',id:`beet:${g.slug||giftTextKey(g.name).replace(/[^a-z0-9]+/g,'-')}`,name:g.name,nameEs:tiktokGiftSpanishName(g.name),category:'gift',giftKind:'tiktok-gift',amount:g.coins,unit:'coins',image:absoluteGiftUrl(g.image_url),animatedImage:'',source:'BeetGames',region:'DO',updatedAt:Date.now(),meta:{slug:g.slug||'',pageUrl:g.page_url?absoluteGiftUrl(g.page_url):'',sourceUpdatedAt:g.updated_at||''}}));
  giftCatalogCache.items=giftCatalogCache.items.filter(x=>!(x.platform==='TikTok'&&x.region==='DO'&&(x.source==='BeetGames'||x.source==='GREÑA fallback')));
  giftCatalogCache.items.push(...rows);giftCatalogCache.sources.tiktok={updatedAt:Date.now(),sourceUpdatedAt:data?.updated_at||'',source:TIKTOK_GIFT_SOURCE_URL,count:rows.length,error:''};scheduleGiftCatalogSave();return {ok:true,cached:false,count:rows.length};
 }finally{clearTimeout(timer)}
}
function twitchCheermoteImage(tier={},format='static'){
 const imgs=tier?.images||{};const theme=imgs.dark||imgs.light||{};const fmt=theme[format]||theme.static||{};return String(fmt['4']||fmt['3']||fmt['2']||fmt['1.5']||fmt['1']||'')
}
async function refreshTwitchGiftCatalog(force=false){
 if(!twitchCfg?.token){giftCatalogCache.sources.twitch={...(giftCatalogCache.sources.twitch||{}),updatedAt:Number(giftCatalogCache.sources.twitch?.updatedAt||0),source:'Twitch Helix',error:'Conecta Twitch para cargar Cheermotes oficiales.'};return {ok:false,count:giftCatalogCache.items.filter(x=>x.platform==='Twitch').length,error:giftCatalogCache.sources.twitch.error}}
 if(!force&&sourceIsFresh('twitch')&&giftCatalogCache.items.some(x=>x.platform==='Twitch'&&x.source==='Twitch Helix'&&x.image))return {ok:true,cached:true,count:giftCatalogCache.items.filter(x=>x.platform==='Twitch').length};
 let d;try{d=await twitchHelix(`/bits/cheermotes?broadcaster_id=${encodeURIComponent(twitchCfg.userId)}`,twitchCfg)}catch{d=await twitchHelix('/bits/cheermotes',twitchCfg)}
 const rows=[];for(const c of d.data||[]){for(const tier of c.tiers||[]){const amount=Math.max(0,Number(tier.min_bits||tier.id||0)||0);rows.push(normalizeCatalogItem({platform:'Twitch',id:`cheermote:${c.prefix}:${tier.id||amount}`,name:`${c.prefix} ${amount.toLocaleString('en-US')} Bits`,nameEs:`${amount.toLocaleString('es-DO')} Bits · ${c.prefix}`,category:'bits',giftKind:'bits',amount,unit:'bits',image:twitchCheermoteImage(tier,'static'),animatedImage:twitchCheermoteImage(tier,'animated'),source:'Twitch Helix',updatedAt:Date.now(),meta:{prefix:c.prefix||'Cheer',tier:String(tier.id||amount),type:c.type||'',color:tier.color||'',lastUpdated:c.last_updated||''}}))}}
 giftCatalogCache.items=giftCatalogCache.items.filter(x=>!(x.platform==='Twitch'&&x.source==='Twitch Helix'));giftCatalogCache.items.push(...rows);giftCatalogCache.sources.twitch={updatedAt:Date.now(),source:'Twitch Helix',count:rows.length,error:''};scheduleGiftCatalogSave();return {ok:true,cached:false,count:rows.length};
}
function catalogMatch(platform,{id='',name='',amount=0,event='gift'}={}){
 const p=catalogPlatform(platform),n=giftTextKey(name),num=Math.max(0,Number(amount)||0),items=giftCatalogCache.items.filter(x=>x.platform===p);
 // Prefer the real gift ID; translated names and amounts are not guaranteed unique.
 const giftId=String(id||'').trim();
 if(giftId){const exactId=items.find(x=>x.id===giftId||x.id==='live:'+giftId||String(x.meta?.liveGiftId||'')===giftId);if(exactId)return exactId}
 if(n){const exact=items.find(x=>giftTextKey(x.name)===n||giftTextKey(x.nameEs)===n);if(exact)return exact}
 if(p==='Twitch'&&event==='cheer'&&num>0){return items.filter(x=>x.giftKind==='bits'&&Number(x.amount)<=num).sort((a,b)=>Number(b.amount)-Number(a.amount))[0]||null}
 if(p==='Kick'&&num>0){return items.find(x=>x.giftKind==='kicks'&&Number(x.amount)===num)||null}
 return null;
}
function rememberObservedCatalogGift(platform,event,extra={}){
 if(event!=='gift'&&event!=='cheer')return;const p=catalogPlatform(platform);if(p==='Starvios')return;const amount=p==='Twitch'?Number(extra.bits||0):p==='Kick'?Number(extra.amount||0):Number(extra.unitDiamonds||0);const name=String(extra.giftNameOriginal||extra.giftName||(event==='cheer'?'Bits':'Regalo')).trim();let hit=catalogMatch(p,{id:extra.giftId,name,amount,event});
 if(p==='Kick'&&name&&!/^\d[\d,.]*\s*KICKs?$/i.test(name)&&hit?.id?.startsWith('kicks:'))hit=null;
 const liveId=extra.giftId?`live:${extra.giftId}`:(p==='Kick'&&name?`live:${giftTextKey(name).replace(/[^a-z0-9]+/g,'-')}:${amount}`:'');
 const raw={platform:p,id:hit?.id||liveId,name:hit?.name||name,nameEs:p==='TikTok'?tiktokGiftSpanishName(name):(hit?.nameEs||name),category:event==='cheer'?'bits':'gift',giftKind:extra.giftKind||hit?.giftKind||'',amount:hit?.amount||amount,unit:hit?.unit||(p==='Twitch'?'bits':p==='Kick'?'KICKs':'diamonds'),image:extra.giftImage||hit?.image||'',animatedImage:extra.giftAnimatedImage||extra.animatedImage||hit?.animatedImage||'',source:hit?.source||'LIVE observado',region:hit?.region||'',observed:true,updatedAt:Date.now(),meta:{...(hit?.meta||{}),liveGiftId:extra.giftId||'',lastSeenAt:Date.now()}};
 upsertCatalogItem(raw,{preferName:true});
}
function enrichAlertMedia(platform,event,extra={}){
 if(String(platform).toLowerCase()==='youtube'){
  const kind=String(extra.eventKind||extra.giftKind||'').toLowerCase();
  const known=['superchat','supersticker','membership','membershipgift','membermilestone','membershipreceived'];
  if(known.includes(kind)){
   const labels={superchat:'Super Chat',supersticker:'Super Sticker',membership:'Nueva membresía',membershipgift:'Membresías regaladas',membermilestone:'Hito de membresía',membershipreceived:'Membresía recibida'};
   extra={...extra,giftImage:extra.giftImage||'/assets/youtube-events/'+kind+'.svg',giftKind:kind,giftName:labels[kind]};
  }
 }
 const p=catalogPlatform(platform),amount=p==='Twitch'?Number(extra.bits||0):p==='Kick'?Number(extra.amount||0):Number(extra.unitDiamonds||0),name=String(extra.giftNameOriginal||extra.giftName||'');const hit=catalogMatch(p,{id:extra.giftId,name,amount,event});if(!hit)return extra;
 const out={...extra};if(!out.giftImage&&hit.image)out.giftImage=hit.image;if(!out.giftAnimatedImage&&hit.animatedImage)out.giftAnimatedImage=hit.animatedImage;if(p==='TikTok'&&hit.nameEs){out.giftNameOriginal=out.giftNameOriginal||out.giftName||hit.name;out.giftName=hit.nameEs}return out;
}
function publicGiftCatalog({platform='',q='',animatedOnly=false}={}){
 const pf=catalogPlatform(platform),query=giftTextKey(q);let items=giftCatalogCache.items.slice();if(platform)items=items.filter(x=>x.platform===pf);if(query)items=items.filter(x=>[x.name,x.nameEs,x.unit,x.giftKind].some(v=>giftTextKey(v).includes(query)));if(animatedOnly)items=items.filter(x=>x.animatedImage);items.sort((a,b)=>a.platform.localeCompare(b.platform)||Number(a.amount)-Number(b.amount)||a.nameEs.localeCompare(b.nameEs,'es'));
 const stats={total:items.length,tiktok:items.filter(x=>x.platform==='TikTok').length,twitch:items.filter(x=>x.platform==='Twitch').length,kick:items.filter(x=>x.platform==='Kick').length,youtube:items.filter(x=>x.platform==='YouTube').length,starvios:items.filter(x=>x.platform==='Starvios').length,animated:items.filter(x=>x.animatedImage).length,observed:items.filter(x=>x.observed).length};return {version:1,updatedAt:giftCatalogCache.updatedAt,sources:giftCatalogCache.sources,stats,items};
}
function rememberActivity(a){activityHistory.unshift(a);if(activityHistory.length>120)activityHistory.length=120}
const LEGACY_FOLLOWER_GOALS_FILE=path.join(DATA_DIR,'follower-goals.json');
function followerGoalsFile(userId=activeUserId){return userId?profileFile('follower-goals.json',userId):LEGACY_FOLLOWER_GOALS_FILE}
function freshFollowerGoals(){return {settings:{tiktok:{start:0,goal:100,show:true},twitch:{start:0,goal:10,show:true},kick:{start:0,goal:10,show:true},starvios:{start:0,goal:50,show:true}},gained:{tiktok:0,twitch:0,kick:0,starvios:0}}}
let followerGoals=freshFollowerGoals();
async function loadFollowerGoalsForProfile(){
 let fg=activeUserId?await readJson(followerGoalsFile(),null):(!CLOUD_MODE?await readJson(LEGACY_FOLLOWER_GOALS_FILE,null):null);
 // Migrar únicamente si existe UN SOLO usuario: nunca atribuir datos globales al usuario incorrecto.
 if(!fg&&activeUserId&&usersStore.users.length===1){
   fg=await readJson(LEGACY_FOLLOWER_GOALS_FILE,null);
   if(fg)await safeWriteJson(followerGoalsFile(),fg);
 }
 const defaults=freshFollowerGoals();
 followerGoals={settings:{...defaults.settings,...(fg?.settings||{})},gained:{...defaults.gained,...(fg?.gained||{})}};
}
await loadFollowerGoalsForProfile();
function publicFollowerGoals(){return {settings:followerGoals.settings,gained:followerGoals.gained}}
async function persistFollowerGoals(){if(activeUserId||!CLOUD_MODE)await safeWriteJson(followerGoalsFile(),followerGoals).catch(()=>{})}
function followerGoalFollow(platform,amount=1){const p=String(platform||'').toLowerCase();if(!(p in followerGoals.gained))return;const n=Math.max(1,Math.min(25,Math.trunc(Number(amount)||1)));followerGoals.gained[p]=Math.max(0,Number(followerGoals.gained[p]||0))+n;persistFollowerGoals();broadcast({type:'follower-goals',state:publicFollowerGoals()})}
function alert(platform,event,name,message='',extra={}){
 extra=enrichAlertMedia(platform,event,extra);
 rememberObservedCatalogGift(platform,event,extra);
 const savedPreset=savedAlertDesigns[event]||{};
 const resolvedSound=resolveAlertSound(savedPreset,event);
 const preset={soundEnabled:true,...savedPreset,sound:resolvedSound,soundName:(resolvedSound===(DEFAULT_ALERT_SOUNDS[event]||DEFAULT_ALERT_SOUNDS.follow))?'Predeterminado':(savedPreset.soundName||'Personalizado'),soundProfileVersion:SOUND_PROFILE_VERSION};
 const thanks=preset.message||({follow:'¡Gracias por seguirme!',sub:'¡Gracias por suscribirte!',gift:'¡Gracias por el regalo!',cheer:'¡Gracias por los Bits!',share:'¡Gracias por compartir!',raid:'¡Gracias por la raid!',like:'¡Gracias por el apoyo!'})[event]||'¡Gracias por el apoyo!';
 let action=message||({follow:'te siguió',sub:'se suscribió',gift:'envió un regalo',cheer:'envió Bits',share:'compartió el LIVE',raid:'hizo una raid',like:'apoyó el LIVE'})[event]||'apoyó el stream';
 const count=Math.max(1,Number(extra.count||1)||1),unitDiamonds=Math.max(0,Number(extra.unitDiamonds??extra.diamondCount??0)||0),totalDiamonds=Math.max(0,Number(extra.totalDiamonds||0)||unitDiamonds*count);
 if(event==='gift'&&extra.giftName){
  if(platform==='TikTok')action=`envió ${extra.giftName}${count>1?' × '+count:''}${totalDiamonds>0?' · '+totalDiamonds.toLocaleString('es-DO')+' diamantes':''}`;
  else if(platform==='Twitch'&&extra.giftKind==='subscription')action=`regaló ${count} ${count===1?'suscripción':'suscripciones'}${extra.tier?' · '+extra.tier:''}${extra.recipient?' · para '+extra.recipient:''}`;
  else if(platform==='Kick'&&extra.giftKind==='kicks')action=`envió ${extra.giftName}${Number(extra.amount)>0?' · '+Number(extra.amount).toLocaleString('es-DO')+' KICKs':''}`;
  else if(!message)action=`envió ${extra.giftName}${count>1?' × '+count:''}`;
 }
 if(event==='cheer'&&Number(extra.bits)>0)action=`envió ${Number(extra.bits).toLocaleString('es-DO')} Bits`;
 const a={...preset,platform,event,eventLabel:eventLabel(event),name:name||'Usuario',message:thanks,action,...extra,count,unitDiamonds,totalDiamonds,alertStyle:(extra.alertStyle||autoPrefs.alertStyle||'classic'),receivedAt:Date.now()};
 a.summary=`${platform} · ${a.name} ${action}`;
 const eventIdentity=String(extra.bridgeEventId||extra.eventId||extra.messageId||extra.msgId||extra.transactionId||extra.notificationId||'').trim();
 const coarseKey=[platform,event,String(a.name).toLowerCase(),extra.giftName||'',count,extra.bits||'',action.replace(/\d+/g,'#')].join('|');
 const key=eventIdentity?`id|${platform}|${event}|${eventIdentity}`:`coarse|${coarseKey}`;
 const now=Date.now(),last=recentAlerts.get(key)||0;
 // Los regalos legítimos pueden ser idénticos y llegar en menos de 1.8 s. Solo se deduplican por ID real;
 // para follow/sub/share/raid conservamos una ventana corta cuando la plataforma no entrega ID.
 const coarseWindow=event==='gift'||event==='cheer'?0:1800;if(last&&(eventIdentity?now-last<2*60*1000:coarseWindow&&now-last<coarseWindow))return;
 recentAlerts.set(key,now);for(const [k,t] of recentAlerts)if(now-t>2*60*1000)recentAlerts.delete(k);
 noteBridgeSignal(platform,event,{name:a.name,event,source:extra.tiktokSource||extra.kickEvent||extra.source||'alert'});pushEventHealth();
 rememberActivity(a);
 if(['TikTok','Twitch','Kick','YouTube'].includes(platform)&&event!=='like'&&!['GREÑA_FAN','USUARIO_PRUEBA'].includes(String(a.name||'').toUpperCase()))recordLoyaltyEvent({platform,kind:event,user:a.name,nickname:a.name,avatar:a.avatar||'',count:a.count,totalDiamonds:a.totalDiamonds,bits:a.bits,amount:a.amount,viewers:a.viewers});
 if(event==='follow')followerGoalFollow(platform,platform==='Starvios'?extra.count:1);
 const custom=findCustomRule(customAlerts,a,Date.now(),customAlertCooldowns);
  if(custom){a.customRuleId=custom.id;a.customAction=custom.action}
  if(event==='follow'){
   const sourceKey=String(extra.eventId||extra.event_id||extra.messageId||extra.message_id||extra.id||'');
   // Some connectors omit stable IDs. Dedup normalized follower within a minute
   // rather than inventing an ID that would make every webhook retry a new challenge.
   const fallback=createHash('sha256').update(String(platform).toLowerCase()+':'+String(a.name||'').toLowerCase()+':'+Math.floor(Date.now()/60000)).digest('hex');
   minecraftFollow(platform,a.name,sourceKey||fallback);
  }
  broadcast({type:'alert',alert:a});broadcastChat({type:'alert',alert:a});broadcast({type:'activity',activity:a})
}
function json(res,code,obj){res.writeHead(code,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(obj))}
async function persistAuth(){await safeWriteJson(stateFile('auth.json',LEGACY_AUTH_FILE),savedAuth).catch(()=>{})}
function b64url(buf){return Buffer.from(buf).toString('base64url')}
function configured(p){if(p==='youtube')return isBrokerProvider('youtube')||!!(process.env.GRENA_YOUTUBE_CLIENT_ID&&process.env.GRENA_YOUTUBE_CLIENT_SECRET);const c=oauthConfig[p]||{};if(['tiktok','twitch','kick'].includes(p)&&isBrokerProvider(p))return true;if(p==='tiktok')return !!(c.clientKey&&c.clientSecret);if(p==='twitch')return !!c.clientId;if(p==='kick')return !!(c.clientId&&c.clientSecret);return false}
async function persistOAuthConfig(){await safeWriteJson(CONFIG_FILE,oauthConfig)}
function callbackPage(res,ok,message){res.writeHead(ok?200:400,{'content-type':'text/html; charset=utf-8'});res.end(`<!doctype html><meta charset="utf-8"><title>GREÑA LIVE</title><body style="background:#090b10;color:white;font-family:Arial;text-align:center;padding:70px"><h2>${ok?'✓ Cuenta conectada':'No se pudo conectar'}</h2><p>${String(message||'').replace(/[<>&]/g,'')}</p><p>Ya puedes cerrar esta ventana.</p><script>setTimeout(()=>window.close(),1200)</script></body>`)}
async function postForm(url,params,headers={}){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(params)});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error_description||d.message||d.error||`HTTP ${r.status}`);return d}

// Twitch exige validar los tokens de sesiones OAuth al iniciar y, como mínimo, una vez por hora.
// Si no hay internet no borramos la sesión: solo la invalidamos cuando Twitch responde 401.
async function validateTwitchAccessToken(token){
 if(!token)return {reachable:true,valid:false};
 try{
  const r=await fetch('https://id.twitch.tv/oauth2/validate',{headers:{Authorization:`OAuth ${token}`}});
  if(r.status===401)return {reachable:true,valid:false};
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Error(data.message||`Twitch validate HTTP ${r.status}`);
  return {reachable:true,valid:true,data};
 }catch(e){
  console.warn('Twitch validate:',e?.message||e);
  return {reachable:false,valid:null};
 }
}
async function refreshBrokerToken(platform){
 const cur=savedAuth[platform]||{};if(!cur.refresh_token||!isBrokerProvider(platform))throw Error(`La sesión de ${platform} necesita autorización de nuevo.`);
 const d=await authServiceFetch(`/v1/refresh/${platform}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({refresh_token:cur.refresh_token})});
 const tok=d.tokens||d;if(!tok.access_token)throw Error(`GREÑA Auth no devolvió un access token de ${platform}.`);
 savedAuth[platform]={...cur,...tok,refresh_token:tok.refresh_token||cur.refresh_token,obtained_at:Date.now(),mode:'grena-auth'};await persistAuth();return savedAuth[platform];
}
async function refreshTwitchPublicToken(){
 const cur=savedAuth.twitch||{},clientId=String(oauthConfig.twitch?.clientId||'').trim();
 if(!clientId||!cur.refresh_token)throw Error('La sesión de Twitch necesita autorización de nuevo.');
 const tok=await postForm('https://id.twitch.tv/oauth2/token',{client_id:clientId,grant_type:'refresh_token',refresh_token:cur.refresh_token});
 if(!tok.access_token)throw Error('Twitch no devolvió un access token nuevo.');
 savedAuth.twitch={...cur,...tok,refresh_token:tok.refresh_token||cur.refresh_token,obtained_at:Date.now(),mode:'device-code-public'};
 await persistAuth();return savedAuth.twitch;
}
async function maintainTwitchAuth(){
 let token=savedAuth.twitch?.access_token;
 if(!token)return;
 let check=await validateTwitchAccessToken(token);
 if(check.valid!==false)return;
 if(savedAuth.twitch?.refresh_token&&oauthConfig.twitch?.clientId){
  try{const fresh=await refreshTwitchPublicToken();token=fresh.access_token;await startTwitch(token);return}catch(e){console.warn('Twitch public refresh:',e?.message||e)}
 }
 if(savedAuth.twitch?.refresh_token&&isBrokerProvider('twitch')){
  try{const fresh=await refreshBrokerToken('twitch');token=fresh.access_token;await startTwitch(token);return}catch(e){console.warn('Twitch broker refresh:',e?.message||e)}
 }
 delete savedAuth.twitch;
 await persistAuth();
 if(twitchViewerTimer)clearInterval(twitchViewerTimer);
 twitchViewerTimer=null;
 twitchCfg=null;
 if(twitchWS)try{twitchWS.close()}catch{}
 twitchWS=null;
 setViewers('twitch',0);
 setStatus('twitch',false,'Sesión de Twitch vencida · vuelve a iniciar sesión');
}
async function restoreTwitchSession(){
 const token=savedAuth.twitch?.access_token;if(!token)return;
 const check=await validateTwitchAccessToken(token);
 if(check.valid===false){await maintainTwitchAuth();return}
 await startTwitch(token);
}
function startTwitchValidation(){
 if(twitchValidationTimer)clearInterval(twitchValidationTimer);
 maintainTwitchAuth();
 twitchValidationTimer=setInterval(maintainTwitchAuth,60*60*1000);
}


let kickAppToken='',kickTokenExpiresAt=0,kickViewerTimer=null,kickViewerRefreshing=false;
const kickAvatarCache=new Map();
async function kickAppAccessToken(){
 const c=oauthConfig.kick||{};if(!c.clientId||!c.clientSecret)throw Error(isBrokerProvider('kick')?'Inicia sesión con Kick para activar el contador oficial.':'Falta configurar Kick Client ID / Client Secret.');
 if(kickAppToken&&Date.now()<kickTokenExpiresAt-60000)return kickAppToken;
 const r=await fetch('https://id.kick.com/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:c.clientId,client_secret:c.clientSecret})});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error_description||d.message||d.error||`Kick OAuth HTTP ${r.status}`);
 kickAppToken=d.access_token||'';kickTokenExpiresAt=Date.now()+Math.max(60,Number(d.expires_in||3600))*1000;return kickAppToken;
}
async function kickApi(path){
 let token=savedAuth.kick?.access_token||'';
 if(!token)token=await kickAppAccessToken();
 const request=tok=>fetch(`https://api.kick.com${path}`,{headers:{Authorization:`Bearer ${tok}`,'Accept':'application/json'}});
 let r=await request(token);
 if(r.status===401&&savedAuth.kick?.refresh_token&&isBrokerProvider('kick')){
  try{const fresh=await refreshBrokerToken('kick');token=fresh.access_token;r=await request(token)}catch(e){console.warn('Kick refresh:',e?.message||e)}
 }
 // Para endpoints públicos (canal/viewers), si la sesión de usuario expiró y no se pudo
 // refrescar, intentamos el token de aplicación antes de declarar el contador roto.
 if(r.status===401&&oauthConfig.kick?.clientId&&oauthConfig.kick?.clientSecret){
  try{token=await kickAppAccessToken();r=await request(token)}catch{}
 }
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.message||d.error_description||d.error||`Kick API HTTP ${r.status}`);return d;
}
async function kickUserAvatar(userId){
 const id=String(userId||'').trim();if(!id)return '';
 const hit=kickAvatarCache.get(id);if(hit&&Date.now()-hit.at<30*60e3)return hit.url;
 try{
  const d=await kickApi(`/public/v1/users?id=${encodeURIComponent(id)}`);
  const row=Array.isArray(d?.data)?d.data[0]:d?.data?.[0]||d?.data||{};
  const url=String(row?.profile_picture||'').trim();
  kickAvatarCache.set(id,{url,at:Date.now()});
  if(kickAvatarCache.size>1000){const first=kickAvatarCache.keys().next().value;kickAvatarCache.delete(first)}
  return url;
 }catch{return hit?.url||''}
}
async function refreshKick(){
 let slug=currentKickSlug();if(!slug||kickViewerRefreshing)return;
 kickViewerRefreshing=true;
 try{
  let ch=await kickApi(`/public/v1/channels?slug=${encodeURIComponent(slug)}`);
  let channel=Array.isArray(ch?.data)?ch.data[0]:ch?.data?.[0]||ch?.data;
  let broadcasterId=channel?.broadcaster_user_id||channel?.user_id||channel?.id;
  // Las respuestas de /users exponen "name", no el slug del canal. Las versiones
  // anteriores de GREÑA podían guardar ese nombre como slug. Si ocurre, reparamos
  // la identidad con GET /channels sin parámetros usando el token del usuario.
  if(!broadcasterId&&savedAuth.kick?.access_token){
   const own=await kickCurrentChannel(await kickUserToken());
   if(own?.slug&&own?.broadcasterId){
    slug=own.slug;channel=own.channel;broadcasterId=own.broadcasterId;
    savedAuth.kick={...(savedAuth.kick||{}),slug,username:slug,userId:own.broadcasterId,displayName:savedAuth.kick?.displayName||own.displayName||slug};
    autoPrefs.enabled=true;autoPrefs.counterKick=`https://kick.com/${slug}`;autoPrefs.counterKickEnabled=true;
    await Promise.all([persistAuth(),persistAutoPrefs()]);
    await syncCreatorAccount('kick',slug).catch(()=>{});
    notifyChatProfile(activeUserId).catch(()=>{});
    console.log('[KICK] Identidad del canal reparada:',slug);
   }
  }
  if(!broadcasterId)throw Error('Kick no encontró ese canal.');
  const ls=await kickApi(`/public/v1/livestreams?broadcaster_user_id=${encodeURIComponent(broadcasterId)}`);
  const stream=Array.isArray(ls?.data)?ls.data[0]:ls?.data?.[0]||ls?.data;
  const n=Number(stream?.viewer_count??stream?.viewers??0);
  setViewers('kick',Number.isFinite(n)?n:0,stream?'Kick Public API':'Kick Public API · offline');
  setStatus('kick',true,stream?`${slug} · cuenta vinculada · LIVE activo`:`${slug} · cuenta vinculada · offline`,slug);
 }catch(e){viewerMeta.kick.source='error';setStatus('kick',!!savedAuth.kick?.access_token,`${slug} · ${savedAuth.kick?.access_token?'cuenta vinculada · ':''}${e.message||'error de Kick'}`,slug);console.warn('Kick:',e?.message||e)}
 finally{kickViewerRefreshing=false}
}
function startKickPolling(){if(kickViewerTimer)clearInterval(kickViewerTimer);refreshKick();kickViewerTimer=setInterval(refreshKick,5000)}

function parseTikTokUser(input=''){
 const x=String(input||'').trim();if(!x)return '';
 const m=x.match(/(?:https?:\/\/)?(?:www\.)?tiktok\.com\/@([^/?#]+)/i);
 const raw=(m?.[1]||(/^@?[A-Za-z0-9._-]{2,64}$/.test(x)?x:''));
 return String(raw||'').replace(/^@/,'').trim();
}
async function resolveTikTokLiveTarget(input=''){
 const raw=String(input||'').trim();if(!raw)throw Error('Pega el link del LIVE de TikTok.');
 let username=parseTikTokUser(raw);
 if(!username&&/^https?:\/\/(?:www\.|vm\.|vt\.)?tiktok\.com\//i.test(raw)){
  try{
   const r=await fetch(raw,{redirect:'follow',signal:AbortSignal.timeout(8000),headers:{'User-Agent':'Mozilla/5.0'}});
   username=parseTikTokUser(r.url||'');
  }catch{}
 }
 if(!username)throw Error('Ese enlace no parece un LIVE de TikTok válido. Copia el link del LIVE y vuelve a intentarlo.');
 return {username,url:`https://www.tiktok.com/@${username}/live`};
}
function parseTwitchLogin(input=''){const x=String(input).trim();const m=x.match(/twitch\.tv\/([^/?#]+)/i);return (m?.[1]||x).replace(/^@/,'').trim()}
async function connectCounterTikTok(input){
 const username=parseTikTokUser(input);if(!username)throw Error('Pon el link o usuario de TikTok.');
 const value=`https://www.tiktok.com/@${username}/live`;
 if(counterTikTok){
  const old=counterTikTok;counterTikTok=null;try{old.disconnect()}catch{}
 }
 clearTikTokCounterTimers();
 counterTikTokUser=username;
 counterTikTokLastSignalAt=0;
 counterTikTokPollFailures=0;
 viewerMeta.tiktok.source=bridgeRuntime.tiktok?'TikTok LIVE compartido · chat + contador':'TikTok LIVE compartido · conectando';
 const r=await fetch('http://127.0.0.1:8788/api/connection-prefs',{
  method:'POST',
  headers:{'content-type':'application/json'},
  body:JSON.stringify({autoConnect:true,tiktokUrl:value,tiktokEnabled:true})
 });
 if(!r.ok)throw Error('GREÑA Chat no respondió al activar TikTok compartido.');
 const label=bridgeRuntime.tiktok
  ? `@${username} · chat + contador compartidos`
  : `@${username} · conectando chat + contador compartidos…`;
 setStatus('tiktok',!!bridgeRuntime.tiktok,label,username);
 return {username,initial:viewers.tiktok,shared:true,pending:!bridgeRuntime.tiktok};
}
let twitchCounterLastError='';
let twitchAppAccess='',twitchAppAccessExpiresAt=0,twitchAppAccessPending=null;
async function getTwitchAppAccessToken(){
 if(twitchAppAccess&&Date.now()<twitchAppAccessExpiresAt-60000)return twitchAppAccess;
 if(twitchAppAccessPending)return twitchAppAccessPending;
 twitchAppAccessPending=(async()=>{
  if(!oauthConfig.twitch?.clientId&&AUTH_SERVICE_URL)await loadAuthServiceConfig();
  const clientId=String(oauthConfig.twitch?.clientId||'').trim();
  const clientSecret=String(oauthConfig.twitch?.clientSecret||'').trim();
  if(!clientId||!clientSecret)throw Error('El contador de Twitch necesita el Client ID y Client Secret de la aplicación. El chat IRC puede seguir funcionando sin esas credenciales.');
  const response=await fetch('https://id.twitch.tv/oauth2/token',{
   method:'POST',
   headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},
   body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,grant_type:'client_credentials'})
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.access_token)throw Error(data.error_description||data.message||data.error||`Twitch app OAuth HTTP ${response.status}`);
  twitchAppAccess=data.access_token;
  twitchAppAccessExpiresAt=Date.now()+Math.max(60,Number(data.expires_in||3600))*1000;
  return twitchAppAccess;
 })();
 try{return await twitchAppAccessPending}finally{twitchAppAccessPending=null}
}
function markTwitchViewerUnavailable(source){
 const meta=viewerMeta.twitch;
 meta.source=String(source||'Twitch Helix · contador no disponible');
 const lastGoodAt=Number(meta.lastGoodAt||0);
 if((!lastGoodAt||Date.now()-lastGoodAt>=90000)&&meta.available!==false){
  meta.available=false;
  pushViewers();
 }
}
async function refreshCounterTwitch({strict=false}={}){
  if(!counterTwitchLogin||counterTwitchRefreshing)return false;
  const login=counterTwitchLogin,profileId=activeUserId;
  counterTwitchRefreshing=true;
  try{
    let token=savedAuth.twitch?.access_token||twitchCfg?.token;
    let usingAppToken=!token;
    if(!token)token=await getTwitchAppAccessToken();
    const request=async(t,path)=>twitchHelix(path,{token:t});
    const path=`/streams?user_login=${encodeURIComponent(login)}`;
    let data;
    try{data=await request(token,path)}
    catch(e){
      const unauthorized=/401|unauthorized|invalid.*(oauth|token)|token.*(invalid|expired)/i.test(String(e?.message||e));
      if(!unauthorized)throw e;
      if(usingAppToken){
        twitchAppAccess='';twitchAppAccessExpiresAt=0;
        token=await getTwitchAppAccessToken();
        data=await request(token,path);
      }else{
        if(!savedAuth.twitch?.refresh_token)throw e;
        await maintainTwitchAuth();
        token=savedAuth.twitch?.access_token||twitchCfg?.token;
        if(!token)throw Error('La autorización de Twitch venció. Vuelve a vincular Twitch en GREÑA.');
        data=await request(token,path);
      }
    }
    let stream=data?.data?.[0];
    // Helix a veces devuelve un stream vacío por login, aunque el canal sí está LIVE.
    // Si el canal coincide con la cuenta autorizada, probar también por broadcaster ID.
    if(!stream&&twitchCfg?.userId&&login.toLowerCase()===String(twitchCfg.login||'').toLowerCase()){
      try{const alt=await request(token,`/streams?user_id=${encodeURIComponent(twitchCfg.userId)}`);stream=alt?.data?.[0]}catch{}
    }
    // Una respuesta de un perfil anterior no puede actualizar el contador del nuevo usuario.
    if(profileId!==activeUserId||login!==counterTwitchLogin)return false;
    twitchCounterLastError='';
    if(stream){
      const rawCount=stream.viewer_count;
      if(rawCount!==null&&rawCount!==undefined&&rawCount!==''&&Number.isFinite(Number(rawCount))){
        viewerMeta.twitch.zeroHits=0;
        setViewers('twitch',Number(rawCount),'Twitch Helix · directo');
        return true;
      }
      viewerMeta.twitch.zeroHits=0;
      markTwitchViewerUnavailable('Twitch Helix · respuesta sin cifra verificable');
      return true;
    }
    viewerMeta.twitch.zeroHits=(viewerMeta.twitch.zeroHits||0)+1;
    viewerMeta.twitch.source='Twitch Helix · confirmando offline ('+viewerMeta.twitch.zeroHits+'/3)';
    if(viewerMeta.twitch.zeroHits>=3)setViewers('twitch',0,'Twitch Helix · offline confirmado');
    return true;
  }catch(e){
    if(profileId===activeUserId&&login===counterTwitchLogin){
      const reason=String(e?.message||e).slice(0,180);
      markTwitchViewerUnavailable('Twitch contador · '+reason);
      if(twitchCounterLastError!==reason)console.warn('Contador Twitch:',reason);
      twitchCounterLastError=reason;
    }
    if(strict)throw e;
    return false;
  }finally{counterTwitchRefreshing=false}
}
async function connectCounterTwitch(input){
 const login=parseTwitchLogin(input);if(!login)throw Error('Pon el link o canal de Twitch.');
 if(counterTwitchTimer)clearInterval(counterTwitchTimer);
 counterTwitchTimer=null;counterTwitchLogin=login;
 // Conservar reintentos incluso si Helix falla al conectar por primera vez.
 counterTwitchTimer=setInterval(()=>refreshCounterTwitch().catch(e=>console.warn('Contador Twitch:',e?.message||e)),5000);
 const ready=await refreshCounterTwitch();
 if(!ready)viewerMeta.twitch.source='Twitch Helix · pendiente de reintento';
 return {login,pending:!ready};
}

// TikTok: Login Kit identifica la cuenta. Los eventos LIVE siguen entrando por el conector LIVE.
async function connectTikTokLive(username){
 username=String(username||'').trim().replace(/^@/,'');if(!username)throw Error('TikTok no devolvió el nombre de usuario.');
 const value=`https://www.tiktok.com/@${username}/live`;
 autoPrefs.enabled=true;
 autoPrefs.counterTikTok=value;
 autoPrefs.counterTikTokEnabled=true;
 await persistAutoPrefs();
 return connectCounterTikTok(value);
}

async function twitchHelix(path,cfg,opts={}){if(!oauthConfig.twitch?.clientId&&AUTH_SERVICE_URL)await loadAuthServiceConfig();if(!oauthConfig.twitch?.clientId)throw Error('GREÑA no tiene disponible el Client ID público de Twitch.');const r=await fetch('https://api.twitch.tv/helix'+path,{...opts,headers:{'Client-Id':oauthConfig.twitch.clientId,'Authorization':`Bearer ${cfg.token}`,'Content-Type':'application/json',...(opts.headers||{})}});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.message||`Twitch HTTP ${r.status}`);return d}
async function subscribeTwitch(sessionId,type,version,condition){const r=await fetch('https://api.twitch.tv/helix/eventsub/subscriptions',{method:'POST',headers:{'Client-Id':oauthConfig.twitch.clientId,'Authorization':`Bearer ${twitchCfg.token}`,'Content-Type':'application/json'},body:JSON.stringify({type,version,condition,transport:{method:'websocket',session_id:sessionId}})});if(!r.ok){const d=await r.json().catch(()=>({}));throw Error(d.message||`${type}: ${r.status}`)}}
async function twitchSubscriptions(s){
 const b=twitchCfg.userId,list=[['channel.follow','2',{broadcaster_user_id:b,moderator_user_id:b}],['channel.subscribe','1',{broadcaster_user_id:b}],['channel.subscription.message','1',{broadcaster_user_id:b}],['channel.subscription.gift','1',{broadcaster_user_id:b}],['channel.cheer','1',{broadcaster_user_id:b}],['channel.raid','1',{to_broadcaster_user_id:b}]];
 twitchEventHealth.ready=false;twitchEventHealth.active=[];twitchEventHealth.failed=[];twitchEventHealth.lastError='';pushEventHealth();
 for(const d of list){
  try{await subscribeTwitch(s,...d);twitchEventHealth.active.push(d[0])}
  catch(e){const msg=String(e?.message||e);twitchEventHealth.failed.push(d[0]);twitchEventHealth.lastError=msg;console.warn('Twitch EventSub',d[0],msg)}
 }
 twitchEventHealth.ready=twitchEventHealth.failed.length===0&&twitchEventHealth.active.length===list.length;twitchEventHealth.updatedAt=Date.now();pushEventHealth();
}
async function twitchAvatar(userId){if(!userId||!twitchCfg)return '';const hit=twitchAvatarCache.get(userId);if(hit&&Date.now()-hit.at<30*60e3)return hit.url;try{const d=await twitchHelix(`/users?id=${encodeURIComponent(userId)}`,twitchCfg);const url=d.data?.[0]?.profile_image_url||'';twitchAvatarCache.set(userId,{url,at:Date.now()});if(twitchAvatarCache.size>500){const first=twitchAvatarCache.keys().next().value;twitchAvatarCache.delete(first)}return url}catch{return hit?.url||''}}
async function twitchUserMeta(userId){
 const id=String(userId||'').trim();if(!id||!twitchCfg)return {avatar:'',isFollower:null};
 const hit=twitchFollowerCache.get(id);if(hit&&Date.now()-hit.at<(hit.value.isFollower===null?15000:5*60e3))return hit.value;
 let isFollower=null,avatar='';
 try{
  [avatar,isFollower]=await Promise.all([
   twitchAvatar(id),
   id===String(twitchCfg.userId)?Promise.resolve(false):twitchHelix(`/channels/followers?broadcaster_id=${encodeURIComponent(twitchCfg.userId)}&user_id=${encodeURIComponent(id)}`,twitchCfg).then(d=>Array.isArray(d.data)?d.data.length>0:null).catch(()=>null)
  ]);
 }catch{}
 const value={avatar:avatar||'',isFollower};twitchFollowerCache.set(id,{at:Date.now(),value});
 if(twitchFollowerCache.size>1000){const first=twitchFollowerCache.keys().next().value;twitchFollowerCache.delete(first)}
 return value;
}
function twitchTier(t){return ({'1000':'Tier 1','2000':'Tier 2','3000':'Tier 3'})[String(t||'')]||''}
async function handleTwitchEvent(meta,p){const e=p.event||{};const uid=e.user_id||e.from_broadcaster_user_id||'';const avatar=await twitchAvatar(uid);switch(meta.subscription_type){case'channel.follow':alert('Twitch','follow',e.user_name,'te siguió',{avatar});break;case'channel.subscribe':{if(e.is_gift)break;const tier=twitchTier(e.tier);alert('Twitch','sub',e.user_name,`se suscribió${tier?' · '+tier:''}`,{avatar,tier});break}case'channel.subscription.message':{const tier=twitchTier(e.tier),months=Number(e.cumulative_months||e.duration_months||0);alert('Twitch','sub',e.user_name,`renovó su suscripción${months?' · '+months+' meses':''}${tier?' · '+tier:''}`,{avatar,tier,months});break}case'channel.subscription.gift':{const tier=twitchTier(e.tier),count=Math.max(1,Number(e.total||1)||1);alert('Twitch','gift',e.user_name||'Anónimo','',{avatar,giftName:tier?`Suscripción regalada · ${tier}`:'Suscripción regalada',giftKind:'subscription',count,tier,isAnonymous:!!e.is_anonymous});break}case'channel.cheer':alert('Twitch','cheer',e.user_name||'Anónimo','',{avatar,bits:Number(e.bits||0),giftName:'Bits',giftKind:'bits'});break;case'channel.raid':alert('Twitch','raid',e.from_broadcaster_user_name||'Canal',`hizo una raid con ${e.viewers||0} espectadores`,{avatar,viewers:e.viewers||0});break}}
function openTwitchWS(url='wss://eventsub.wss.twitch.tv/ws'){
 if(twitchWS)try{twitchWS.close()}catch{};
 const ws=new WebSocket(url);twitchWS=ws;
 ws.on('message',async raw=>{try{const d=JSON.parse(raw),t=d.metadata?.message_type;if(t==='session_welcome'){await twitchSubscriptions(d.payload.session.id);setStatus('twitch',true,`${twitchCfg.login} · conectado`,twitchCfg.login);pushEventHealth()}else if(t==='notification')handleTwitchEvent(d.metadata,d.payload);else if(t==='revocation'){const ty=d.payload?.subscription?.type||'evento';twitchEventHealth.failed=[...new Set([...twitchEventHealth.failed,ty])];twitchEventHealth.ready=false;twitchEventHealth.lastError=`Twitch revocó ${ty}`;pushEventHealth()}else if(t==='session_reconnect'&&d.payload.session.reconnect_url)openTwitchWS(d.payload.session.reconnect_url)}catch(e){console.error('Twitch WS',e)}});
 ws.on('error',e=>{const msg=e?.message||String(e);console.warn('Twitch WS:',msg);twitchEventHealth.ready=false;twitchEventHealth.lastError=msg;pushEventHealth();if(twitchCfg)setStatus('twitch',false,'Twitch sin conexión · reintentando…',twitchCfg.login)});
 ws.on('close',()=>{twitchEventHealth.ready=false;pushEventHealth();if(twitchCfg){setStatus('twitch',false,'Desconectado · reconectando…',twitchCfg.login);setTimeout(()=>{if(twitchCfg&&twitchWS===ws)openTwitchWS()},5000)}});
}
async function refreshTwitchViewers(){
  // The dedicated counter polls the requested channel by login. Do not run a
  // second account-ID poll against the same viewer state; the two responses
  // could race and overwrite one another.
  if(!twitchCfg||twitchViewerRefreshing||counterTwitchLogin)return;
  const cfg=twitchCfg,profileId=activeUserId;
  twitchViewerRefreshing=true;
  try{
    const d=await twitchHelix(`/streams?user_id=${encodeURIComponent(cfg.userId)}`,cfg);
    if(profileId!==activeUserId||twitchCfg!==cfg)return;
    // No mezclar cifras de dos canales distintos.
    if(counterTwitchLogin&&counterTwitchLogin.toLowerCase()!==String(cfg.login||'').toLowerCase())return;
    const stream=d.data?.[0];
    if(stream){
      if(stream.viewer_count!==null&&stream.viewer_count!==undefined&&stream.viewer_count!==''&&Number.isFinite(Number(stream.viewer_count))){
        viewerMeta.twitch.zeroHits=0;setViewers('twitch',Number(stream.viewer_count),'Twitch Helix · cuenta vinculada');
      }else{
        viewerMeta.twitch.zeroHits=0;
        markTwitchViewerUnavailable('Twitch Helix · respuesta sin cifra verificable');
      }
    }else{
      viewerMeta.twitch.zeroHits=(viewerMeta.twitch.zeroHits||0)+1;
      viewerMeta.twitch.source='Twitch Helix · confirmando offline';
      if(viewerMeta.twitch.zeroHits>=3)setViewers('twitch',0,'Twitch Helix · offline confirmado');
    }
  }catch(e){
    if(profileId===activeUserId&&twitchCfg===cfg){
      markTwitchViewerUnavailable('Twitch Helix · '+String(e?.message||e).slice(0,180));
      console.warn('Twitch viewers:',e?.message||e);
    }
  }finally{twitchViewerRefreshing=false}
}
function startTwitchViewerPolling(){if(twitchViewerTimer)clearInterval(twitchViewerTimer);refreshTwitchViewers();twitchViewerTimer=setInterval(refreshTwitchViewers,5000)}
async function startTwitch(token){const cfg={token};const me=await twitchHelix('/users',cfg);if(!me.data?.[0])throw Error('No se pudo leer la cuenta de Twitch.');cfg.userId=me.data[0].id;cfg.login=me.data[0].login||me.data[0].display_name;cfg.displayName=me.data[0].display_name||cfg.login;twitchCfg=cfg;savedAuth.twitch={...(savedAuth.twitch||{}),login:cfg.login,displayName:cfg.displayName,userId:cfg.userId};await persistAuth();setStatus('twitch',false,`${cfg.displayName} · autorizando eventos…`,cfg.displayName);await syncCreatorAccount('twitch',cfg.login).catch(()=>{});openTwitchWS();startTwitchViewerPolling();startTwitchValidation();refreshTwitchGiftCatalog(true).catch(e=>console.warn('Catálogo Twitch:',e?.message||e))}
async function twitchUserByLogin(login,cfg=twitchCfg){
 if(!cfg?.token)throw Error('Conecta tu cuenta de Twitch en GREÑA para moderar.');
 const clean=String(login||'').trim().replace(/^@/,'');if(!clean)throw Error('Falta el usuario de Twitch.');
 const d=await twitchHelix(`/users?login=${encodeURIComponent(clean)}`,cfg);const u=d.data?.[0];
 if(!u)throw Error(`Twitch no encontró al usuario ${clean}.`);return u;
}
async function moderateTwitch(body={}){
 const token=savedAuth.twitch?.access_token;if(!token)throw Error('Conecta Twitch en GREÑA antes de usar moderación real.');
 const cfg=twitchCfg||{token};
 if(!cfg.userId){const me=await twitchHelix('/users',cfg);if(!me.data?.[0])throw Error('No pude identificar tu cuenta de Twitch.');cfg.userId=me.data[0].id;cfg.login=me.data[0].login||me.data[0].display_name;}
 const broadcasterLogin=String(body.broadcaster||counterTwitchLogin||cfg.login||'').trim().replace(/^@/,'');
 const broadcaster=broadcasterLogin?await twitchUserByLogin(broadcasterLogin,cfg):{id:cfg.userId};
 const action=String(body.action||'');
 if(action==='delete_message'){
  const messageId=String(body.messageId||'').trim();if(!messageId)throw Error('Twitch no entregó el ID de este mensaje; no puedo borrarlo en la plataforma.');
  await twitchHelix(`/moderation/chat?broadcaster_id=${encodeURIComponent(broadcaster.id)}&moderator_id=${encodeURIComponent(cfg.userId)}&message_id=${encodeURIComponent(messageId)}`,cfg,{method:'DELETE'});
  return {ok:true,message:'Mensaje eliminado de Twitch.'};
 }
 const target=body.userId?{id:String(body.userId)}:await twitchUserByLogin(body.username,cfg);
 if(action==='ban'||action==='timeout'){
  const data={user_id:target.id};if(action==='timeout')data.duration=Math.max(1,Math.min(1209600,Number(body.durationSeconds||300)||300));
  const reason=String(body.reason||'').trim();if(reason)data.reason=reason.slice(0,500);
  await twitchHelix(`/moderation/bans?broadcaster_id=${encodeURIComponent(broadcaster.id)}&moderator_id=${encodeURIComponent(cfg.userId)}`,cfg,{method:'POST',body:JSON.stringify({data})});
  return {ok:true,message:action==='ban'?'Usuario baneado en Twitch.':`Timeout aplicado en Twitch (${Math.round(data.duration/60)} min).`};
 }
 if(action==='unban'){
  await twitchHelix(`/moderation/bans?broadcaster_id=${encodeURIComponent(broadcaster.id)}&moderator_id=${encodeURIComponent(cfg.userId)}&user_id=${encodeURIComponent(target.id)}`,cfg,{method:'DELETE'});
  return {ok:true,message:'Ban/timeout retirado en Twitch.'};
 }
 throw Error('Acción de Twitch no compatible.');
}
async function kickUserFetch(path,opts={}){
 const token=savedAuth.kick?.access_token;if(!token)throw Error('Conecta tu cuenta de Kick en GREÑA para moderar.');
 const r=await fetch(`https://api.kick.com${path}`,{...opts,headers:{Authorization:`Bearer ${token}`,'Accept':'application/json','Content-Type':'application/json',...(opts.headers||{})}});
 const text=await r.text();let d={};try{d=text?JSON.parse(text):{}}catch{d={message:text}}
 if(!r.ok)throw Error(d?.message||d?.error||`Kick HTTP ${r.status}`);return d;
}
async function kickBroadcasterId(slug=''){
 const clean=normalizeKickSlug(slug||currentKickSlug());
 const path=clean?`/public/v1/channels?slug=${encodeURIComponent(clean)}`:'/public/v1/channels';
 const d=await kickUserFetch(path);const ch=Array.isArray(d?.data)?d.data[0]:d?.data?.[0]||d?.data;
 const id=Number(ch?.broadcaster_user_id||ch?.user_id||ch?.id||0);if(!id)throw Error('No pude identificar el canal de Kick para moderar.');return id;
}
async function moderateKick(body={}){
 const action=String(body.action||'');
 if(action==='delete_message'){
  const messageId=String(body.messageId||'').trim();if(!messageId)throw Error('Kick no entregó el ID de este mensaje; no puedo borrarlo en la plataforma.');
  await kickUserFetch(`/public/v1/chat/${encodeURIComponent(messageId)}`,{method:'DELETE'});return {ok:true,message:'Mensaje eliminado de Kick.'};
 }
 const userId=Number(body.userId||0);if(!userId)throw Error('Kick no entregó el ID de este usuario en el mensaje. La API oficial de Kick necesita ese ID para ban/timeout.');
 const broadcasterId=Number(body.broadcasterId||0)||await kickBroadcasterId(body.broadcaster||'');
 if(action==='ban'||action==='timeout'){
  const payload={broadcaster_user_id:broadcasterId,user_id:userId};
  if(action==='timeout')payload.duration=Math.max(1,Math.min(10080,Math.ceil((Number(body.durationSeconds||300)||300)/60)));
  const reason=String(body.reason||'').trim();if(reason)payload.reason=reason.slice(0,100);
  await kickUserFetch('/public/v1/moderation/bans',{method:'POST',body:JSON.stringify(payload)});
  return {ok:true,message:action==='ban'?'Usuario baneado en Kick.':`Timeout aplicado en Kick (${payload.duration} min).`};
 }
 if(action==='unban'){
  await kickUserFetch('/public/v1/moderation/bans',{method:'DELETE',body:JSON.stringify({broadcaster_user_id:broadcasterId,user_id:userId})});
  return {ok:true,message:'Ban/timeout retirado en Kick.'};
 }
 throw Error('Acción de Kick no compatible.');
}
async function moderationAction(body={}){
 const platform=String(body.platform||'').toLowerCase();
 if(platform==='twitch')return moderateTwitch(body);
 if(platform==='kick')return moderateKick(body);
 if(platform==='tiktok')throw Error('TikTok no expone estas acciones de moderación LIVE en la integración actual de GREÑA. Usa Silenciar en GREÑA para este LIVE.');
 throw Error('Plataforma de moderación no válida.');
}

async function syncCreatorAccount(platform,username){
 const clean=String(username||'').trim().replace(/^@/,'');if(!clean||!['tiktok','twitch','kick'].includes(platform))return;
 let value='';if(platform==='tiktok'){value=`https://www.tiktok.com/@${clean}/live`;autoPrefs.counterTikTok=value;autoPrefs.counterTikTokEnabled=true}
 if(platform==='twitch'){value=`https://www.twitch.tv/${clean}`;autoPrefs.counterTwitch=value;autoPrefs.counterTwitchEnabled=true}
 if(platform==='kick'){value=`https://kick.com/${clean}`;autoPrefs.counterKick=value;autoPrefs.counterKickEnabled=true}
 const socialKey=platform+'User';socialSettings={...socialSettings,[socialKey]:platform==='tiktok'?`@${clean}`:clean};
 await Promise.allSettled([persistAutoPrefs(),safeWriteJson(stateFile('social.json',LEGACY_SOCIAL_FILE),socialSettings)]);
 broadcast({type:'social-settings',settings:socialSettings});
 try{await fetch('http://127.0.0.1:8788/api/connection-prefs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({autoConnect:true,[platform+'Url']:value,[platform+'Enabled']:true})})}catch{}
}
async function syncAllCreatorAccounts(){
 const accounts={tiktok:savedAuth.tiktok?.username||'',twitch:savedAuth.twitch?.login||savedAuth.twitch?.displayName||'',kick:savedAuth.kick?.username||savedAuth.kick?.slug||''};
 for(const [platform,username] of Object.entries(accounts))if(username)await syncCreatorAccount(platform,username).catch(()=>{});
}
async function disconnectChatPlatform(platform){
 try{await fetch('http://127.0.0.1:8788/api/internal/disconnect-platform',{method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify({platform})})}catch{}
 bridgeRuntime[platform]=false;pushEventHealth();
}
async function kickCurrentUser(token){
 const r=await fetch('https://api.kick.com/public/v1/users',{headers:{Authorization:`Bearer ${token}`,'Accept':'application/json'}});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.message||d.error||`Kick user HTTP ${r.status}`);
 const u=Array.isArray(d?.data)?d.data[0]:d?.data?.[0]||d?.data||{};
 // Kick /users documenta name como nombre visible; no lo tratamos como slug.
 return {id:u.user_id||u.id||'',username:String(u.username||u.channel_slug||u.slug||'').trim(),displayName:String(u.name||u.username||u.channel_slug||u.slug||'').trim(),avatar:u.profile_picture||u.profile_picture_url||''};
}
async function kickCurrentChannel(token){
 const r=await fetch('https://api.kick.com/public/v1/channels',{headers:{Authorization:`Bearer ${token}`,'Accept':'application/json'}});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.message||d.error||`Kick channel HTTP ${r.status}`);
 const channel=Array.isArray(d?.data)?d.data[0]:d?.data?.[0]||d?.data||{};
 const broadcasterId=Number(channel?.broadcaster_user_id||channel?.user_id||channel?.id||0)||0;
 const slug=String(channel?.slug||channel?.channel_slug||'').trim();
 return {channel,broadcasterId,slug,displayName:String(channel?.name||channel?.username||slug||'').trim()};
}

const KICK_EVENT_SUBSCRIPTIONS=['chat.message.sent','channel.followed','channel.subscription.new','channel.subscription.renewal','channel.subscription.gifts','kicks.gifted','livestream.status.updated'];
async function kickUserToken(){
 let token=String(savedAuth.kick?.access_token||'');if(!token)throw Error('Kick no está vinculado.');
 const obtained=Number(savedAuth.kick?.obtained_at||0),expires=Math.max(0,Number(savedAuth.kick?.expires_in||0))*1000;
 if(savedAuth.kick?.refresh_token&&obtained&&expires&&Date.now()>obtained+expires-60000){
  const fresh=await refreshKickUserToken();token=String(fresh?.access_token||token);
 }
 return token;
}
async function kickTokenInfo(){
 const token=await kickUserToken();
 const r=await fetch('https://id.kick.com/oauth/token/introspect',{method:'POST',headers:{Authorization:`Bearer ${token}`,Accept:'application/json'}});
 const d=await r.json().catch(()=>({}));
 if(!r.ok)throw Error(d.message||d.error||`Kick introspect HTTP ${r.status}`);
 const info=d?.data&&typeof d.data==='object'?d.data:d;
 return {active:info?.active!==false,tokenType:String(info?.token_type||''),scope:String(info?.scope||savedAuth.kick?.scope||'').trim()};
}
async function refreshKickUserToken(){
 const cur=savedAuth.kick||{};
 if(!cur.refresh_token)throw Error('La sesión de Kick necesita autorización de nuevo.');
 if(isBrokerProvider('kick'))return await refreshBrokerToken('kick');
 const c=oauthConfig.kick||{};
 if(!c.clientId||!c.clientSecret)throw Error('Falta la configuración OAuth de Kick para renovar la sesión.');
 const tok=await postForm('https://id.kick.com/oauth/token',{grant_type:'refresh_token',client_id:c.clientId,client_secret:c.clientSecret,refresh_token:cur.refresh_token});
 if(!tok.access_token)throw Error('Kick no devolvió un access token nuevo.');
 savedAuth.kick={...cur,...tok,refresh_token:tok.refresh_token||cur.refresh_token,obtained_at:Date.now()};
 await persistAuth();return savedAuth.kick;
}
function kickSubscriptionRows(d={}){const x=d?.data?.subscriptions??d?.data??d?.subscriptions??[];return Array.isArray(x)?x:[]}
async function kickSubscriptionsRequest(path='',options={}){
 let token=await kickUserToken();const call=t=>fetch(`https://api.kick.com/public/v1/events/subscriptions${path}`,{...options,headers:{Accept:'application/json',Authorization:`Bearer ${t}`,...(options.body?{'content-type':'application/json'}:{}),...(options.headers||{})}});
 let r=await call(token);if(r.status===401&&savedAuth.kick?.refresh_token){try{const fresh=await refreshKickUserToken();token=fresh.access_token;r=await call(token)}catch(e){console.warn('[KICK EVENTS REFRESH]',e?.message||e)}}
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.message||d.error_description||d.error||`Kick Events HTTP ${r.status}`);return d;
}
async function ensureKickEventSubscriptions(){
 if(!savedAuth.kick?.access_token)return false;
 try{
  await kickUserToken();
  const tokenInfo=await kickTokenInfo().catch(()=>({active:true,tokenType:'',scope:String(savedAuth.kick?.scope||'').trim()}));
  console.log('[KICK TOKEN]',JSON.stringify({active:tokenInfo.active,tokenType:tokenInfo.tokenType,scope:tokenInfo.scope}));
  if(tokenInfo.scope&&!tokenInfo.scope.split(/\s+/).includes('events:subscribe')){
   kickEventHealth.subscriptionsReady=false;kickEventHealth.lastError='El token actual de Kick no tiene el permiso events:subscribe. Vuelve a autorizar Kick.';kickEventHealth.updatedAt=Date.now();pushEventHealth();console.warn('[KICK EVENTS]',kickEventHealth.lastError);return false;
  }
  const current=kickSubscriptionRows(await kickSubscriptionsRequest());
  const existing=new Set(current.map(x=>String(x?.event||x?.name||x?.type||'')));
  const missing=KICK_EVENT_SUBSCRIPTIONS.filter(name=>!existing.has(name));
  const failures=[];
  if(missing.length){
   const events=missing.map(name=>({name,version:1}));
   try{
    // El contrato actual de Kick acepta varios eventos en un único POST. Con User
    // Access Token no enviamos broadcaster_user_id: Kick lo infiere del token.
    await kickSubscriptionsRequest('',{method:'POST',body:JSON.stringify({events})});
   }catch(first){
    try{
     await kickSubscriptionsRequest('',{method:'POST',body:JSON.stringify({method:'webhook',events})});
    }catch(second){
     failures.push(`lote: ${second?.message||second} (payload mínimo: ${first?.message||first})`);
    }
   }
  }
  const after=kickSubscriptionRows(await kickSubscriptionsRequest());
  const active=[...new Set(after.map(x=>String(x?.event||x?.name||x?.type||'')).filter(x=>KICK_EVENT_SUBSCRIPTIONS.includes(x)))];
  const failedNames=KICK_EVENT_SUBSCRIPTIONS.filter(x=>!active.includes(x));
  kickEventHealth.subscriptionsReady=failedNames.length===0;
  kickEventHealth.active=active;kickEventHealth.failed=failedNames;
  kickEventHealth.lastError=failures.join(' | ')||(failedNames.length?'Kick no confirmó las suscripciones: '+failedNames.join(', '):'');
  kickEventHealth.updatedAt=Date.now();pushEventHealth();
  if(failures.length)console.warn('[KICK EVENTS]',kickEventHealth.lastError);
  else console.log('[KICK EVENTS]',JSON.stringify({active,failed:failedNames}));
  return kickEventHealth.subscriptionsReady;
 }catch(e){kickEventHealth.subscriptionsReady=false;kickEventHealth.lastError=e?.message||String(e);kickEventHealth.updatedAt=Date.now();pushEventHealth();console.warn('[KICK EVENTS]',kickEventHealth.lastError);return false}
}
let kickEventRetryTimer=null;
function startKickEventRetryLoop(){
 if(kickEventRetryTimer)clearInterval(kickEventRetryTimer);
 if(!savedAuth.kick?.access_token)return;
 ensureKickEventSubscriptions().catch(()=>{});
 kickEventRetryTimer=setInterval(()=>{if(savedAuth.kick?.access_token)startKickEventRetryLoop()},5*60*1000);
 kickEventRetryTimer.unref?.();
}
let kickPublicKeyCache={key:'',at:0};const kickWebhookSeen=new Map();
async function kickPublicKey(){if(kickPublicKeyCache.key&&Date.now()-kickPublicKeyCache.at<24*60*60e3)return kickPublicKeyCache.key;const r=await fetch('https://api.kick.com/public/v1/public-key',{headers:{Accept:'application/json'}});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(`Kick public key HTTP ${r.status}`);const key=String(d?.data?.public_key||d?.public_key||d?.data?.key||d?.key||'');if(!key.includes('BEGIN PUBLIC KEY'))throw Error('Kick no devolvió una clave pública válida.');kickPublicKeyCache={key,at:Date.now()};return key}
async function verifyKickWebhook(req,raw){
 const id=String(req.headers['kick-event-message-id']||''),ts=String(req.headers['kick-event-message-timestamp']||''),sig=String(req.headers['kick-event-signature']||'');if(!id||!ts||!sig)return false;
 const when=Date.parse(ts);if(!Number.isFinite(when)||Math.abs(Date.now()-when)>15*60e3)return false;
 const prev=kickWebhookSeen.get(id);if(prev&&Date.now()-prev<24*60*60e3)return 'duplicate';
 const key=await kickPublicKey(),v=createVerify('RSA-SHA256');v.update(`${id}.${ts}.${raw}`);v.end();if(!v.verify(key,sig,'base64'))return false;
 kickWebhookSeen.set(id,Date.now());for(const [k,t] of kickWebhookSeen)if(Date.now()-t>24*60*60e3)kickWebhookSeen.delete(k);return true;
}


function oauthBaseForRequest(req){
 const proto=String(req?.headers?.['x-forwarded-proto']||'').split(',')[0].trim()||(CLOUD_MODE?'https':'http');
 const host=requestHost(req);
 if(CLOUD_MODE&&host&&!['localhost','127.0.0.1','::1'].includes(host.split(':')[0]))return `${proto}://${host}`;
 return OAUTH_BASE;
}
function oauthRedirectFor(platform,req){const base=oauthBaseForRequest(req);return platform==='twitch'?`${base}/oauth/twitch/callback`:`${base}/oauth/${platform}/callback`}
async function beginBrokerOAuth(platform,req,res,ownerId,asJson=false){
 if(!AUTH_SERVICE_URL)return callbackPage(res,false,'GREÑA Auth todavía no está configurado por el administrador.');
 if(!authService.reachable||Date.now()-Number(authService.checkedAt||0)>5*60e3)await loadAuthServiceConfig();
 if(!isBrokerProvider(platform))return callbackPage(res,false,`GREÑA Auth todavía no tiene ${platform} habilitado.`);
 const state=b64url(randomBytes(24)),redirect=oauthRedirectFor(platform,req);let verifier='',challenge='';
 if(platform==='tiktok'){verifier=b64url(randomBytes(48));challenge=createHash('sha256').update(verifier).digest('hex')}
 if(platform==='kick'){verifier=b64url(randomBytes(48));challenge=b64url(createHash('sha256').update(verifier).digest())}
 if(ownerId!==activeUserId||sessionUser(req)?.id!==ownerId)return callbackPage(res,false,'La sesión cambió. Vuelve a iniciar la vinculación.');
  oauthState.set(state,{platform,verifier,created:Date.now(),userId:ownerId,mode:'grena-auth',redirect});
 const u=new URL(`${AUTH_SERVICE_URL}/v1/authorize/${platform}`);u.searchParams.set('redirect_uri',redirect);u.searchParams.set('state',state);if(challenge)u.searchParams.set('code_challenge',challenge);
 if(asJson)return json(res,200,{ok:true,url:u.toString()});
 res.writeHead(302,{location:u});res.end();
}
function twitchDevicePage(res,session){
 const id=encodeURIComponent(session.id),verify=String(session.verificationUri||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
 const code=String(session.userCode||'').replace(/[<>&"]/g,'');
 res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
 res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GREÑA · Conectar Twitch</title><style>*{box-sizing:border-box}body{margin:0;background:#080a0f;color:#fff;font-family:Segoe UI,Arial,sans-serif;display:grid;place-items:center;min-height:100vh;padding:28px}.card{width:min(560px,100%);background:#11141d;border:1px solid #282d3b;border-radius:24px;padding:30px;text-align:center;box-shadow:0 25px 70px #0008}.logo{font-size:46px}.muted{color:#aab1c3;line-height:1.55}.code{font-size:34px;font-weight:900;letter-spacing:7px;margin:22px 0;padding:16px;border-radius:16px;background:#0b0e15;border:1px solid #32394b}.btn{display:inline-block;background:#9147ff;color:#fff;text-decoration:none;font-weight:800;border-radius:13px;padding:14px 22px;margin-top:4px}.state{margin-top:22px;padding:13px;border-radius:12px;background:#0b0e15;color:#c8cede}.ok{color:#71f0a6}.bad{color:#ff8585}</style><div class="card"><div class="logo">◈</div><h1>Conectar Twitch</h1><p class="muted">Twitch usa autorización por dispositivo. No necesitas Client Secret y GREÑA nunca te pedirá uno.</p><div class="code">${code}</div><a class="btn" href="${verify}" target="_blank" rel="noopener">Abrir Twitch y autorizar</a><p class="muted">Si Twitch te pide un código, usa el que aparece arriba. Esta ventana terminará sola cuando autorices la cuenta.</p><div id="state" class="state">Esperando autorización…</div></div><script>const id='${id}';async function tick(){try{const r=await fetch('/api/twitch/device/status?id='+id,{cache:'no-store'}),d=await r.json();const el=document.getElementById('state');if(!r.ok||!d.ok)throw Error(d.error||'No se pudo comprobar Twitch');if(d.status==='connected'){el.className='state ok';el.textContent=d.message||'✓ Twitch conectado';setTimeout(()=>window.close(),1400);return}if(d.status==='error'||d.status==='expired'){el.className='state bad';el.textContent=d.message||'La autorización no pudo completarse.';return}el.textContent=d.message||'Esperando autorización…'}catch(e){document.getElementById('state').textContent=e.message}setTimeout(tick,1200)}tick();</script>`);
}
async function pollTwitchDeviceSession(id){
 const session=twitchDeviceSessions.get(id);if(!session)return;
 while(twitchDeviceSessions.get(id)===session&&session.status==='pending'&&Date.now()<session.expiresAt){
  await new Promise(r=>setTimeout(r,Math.max(2,Number(session.interval||5))*1000));
  if(session.status!=='pending'||Date.now()>=session.expiresAt)break;
  try{
   const r=await fetch('https://id.twitch.tv/oauth2/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},body:new URLSearchParams({client_id:oauthConfig.twitch.clientId,scopes:TWITCH_SCOPES,device_code:session.deviceCode,grant_type:'urn:ietf:params:oauth:grant-type:device_code'})});
   const d=await r.json().catch(()=>({}));
   if(!r.ok){const msg=String(d.message||d.error_description||d.error||'');if(/authorization_pending/i.test(msg))continue;if(/slow_down/i.test(msg)){session.interval=Math.min(30,Number(session.interval||5)+5);continue}throw Error(msg||`Twitch OAuth HTTP ${r.status}`)}
   if(!d.access_token)throw Error('Twitch no devolvió un access token.');
   await withAccountTransition(async()=>{
     if(!session.userId||session.userId!==activeUserId)throw Error('Cambiaste de cuenta GREÑA. Vuelve a conectar Twitch desde tu perfil actual.');
     savedAuth.twitch={...d,obtained_at:Date.now(),mode:'device-code-public'};await persistAuth();await startTwitch(d.access_token);
     session.status='connected';session.account=twitchCfg?.displayName||twitchCfg?.login||'';session.message=`✓ Twitch conectado como ${session.account||'tu cuenta'}.`;
   });
   setTimeout(()=>{if(twitchDeviceSessions.get(id)===session)twitchDeviceSessions.delete(id)},5*60*1000);return;
  }catch(e){session.status='error';session.message=e?.message||String(e);return}
 }
 if(session.status==='pending'){session.status='expired';session.message='El código de Twitch venció. Pulsa Conectar Twitch otra vez.'}
}
async function beginTwitchDeviceOAuth(res,ownerId,req){
 const clientId=String(oauthConfig.twitch?.clientId||'').trim();if(!clientId)return callbackPage(res,false,'GREÑA no tiene configurado el Client ID público de Twitch.');
 const r=await fetch('https://id.twitch.tv/oauth2/device',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},body:new URLSearchParams({client_id:clientId,scopes:TWITCH_SCOPES})});
 const d=await r.json().catch(()=>({}));if(!r.ok||!d.device_code)throw Error(d.message||d.error_description||d.error||`Twitch Device OAuth HTTP ${r.status}`);
 if(ownerId!==activeUserId||sessionUser(req)?.id!==ownerId)return callbackPage(res,false,'La sesión GREÑA cambió. Vuelve a vincular Twitch.');
  const id=b64url(randomBytes(24)),session={id,userId:ownerId,deviceCode:d.device_code,userCode:d.user_code||'',verificationUri:d.verification_uri||`https://www.twitch.tv/activate?public=true&device-code=${encodeURIComponent(d.user_code||'')}`,interval:Math.max(2,Number(d.interval||5)),expiresAt:Date.now()+Math.max(60,Number(d.expires_in||1800))*1000,status:'pending',message:'Esperando que autorices GREÑA en Twitch…'};
 twitchDeviceSessions.set(id,session);void pollTwitchDeviceSession(id);return twitchDevicePage(res,session);
}
async function beginOAuth(platform,req,res,asJson=false){
 const currentOwner=sessionUser(req);if(!currentOwner||currentOwner.id!==activeUserId)return callbackPage(res,false,'Inicia sesión en tu propia cuenta GREÑA antes de vincular plataformas.');
 if(platform==='youtube'){
  // Comprobar la configuración REAL cada vez: evita un estado OAuth obsoleto si el Worker fue activado con GREÑA abierta.
  if(AUTH_SERVICE_URL)await loadAuthServiceConfig();
  if(isBrokerProvider('youtube'))return beginBrokerOAuth('youtube',req,res,currentOwner.id);
  if(!configured('youtube'))return callbackPage(res,false,authService.lastError?'YouTube: no se pudo consultar GREÑA Auth ('+authService.lastError+').':'YouTube no está habilitado en GREÑA Auth. Comprueba la configuración de Cloudflare.');
  const owner=sessionUser(req);if(!owner)return callbackPage(res,false,'Inicia sesión en GREÑA primero.');
  const state=b64url(randomBytes(32));const redirect=oauthRedirectFor('youtube',req);
  oauthState.set(state,{platform:'youtube',created:Date.now(),userId:owner.id,redirect});
  const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');u.search=new URLSearchParams({client_id:process.env.GRENA_YOUTUBE_CLIENT_ID,redirect_uri:redirect,response_type:'code',scope:'https://www.googleapis.com/auth/youtube.readonly',access_type:'offline',prompt:'select_account consent',state});
  res.writeHead(302,{location:u.toString()});return res.end();
 }
 if(platform==='twitch')return beginTwitchDeviceOAuth(res,currentOwner.id,req);
 if(['tiktok','kick'].includes(platform)&&AUTH_SERVICE_URL)return beginBrokerOAuth(platform,req,res,currentOwner.id,asJson);
 if(!configured(platform))return callbackPage(res,false,'Esta plataforma todavía no tiene sus credenciales configuradas.');
 const state=b64url(randomBytes(24));const redirect=oauthRedirectFor(platform,req);
 if(platform==='tiktok'){const verifier=b64url(randomBytes(48)),challenge=createHash('sha256').update(verifier).digest('hex');oauthState.set(state,{platform,verifier,created:Date.now(),userId:currentOwner.id,redirect});const u=new URL('https://www.tiktok.com/v2/auth/authorize/');u.search=new URLSearchParams({client_key:oauthConfig.tiktok.clientKey,response_type:'code',scope:'user.info.basic,user.info.profile',redirect_uri:redirect,state,code_challenge:challenge,code_challenge_method:'S256'});res.writeHead(302,{location:u});return res.end()}
 if(platform==='kick'){const verifier=b64url(randomBytes(48)),challenge=b64url(createHash('sha256').update(verifier).digest());oauthState.set(state,{platform,verifier,created:Date.now(),userId:currentOwner.id,redirect});const u=new URL('https://id.kick.com/oauth/authorize');
// Kick documenta una reescritura incorrecta de 127.0.0.1 -> localhost
// en su frontend OAuth. Insertar redirect antes de redirect_uri evita perder
// el callback configurado sin modificar la URL real de GREÑA.
const params=new URLSearchParams({response_type:'code',client_id:oauthConfig.kick.clientId});
if(/^http:\/\/127\.0\.0\.1(?::\d+)?\//i.test(redirect))params.set('redirect','127.0.0.1');
params.set('redirect_uri',redirect);params.set('scope',KICK_SCOPES);
params.set('state',state);params.set('code_challenge',challenge);params.set('code_challenge_method','S256');
u.search=params;if(asJson)return json(res,200,{ok:true,url:u.toString()});res.writeHead(302,{location:u});return res.end()}
 throw Error('Plataforma no compatible.');
}
function twitchImplicitCallback(res){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(`<!doctype html><meta charset="utf-8"><title>GREÑA · Twitch</title><body style="background:#090b10;color:white;font-family:Arial;text-align:center;padding:70px"><h2 id="t">Conectando Twitch…</h2><p id="m">Terminando la autorización.</p><script>(async()=>{try{const p=new URLSearchParams(location.hash.slice(1));const token=p.get('access_token'),state=p.get('state'),error=p.get('error');if(error)throw Error(p.get('error_description')||error);if(!token)throw Error('Twitch no devolvió el token de autorización.');const r=await fetch('/api/twitch/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token,state})});const d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'No se pudo conectar Twitch');document.getElementById('t').textContent='✓ Twitch conectado';document.getElementById('m').textContent=d.message||'Ya puedes cerrar esta ventana.';setTimeout(()=>window.close(),1400)}catch(e){document.getElementById('t').textContent='No se pudo conectar';document.getElementById('m').textContent=e.message}})()</script></body>`)}
async function finishBrokerOAuth(platform,code,s,res){
 const d=await authServiceFetch(`/v1/exchange/${platform}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code,redirect_uri:s.redirect||oauthRedirectFor(platform),...(s.verifier?{code_verifier:s.verifier}:{})})});
 const tok=d.tokens||d;if(!tok.access_token)throw Error(`GREÑA Auth no devolvió un access token de ${platform}.`);
 if(platform==='tiktok'){
  // Sandbox puede autorizar Login Kit con user.info.basic sin entregar `username`.
  // Primero intentamos el perfil completo; si TikTok rechaza `username`, repetimos solo con campos básicos.
  const headers={Authorization:`Bearer ${tok.access_token}`};
  let r=await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,username',{headers});
  let info=await r.json().catch(()=>({}));
  if(!r.ok||(info.error?.code&&info.error.code!=='ok')){
   r=await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',{headers});
   info=await r.json().catch(()=>({}));
  }
  if(!r.ok||(info.error?.code&&info.error.code!=='ok'))throw Error(`TikTok perfil: ${info.error?.message||info.error?.code||`HTTP ${r.status}`}`);
  const u=info.data?.user||{},username=String(u.username||'').trim(),openId=String(u.open_id||'').trim();
  if(!openId&&!u.display_name)throw Error('TikTok autorizó GREÑA, pero no devolvió datos de identidad del perfil.');
  const displayName=String(u.display_name||username||'Cuenta TikTok').trim();
  savedAuth.tiktok={...tok,username,openId,displayName,avatar:u.avatar_url||'',obtained_at:Date.now(),mode:'grena-auth'};
  await persistAuth();
  // El motor LIVE sí necesita @usuario. El login, en cambio, no debe fallar si Sandbox aún no lo entrega.
  if(username){await syncCreatorAccount('tiktok',username);await connectTikTokLive(username).catch(()=>{});return callbackPage(res,true,`TikTok conectado como @${username}.`)}
  setStatus('tiktok',false,`${displayName} · cuenta vinculada · falta @usuario para LIVE`,displayName);
  return callbackPage(res,true,`TikTok conectado como ${displayName}. La cuenta quedó vinculada; el @usuario se activará para LIVE cuando TikTok entregue user.info.profile.`)
 }
 if(platform==='youtube'){
  const response=await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',{headers:{Authorization:'Bearer '+tok.access_token}});
  const details=await response.json().catch(()=>({}));
  if(!response.ok||!details.items?.length)throw Error('Google autorizó GREÑA, pero no se pudo consultar el canal de YouTube.');
  const channel=details.items[0];
  savedAuth.youtube={...tok,refresh_token:tok.refresh_token||savedAuth.youtube?.refresh_token||'',expires_at:Date.now()+Number(tok.expires_in||3600)*1000,channelId:channel.id,displayName:channel.snippet?.title||'YouTube',avatar:channel.snippet?.thumbnails?.default?.url||'',mode:'grena-auth'};
  await persistAuth();setStatus('youtube',true,'YouTube · cuenta vinculada',savedAuth.youtube.displayName);
  return callbackPage(res,true,'YouTube vinculado: '+savedAuth.youtube.displayName);
 }
 if(platform==='twitch'){
  savedAuth.twitch={...tok,obtained_at:Date.now(),mode:'grena-auth'};await persistAuth();await startTwitch(tok.access_token);return callbackPage(res,true,`Twitch conectado como ${twitchCfg?.displayName||twitchCfg?.login||'tu cuenta'}.`)
 }
 if(platform==='kick'){
  const me=await kickCurrentUser(tok.access_token);
  const own=await kickCurrentChannel(tok.access_token);
  const username=own.slug||me.username;if(!username)throw Error('Kick autorizó GREÑA, pero no pude identificar el slug del canal de la cuenta.');
  const userId=own.broadcasterId||me.id;
  savedAuth.kick={...tok,username,displayName:me.displayName||own.displayName||username,slug:username,userId,avatar:me.avatar,obtained_at:Date.now(),mode:'grena-auth'};autoPrefs.enabled=true;autoPrefs.counterKick=`https://kick.com/${username}`;autoPrefs.counterKickEnabled=true;await Promise.all([persistAuth(),persistAutoPrefs()]);await syncCreatorAccount('kick',username);setStatus('kick',true,`${username} · cuenta vinculada`,username);startKickPolling();startKickEventRetryLoop();notifyChatProfile(activeUserId).catch(()=>{});return callbackPage(res,true,`Kick conectado como ${username}.`)
 }
 throw Error('Plataforma no compatible con GREÑA Auth.');
}
async function finishOAuth(platform,url,res,req){const code=url.searchParams.get('code'),state=url.searchParams.get('state'),err=url.searchParams.get('error');if(err)throw Error(url.searchParams.get('error_description')||err);const s=oauthState.get(state);oauthState.delete(state);if(!s||s.platform!==platform||Date.now()-s.created>10*60e3)throw Error('La sesión de autorización expiró. Inténtalo de nuevo.');const owner=sessionUser(req);// OAuth abierto en Chrome: Chrome no comparte las cookies de Electron. El state impredecible, de un solo uso,
 // con caducidad y asociado al GREÑA ID activo autoriza este callback únicamente para YouTube por broker.
 if(!oauthCallbackBelongsToProfile({platform,state:s,activeUserId,sessionUserId:owner?.id}))throw Error('La autorización pertenece a otra sesión GREÑA. Inicia de nuevo desde tu cuenta.');if(s.mode==='grena-auth')return await finishBrokerOAuth(platform,code,s,res);const redirect=s.redirect||oauthRedirectFor(platform);if(platform==='youtube'){
  const tok=await postForm('https://oauth2.googleapis.com/token',{code,client_id:process.env.GRENA_YOUTUBE_CLIENT_ID,client_secret:process.env.GRENA_YOUTUBE_CLIENT_SECRET,redirect_uri:redirect,grant_type:'authorization_code'});
  const response=await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',{headers:{Authorization:'Bearer '+tok.access_token}});
  const details=await response.json();if(!response.ok||!details.items?.length)throw Error('No se pudo consultar tu canal de YouTube.');
  const channel=details.items[0];
  savedAuth.youtube={access_token:tok.access_token,refresh_token:tok.refresh_token||savedAuth.youtube?.refresh_token||'',expires_at:Date.now()+Number(tok.expires_in||3600)*1000,channelId:channel.id,displayName:channel.snippet?.title||'YouTube',avatar:channel.snippet?.thumbnails?.default?.url||''};
  await persistAuth();setStatus('youtube',true,'YouTube · cuenta vinculada',savedAuth.youtube.displayName);
  return callbackPage(res,true,'YouTube vinculado: '+savedAuth.youtube.displayName);
 }
 if(platform==='tiktok'){const tok=await postForm('https://open.tiktokapis.com/v2/oauth/token/',{client_key:oauthConfig.tiktok.clientKey,client_secret:oauthConfig.tiktok.clientSecret,code,grant_type:'authorization_code',redirect_uri:redirect,code_verifier:s.verifier});const headers={Authorization:`Bearer ${tok.access_token}`};let r=await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,username',{headers}),d=await r.json().catch(()=>({}));if(!r.ok||(d.error?.code&&d.error.code!=='ok')){r=await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',{headers});d=await r.json().catch(()=>({}))}if(!r.ok||(d.error?.code&&d.error.code!=='ok'))throw Error(`TikTok perfil: ${d.error?.message||d.error?.code||`HTTP ${r.status}`}`);const u=d.data?.user||{},username=String(u.username||'').trim(),openId=String(u.open_id||'').trim(),displayName=String(u.display_name||username||'Cuenta TikTok').trim();if(!openId&&!u.display_name)throw Error('TikTok autorizó GREÑA, pero no devolvió datos de identidad del perfil.');savedAuth.tiktok={...tok,username,openId,displayName,avatar:u.avatar_url||'',obtained_at:Date.now()};await persistAuth();if(username){await syncCreatorAccount('tiktok',username);await connectTikTokLive(username).catch(()=>{});return callbackPage(res,true,`TikTok conectado como @${username}.`)}setStatus('tiktok',false,`${displayName} · cuenta vinculada · falta @usuario para LIVE`,displayName);return callbackPage(res,true,`TikTok conectado como ${displayName}. La cuenta quedó vinculada; el @usuario se activará para LIVE cuando TikTok entregue user.info.profile.`)}
 if(platform==='kick'){const tok=await postForm('https://id.kick.com/oauth/token',{grant_type:'authorization_code',code,client_id:oauthConfig.kick.clientId,client_secret:oauthConfig.kick.clientSecret,redirect_uri:redirect,code_verifier:s.verifier});const me=await kickCurrentUser(tok.access_token).catch(()=>({}));const own=await kickCurrentChannel(tok.access_token).catch(()=>({}));const resolvedSlug=own.slug||me.username||currentKickSlug();savedAuth.kick={...tok,username:resolvedSlug,slug:resolvedSlug,userId:own.broadcasterId||me.id||'',displayName:me.displayName||own.displayName||resolvedSlug,avatar:me.avatar||'',obtained_at:Date.now()};if(savedAuth.kick.username){autoPrefs.enabled=true;autoPrefs.counterKick=`https://kick.com/${savedAuth.kick.username}`;autoPrefs.counterKickEnabled=true}await Promise.all([persistAuth(),persistAutoPrefs()]);if(savedAuth.kick.username)await syncCreatorAccount('kick',savedAuth.kick.username);setStatus('kick',true,`${savedAuth.kick.username||'Kick'} · cuenta vinculada`,savedAuth.kick.username||'Kick');startKickPolling();startKickEventRetryLoop();notifyChatProfile(activeUserId).catch(()=>{});return callbackPage(res,true,'Kick quedó vinculado a GREÑA.')}
 if(platform==='twitch')return twitchImplicitCallback(res)
 throw Error('Plataforma no compatible.');}


async function stopProfileRuntime(){
  try{if(tiktok)tiktok.disconnect()}catch{} tiktok=null;
  try{if(tiktokLoginContext)await tiktokLoginContext.close()}catch{} tiktokLoginContext=null;
  {const oldCounter=counterTikTok;counterTikTok=null;clearTikTokCounterTimers();counterTikTokLastSignalAt=0;counterTikTokPollFailures=0;try{if(oldCounter)oldCounter.disconnect()}catch{}} counterTikTokUser='';
  if(counterTwitchTimer)clearInterval(counterTwitchTimer);counterTwitchTimer=null;counterTwitchLogin='';
  if(twitchViewerTimer)clearInterval(twitchViewerTimer);twitchViewerTimer=null;
  if(twitchValidationTimer)clearInterval(twitchValidationTimer);twitchValidationTimer=null;
  twitchCfg=null;try{twitchWS?.close()}catch{}twitchWS=null;
  if(kickViewerTimer)clearInterval(kickViewerTimer);kickViewerTimer=null;
  if(kickEventRetryTimer)clearInterval(kickEventRetryTimer);kickEventRetryTimer=null;
  kickAppToken='';kickTokenExpiresAt=0;
  for(const p of ['tiktok','twitch','kick','starvios']){viewers[p]=0;viewerMeta[p].lastGood=0;viewerMeta[p].lastGoodAt=0;viewerMeta[p].source='waiting'}
  kickViewerStabilizer.reset();
  for(const p of ['tiktok','twitch','kick','starvios'])bridgeRuntime[p]=false;
  for(const p of ['tiktok','twitch','kick','starvios'])status[p]={connected:false,label:'No conectado',account:''};
  starviosLive={live:false,known:false,updatedAt:Date.now()};
  starviosRealEventAt=0;starviosLastRealKind='';starviosLastRealNameAvailable=false;
  activityHistory.splice(0);recentAlerts.clear();pushViewers();pushStatus();
}
async function notifyChatProfile(userId=activeUserId){
  try{await fetch('http://127.0.0.1:8788/api/profile-reload',{method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify({userId:String(userId||'')})})}catch{}
}
async function activateProfile(userId,{restart=true}={}){
  disconnectPrivateSockets();
  const user=usersStore.users.find(u=>u.id===String(userId||''));if(!user)throw Error('Perfil de GREÑA no encontrado.');
  if(restart)await stopProfileRuntime();
  await loadProfileState(user.id);
  await loadFollowerGoalsForProfile();
  await notifyChatProfile(user.id);
  await syncAllCreatorAccounts();
  broadcast({type:'profile-changed',profile:publicUser(user)});
  broadcast({type:'counter-settings',settings:publicCounterSettings()});
  broadcast({type:'social-settings',settings:socialSettings});
  if(restart){
    setTimeout(async()=>{
      try{await restoreTwitchSession()}catch(e){console.warn('Twitch perfil:',e?.message||e)}
      try{await ensureTikTokLiveAuto()}catch{}
      try{await ensureCountersAuto()}catch{}
      try{if((isBrokerProvider('kick')||oauthConfig.kick?.clientId&&oauthConfig.kick?.clientSecret)&&currentKickSlug())startKickPolling();if(savedAuth.kick?.access_token)startKickEventRetryLoop()}catch{}
    },80);
  }
  return user;
}
async function deactivateProfile(){disconnectPrivateSockets();await stopProfileRuntime();await loadProfileState('');await loadFollowerGoalsForProfile();await notifyChatProfile('');broadcast({type:'profile-changed',profile:null});broadcast({type:'counter-settings',settings:publicCounterSettings()});broadcast({type:'social-settings',settings:socialSettings})}
async function persistUsers(){await safeWriteJson(USERS_FILE,usersStore)}
function accountPayload(user){return {ok:true,authenticated:!!user,user:accountUser(user),activeUserId:user?activeUserId:null,active:!!user&&user.id===activeUserId,needsRecoveryEmail:!!user&&!user.email,mailConfigured:mailConfigured()}}
// El registro central de licencias no toca las credenciales de streaming ni los perfiles locales.
const licensing=await makeLicensing({
 cloud:CLOUD_MODE,dataDir:DATA_DIR,profileFile,activeUser:sessionUser,readBody,
 remoteUrl:!CLOUD_MODE?String(process.env.GRENA_LICENSE_URL||packagedPublicConfig.licenseServiceUrl||'').trim().replace(/\/+$/,''):'',
 onFishCredentialsChanged:async userId=>{
   if(!userId||userId!==activeUserId)return;
   try{
     const r=await fetch('http://127.0.0.1:8788/api/fish-credentials-reload',{
       method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},
       body:JSON.stringify({profileId:userId}),signal:AbortSignal.timeout(1800)
     });
     if(!r.ok)console.warn('[GREÑA Fish] Motor de voz no confirmó actualización de clave.');
   }catch{ /* El chat no estaba abierto; al iniciarlo leerá la clave más reciente. */ }
 }
});
if(!CLOUD_MODE){const licenseBeat=setInterval(()=>{if(activeUserId)licensing.heartbeat(activeUserId).catch(e=>console.warn('[GREÑA licencia]',e?.message||e))},60000);licenseBeat.unref?.()}


// ===== GREÑA CAM ROOM · SALAS DE CÁMARA PARA OBS =====
// Toda sala de Cam Room se crea para invitados externos. El panel principal sigue
// siendo local en 127.0.0.1:8787; solo el gateway limitado de Cam Room (8790)
// se publica mediante HTTPS.
const CAM_GATEWAY_HOST='127.0.0.1', CAM_GATEWAY_PORT=Number(process.env.GRENA_CAM_GATEWAY_PORT||8790), CAM_HOST_GRACE_MS=Math.max(5000,Number(process.env.GRENA_CAM_HOST_GRACE_MS||45000)||45000);
let camGatewayReady=false,camGatewayLastError='';
let camTunnelProcess=null,camTunnelUrl='',camTunnelStartPromise=null,camTunnelRestartTimer=null;
function camId(prefix='c'){return `${prefix}_${randomBytes(9).toString('base64url')}`}
function camToken(bytes=24){return randomBytes(bytes).toString('base64url')}
function camCleanBase(v=''){
 const raw=String(v||'').trim().replace(/\/+$/,'');if(!raw)return '';
 try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol))return '';return `${u.protocol}//${u.host}${u.pathname==='/'?'':u.pathname.replace(/\/+$/,'')}`}catch{return ''}
}
function camRequestBase(req){const fp=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim(),proto=fp||'http',host=String(req.headers['x-forwarded-host']||req.headers.host||`127.0.0.1:${PORT}`).split(',')[0].trim();return `${proto}://${host}`}
function camRoomByInvite(token){const t=String(token||'');for(const r of camRooms.values())if(r.active&&r.inviteToken===t)return r;return null}
function camParticipantObsToken(room,participantId){if(!room)return '';room.obsTokens=room.obsTokens&&typeof room.obsTokens==='object'?room.obsTokens:{};const pid=String(participantId||'');if(!pid)return '';if(!room.obsTokens[pid])room.obsTokens[pid]=camToken(24);return room.obsTokens[pid]}
function camRoomByObs(id,token,participantId){const r=camRooms.get(String(id||''));if(!r?.active)return null;const want=camParticipantObsToken(r,participantId);return want&&want===String(token||'')?r:null}
function camPeersFor(roomId){let m=camRoomPeers.get(roomId);if(!m){m=new Map();camRoomPeers.set(roomId,m)}return m}
function camParticipantList(roomId){return [...camPeersFor(roomId).values()].filter(x=>x.role==='host'||x.role==='guest').map(x=>({participantId:x.participantId,peerId:x.peerId,name:x.name,role:x.role,joinedAt:x.joinedAt,audioEnabled:!!x.audioEnabled,videoEnabled:!!x.videoEnabled,pinProtected:true})).sort((a,b)=>a.joinedAt-b.joinedAt)}
function camValidPin(pin){return /^\d{4,8}$/.test(String(pin||''))}
function camPinHash(roomId,participantId,pin){return createHash('sha256').update(`${roomId}:${participantId}:${String(pin||'')}`).digest('hex')}
function camIceServers(){
 const servers=[{urls:['stun:stun.l.google.com:19302','stun:stun1.l.google.com:19302']}];
 const urls=String(process.env.GRENA_TURN_URL||'').split(',').map(x=>x.trim()).filter(Boolean);
 if(urls.length)servers.push({urls,username:String(process.env.GRENA_TURN_USERNAME||''),credential:String(process.env.GRENA_TURN_CREDENTIAL||'')});
 return servers;
}
function camIsLocalBase(v=''){try{return ['127.0.0.1','localhost','::1'].includes(new URL(String(v)).hostname)}catch{return true}}
async function camFileExists(file){try{await access(file);return true}catch{return false}}
function camCloudflaredAsset(){
 if(process.platform==='win32')return process.arch==='ia32'?'cloudflared-windows-386.exe':'cloudflared-windows-amd64.exe';
 if(process.platform==='linux')return process.arch==='arm64'?'cloudflared-linux-arm64':process.arch==='arm'?'cloudflared-linux-arm':'cloudflared-linux-amd64';
 return '';
}
// FIX4: versión fija + SHA-256 oficial (https://github.com/cloudflare/cloudflared/releases/tag/2026.9.1).
// Antes se descargaba "latest" sin verificar nada. Para actualizar: cambia CLOUDFLARED_VERSION y estos hashes.
const CLOUDFLARED_VERSION='2026.9.1';
const CLOUDFLARED_SHA256={
 'cloudflared-windows-amd64.exe':'2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712',
 'cloudflared-windows-386.exe':'11b6e4b2d306950bd87e7caa4deee8e80a32d71ffee555a96237a76651eeae4c',
 'cloudflared-linux-amd64':'03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc',
 'cloudflared-linux-386':'5d66134cf7646cb98f33aeee7bcc8b97d8feacd76db279f5903f9585226e0922',
 'cloudflared-linux-arm':'093ffa3638ab2b636de63c43a8c68f96a69cf71f9699dd8277a91b160b0f4fc0',
 'cloudflared-linux-arm64':'3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3'
};
const camCloudflaredVerified=new Set();
const camSha256=buf=>createHash('sha256').update(buf).digest('hex');
async function camEnsureCloudflared(){
 const custom=String(process.env.GRENA_CLOUDFLARED_PATH||'').trim();
 if(custom){if(await camFileExists(custom))return custom;throw Error('GRENA_CLOUDFLARED_PATH apunta a un archivo que no existe.');}
 const name=process.platform==='win32'?'cloudflared.exe':'cloudflared';
 const asset=camCloudflaredAsset();
 const overrideUrl=String(process.env.GRENA_CLOUDFLARED_DOWNLOAD_URL||'').trim();
 const expected=overrideUrl?String(process.env.GRENA_CLOUDFLARED_SHA256||'').trim().toLowerCase():(CLOUDFLARED_SHA256[asset]||'');
 const manual=join(APP_ROOT,name),target=join(DATA_DIR,name);
 if(await camFileExists(manual))return manual; // colocado a mano junto al programa: lo elige el usuario
 if(await camFileExists(target)){
  if(!expected||camCloudflaredVerified.has(target))return target;
  if(camSha256(await readFile(target))===expected){camCloudflaredVerified.add(target);return target}
  console.warn('[cloudflared] El binario guardado no coincide con la versión verificada; se vuelve a descargar.');
 }
 if(!asset)throw Error('Esta plataforma necesita cloudflared instalado manualmente para crear salas externas.');
 if(!expected)throw Error('Para usar GRENA_CLOUDFLARED_DOWNLOAD_URL define también GRENA_CLOUDFLARED_SHA256 (hash SHA-256 esperado).');
 const url=overrideUrl||`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset}`;
 const tmp=`${target}.${process.pid}.download`;
 await mkdir(dirname(target),{recursive:true});
 let r;try{r=await fetch(url,{redirect:'follow'})}catch(e){throw Error(`No se pudo descargar cloudflared: ${e?.message||e}`)}
 if(!r.ok)throw Error(`No se pudo descargar cloudflared (HTTP ${r.status}).`);
 const data=Buffer.from(await r.arrayBuffer());
 if(data.length<500000)throw Error('La descarga de cloudflared llegó incompleta.');
 if(camSha256(data)!==expected)throw Error('La descarga de cloudflared no coincide con el SHA-256 esperado. Se descartó por seguridad.');
 await writeFile(tmp,data);await unlink(target).catch(()=>{});await rename(tmp,target);if(process.platform!=='win32')await chmod(target,0o755).catch(()=>{});
 camCloudflaredVerified.add(target);return target;
}
function camExtractTunnelUrl(text=''){const m=String(text).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/ig);return m?.[0]?.replace(/\/$/,'')||''}
function camActiveRooms(){return [...camRooms.values()].filter(r=>r.active)}
function camStopTunnel(){
 clearTimeout(camTunnelRestartTimer);camTunnelRestartTimer=null;
 const p=camTunnelProcess;camTunnelProcess=null;
 if(p&&p.exitCode===null)try{p.kill()}catch{}
 if(!camCleanBase(process.env.GRENA_PUBLIC_URL))camTunnelUrl='';
}
function camScheduleTunnelRestart(){
 if(camTunnelRestartTimer||!camActiveRooms().length||camCleanBase(process.env.GRENA_PUBLIC_URL))return;
 camTunnelRestartTimer=setTimeout(()=>{camTunnelRestartTimer=null;camEnsureExternalAccess().catch(e=>{camGatewayLastError=e?.message||String(e);camScheduleTunnelRestart()})},2500);
}
async function camStartQuickTunnel(){
 if(!camGatewayReady)throw Error(camGatewayLastError||'El gateway externo de Cam Room todavía no está listo.');
 const exe=await camEnsureCloudflared();
 return await new Promise((resolve,reject)=>{
  let settled=false,buffer='';
  const p=spawn(exe,['tunnel','--url',`http://${CAM_GATEWAY_HOST}:${CAM_GATEWAY_PORT}`,'--no-autoupdate'],{cwd:APP_ROOT,windowsHide:true,stdio:['ignore','pipe','pipe']});
  camTunnelProcess=p;
  const fail=err=>{if(settled)return;settled=true;clearTimeout(timer);try{p.kill()}catch{};if(camTunnelProcess===p)camTunnelProcess=null;reject(err instanceof Error?err:Error(String(err)))};
  const parse=chunk=>{buffer=(buffer+String(chunk||'')).slice(-12000);const found=camExtractTunnelUrl(buffer);if(found&&!settled){settled=true;clearTimeout(timer);camTunnelUrl=found;camGatewayLastError='';resolve(found)}};
  p.stdout?.on('data',parse);p.stderr?.on('data',parse);
  p.on('error',e=>fail(Error(`No se pudo iniciar cloudflared: ${e?.message||e}`)));
  p.on('exit',(code)=>{if(camTunnelProcess===p)camTunnelProcess=null;const wasUrl=camTunnelUrl;if(wasUrl&&!camCleanBase(process.env.GRENA_PUBLIC_URL))camTunnelUrl='';if(!settled)fail(Error(`cloudflared se cerró antes de crear el enlace externo${code!=null?` (código ${code})`:''}.`));else camScheduleTunnelRestart()});
  const timer=setTimeout(()=>fail(Error('Cloudflare tardó demasiado en crear el enlace HTTPS de la sala.')),30000);
 });
}
async function camEnsureExternalAccess(){
 const fixed=camCleanBase(process.env.GRENA_PUBLIC_URL);
 if(fixed&&!camIsLocalBase(fixed)&&fixed.startsWith('https://')){camTunnelUrl=fixed;return fixed}
 if(camTunnelUrl&&!camIsLocalBase(camTunnelUrl)&&camTunnelUrl.startsWith('https://')&&(!camTunnelProcess||camTunnelProcess.exitCode===null))return camTunnelUrl;
 if(camTunnelStartPromise)return camTunnelStartPromise;
 camTunnelStartPromise=camStartQuickTunnel();
 try{return await camTunnelStartPromise}finally{camTunnelStartPromise=null}
}
// No reutilizar URLs de túneles temporales que ya no estén activos.
function camBaseForRoom(room,req){return camCleanBase(camTunnelUrl)||camCleanBase(process.env.GRENA_PUBLIC_URL)||camRequestBase(req)}
// Validar el gateway externo: una URL HTTPS no prueba acceso de invitados.
async function camProbeExternalGateway(base,attempts=3){
  const url=camCleanBase(base);
  if(!url.startsWith('https://')||camIsLocalBase(url))throw Error('Cam Room necesita un gateway HTTPS externo.');
  let failure='sin respuesta';
  for(let i=0;i<attempts;i++){
    const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),4000);
    try{
      const r=await fetch(url+'/health',{cache:'no-store',signal:ac.signal});
      const data=await r.json().catch(()=>({}));
      if(r.ok&&data?.ok===true&&data?.app==='GREÑA Cam Gateway')return true;
      failure='HTTP '+r.status+' (no corresponde al gateway de GREÑA)';
    }catch(e){failure=String(e?.message||e).slice(0,160)}finally{clearTimeout(timer)}
    if(i+1<attempts)await new Promise(done=>setTimeout(done,1250));
  }
  throw Error('El enlace HTTPS de Cam Room no responde desde internet. Diagnóstico: '+failure);
}
function camHostPayload(room,req){if(!room)return null;const base=camBaseForRoom(room,req),externalReady=!!base&&base.startsWith('https://')&&!camIsLocalBase(base)&&room.lastProbeOk===true&&camCleanBase(room.publicBaseUrl)===base;return {id:room.id,code:room.code,createdAt:room.createdAt,active:room.active,publicBaseUrl:externalReady?base:'',externalReady,inviteToken:room.inviteToken,obsToken:room.obsToken,inviteUrl:`${base}/cam-join.html?invite=${encodeURIComponent(room.inviteToken)}`,localBase:`http://127.0.0.1:${PORT}`}}
function camPublicPeer(x){return {peerId:x.peerId,participantId:x.participantId,name:x.name,role:x.role}}
function camSend(ws,payload){if(ws?.readyState===WebSocket.OPEN)try{ws.send(JSON.stringify(payload))}catch{}}
function camPermissionsFor(a,b){
 if(!a||!b)return {send:false,receive:false};
 if(a.role==='obs')return {send:false,receive:(b.role==='host'||b.role==='guest')&&b.participantId===a.targetParticipantId};
 if(b.role==='obs')return {send:(a.role==='host'||a.role==='guest')&&a.participantId===b.targetParticipantId,receive:false};
 if(!['host','guest'].includes(a.role)||!['host','guest'].includes(b.role))return {send:false,receive:false};
 return {send:!!b.authorizedTargets?.has(a.participantId),receive:!!a.authorizedTargets?.has(b.participantId)};
}
function camCanPair(a,b){const ap=camPermissionsFor(a,b),bp=camPermissionsFor(b,a);return !!(ap.send||ap.receive||bp.send||bp.receive)}
function camPair(a,b,newPeerId=''){
 if(!camCanPair(a,b))return;
 let initiator=a.peerId===newPeerId?a:b;
 let answerer=initiator===a?b:a;
 if(a.role==='obs'){initiator=a;answerer=b}else if(b.role==='obs'){initiator=b;answerer=a}
 camSend(initiator.ws,{type:'cam:peer-available',peer:camPublicPeer(answerer),initiator:true,permissions:camPermissionsFor(initiator,answerer)});
 camSend(answerer.ws,{type:'cam:peer-available',peer:camPublicPeer(initiator),initiator:false,permissions:camPermissionsFor(answerer,initiator)});
}
function camBroadcastState(roomId){const participants=camParticipantList(roomId);for(const meta of camPeersFor(roomId).values())if(meta.role!=='obs')camSend(meta.ws,{type:'cam:room-state',participants})}
function camDropSocket(ws,{close=false}={}){
 const meta=camSocketMeta.get(ws);if(!meta)return;camSocketMeta.delete(ws);const peers=camPeersFor(meta.roomId);peers.delete(meta.peerId);
 for(const other of peers.values())camSend(other.ws,{type:'cam:peer-left',peerId:meta.peerId,participantId:meta.participantId});
 camBroadcastState(meta.roomId);if(meta.role==='host'){clearTimeout(camHostGraceTimers.get(meta.roomId));const timer=setTimeout(()=>{camHostGraceTimers.delete(meta.roomId);const room=camRooms.get(meta.roomId),hasHost=[...camPeersFor(meta.roomId).values()].some(x=>x.role==='host');if(room?.active&&!hasHost)camCloseRoom(room,'La sala se cerró porque el anfitrión se desconectó.')},CAM_HOST_GRACE_MS);camHostGraceTimers.set(meta.roomId,timer)}if(close)try{ws.close()}catch{}
}
function camCloseRoom(room,reason='Sala cerrada por el anfitrión'){
 if(!room)return;clearTimeout(camHostGraceTimers.get(room.id));camHostGraceTimers.delete(room.id);room.active=false;for(const meta of [...camPeersFor(room.id).values()]){camSend(meta.ws,{type:'cam:room-closed',reason});camSocketMeta.delete(meta.ws);try{meta.ws.close()}catch{}}camRoomPeers.delete(room.id);
 if(!camActiveRooms().length&&!camCleanBase(process.env.GRENA_PUBLIC_URL))setTimeout(()=>{if(!camActiveRooms().length)camStopTunnel()},250);
}
function camOwnerRoom(userId){return [...camRooms.values()].reverse().find(r=>r.ownerUserId===userId&&r.active)||null}
function camObsUrl(room,participantId,req){const base=camBaseForRoom(room,req),token=camParticipantObsToken(room,participantId);return `${base}/cam-source.html?room=${encodeURIComponent(room.id)}&participant=${encodeURIComponent(participantId)}&token=${encodeURIComponent(token)}`}
function camWsJoin(ws,req,msg){
 camDropSocket(ws);const role=String(msg.role||'');let room=null,name='',participantId='',targetParticipantId='';const peerId=camId('peer');
 if(role==='host'){
  const user=sessionUser(req);room=camRooms.get(String(msg.roomId||''));if(!user||!room?.active||room.ownerUserId!==user.id)return camSend(ws,{type:'cam:error',error:'Sala o sesión del anfitrión no válida.'});
  if(!camValidPin(msg.pin))return camSend(ws,{type:'cam:error',error:'Tu cámara necesita un PIN de 4 a 8 números.'});
  clearTimeout(camHostGraceTimers.get(room.id));camHostGraceTimers.delete(room.id);
  name=String(user.displayName||user.username||'Anfitrión').slice(0,40);participantId=`host_${room.id}`;
 }else if(role==='guest'){
  room=camRoomByInvite(msg.inviteToken);if(!room)return camSend(ws,{type:'cam:error',error:'La invitación no existe o ya venció.'});if(camParticipantList(room.id).length>=10)return camSend(ws,{type:'cam:error',error:'La sala llegó al máximo de 10 cámaras.'});
  if(!camValidPin(msg.pin))return camSend(ws,{type:'cam:error',error:'Crea un PIN de 4 a 8 números para proteger tu cámara.'});
  name=String(msg.name||'Invitado').trim().replace(/[<>]/g,'').slice(0,40)||'Invitado';
  const resume=String(msg.resumeParticipantId||'');participantId=/^guest_[A-Za-z0-9_-]{6,80}$/.test(resume)&&![...camPeersFor(room.id).values()].some(x=>x.participantId===resume)?resume:camId('guest');
 }else if(role==='obs'){
  targetParticipantId=String(msg.targetParticipantId||'');if(!targetParticipantId)return camSend(ws,{type:'cam:error',error:'Falta participante para OBS.'});room=camRoomByObs(msg.roomId,msg.obsToken,targetParticipantId);if(!room)return camSend(ws,{type:'cam:error',error:'Fuente OBS no autorizada.'});name='OBS';participantId=camId('obs');
 }else return camSend(ws,{type:'cam:error',error:'Rol de cámara no válido.'});
 const meta={ws,peerId,roomId:room.id,role,name,participantId,targetParticipantId,joinedAt:Date.now(),audioEnabled:!!msg.audioEnabled,videoEnabled:!!msg.videoEnabled,pinHash:(role==='host'||role==='guest')?camPinHash(room.id,participantId,msg.pin):'',authorizedTargets:new Set()};camSocketMeta.set(ws,meta);const peers=camPeersFor(room.id),existing=[...peers.values()];peers.set(peerId,meta);
 camSend(ws,{type:'cam:joined',peerId,participantId,room:{id:room.id,code:room.code},name,role,roomObsToken:(role==='host'||role==='guest')?camParticipantObsToken(room,participantId):'',iceServers:camIceServers(),turnConfigured:camIceServers().some(x=>String(x.urls||'').startsWith('turn')),ownObsUrl:(role==='host'||role==='guest')?camObsUrl(room,participantId,req):''});
 for(const other of existing)camPair(meta,other,peerId);camBroadcastState(room.id);
}
function camWsMessage(ws,req,data){try{return camWsMessageInner(ws,req,data)}catch(e){console.error('[cam ws]',e?.message||e)}}
function camWsMessageInner(ws,req,data){
 let msg;try{msg=JSON.parse(String(data||''))}catch{return}if(!msg||typeof msg!=='object')return;
 if(msg.type==='cam:join')return camWsJoin(ws,req,msg);
 const meta=camSocketMeta.get(ws);if(!meta)return;
 if(msg.type==='cam:unlock'&&(meta.role==='host'||meta.role==='guest')){
  const targetId=String(msg.targetParticipantId||''),requestId=String(msg.requestId||'');
  const target=[...camPeersFor(meta.roomId).values()].find(x=>(x.role==='host'||x.role==='guest')&&x.participantId===targetId);
  if(!target)return camSend(ws,{type:'cam:unlock-result',ok:false,requestId,targetParticipantId:targetId,error:'Esa cámara ya no está conectada.'});
  if(target.participantId===meta.participantId)return camSend(ws,{type:'cam:unlock-result',ok:true,requestId,targetParticipantId:targetId,obsToken:camParticipantObsToken(camRooms.get(meta.roomId),targetId)});
  if(!camValidPin(msg.pin)||camPinHash(meta.roomId,targetId,msg.pin)!==target.pinHash)return camSend(ws,{type:'cam:unlock-result',ok:false,requestId,targetParticipantId:targetId,error:'PIN incorrecto.'});
  meta.authorizedTargets.add(targetId);
  camSend(ws,{type:'cam:unlock-result',ok:true,requestId,targetParticipantId:targetId,obsToken:camParticipantObsToken(camRooms.get(meta.roomId),targetId)});
  camPair(meta,target,meta.peerId);return;
 }
 if(msg.type==='cam:signal'){
  const target=camPeersFor(meta.roomId).get(String(msg.toPeerId||''));if(!target||!camCanPair(meta,target))return;camSend(target.ws,{type:'cam:signal',fromPeerId:meta.peerId,signal:msg.signal||{}});return;
 }
 if(msg.type==='cam:media-state'&&(meta.role==='host'||meta.role==='guest')){
  meta.audioEnabled=!!msg.audioEnabled;meta.videoEnabled=!!msg.videoEnabled;camBroadcastState(meta.roomId);return;
 }
 if(msg.type==='cam:leave')return camDropSocket(ws);
}

// ===== GREÑA FIX4: guard central del puerto 8787 (Host/Origin + sesión) =====
// Rutas que usan los overlays de OBS (sin cookie) o que deben ser públicas por diseño.
const PUBLIC_GET=new Set(['/health','/api/account/me','/api/account/recovery/status','/api/cam-room/invite','/api/afterglow-settings','/api/overlay-version','/api/alert-style','/api/counter-settings','/api/viewers','/api/follower-goals','/api/loyalty','/api/social-settings','/api/taptap/state','/api/twitch/device/status','/auth/twitch/callback']);
const PUBLIC_GET_CLOUD=new Set(['/health','/api/account/me','/api/account/recovery/status','/api/cam-room/invite']);
const OBS_PUBLIC_API=new Set(['/api/contexto/ranking','/api/overlay-version','/api/afterglow-settings','/api/alert-style','/api/counter-settings','/api/viewers','/api/follower-goals','/api/loyalty','/api/social-settings','/api/taptap/state','/api/multichat-settings','/api/multichat-history','/api/viewer-watchtime']);
let contextoRankingState={ownerId:'',entries:[],updatedAt:0};
const contextoSemanticRate=new Map();
let contextoSpanishEngine=null,contextoSpanishEnginePromise=null;
async function getContextoSpanishEngine(){
  if(contextoSpanishEngine)return contextoSpanishEngine;
  if(!contextoSpanishEnginePromise){
    contextoSpanishEnginePromise=loadSpanishWordEngine(DATA_DIR).then(engine=>{
      contextoSpanishEngine=engine;return engine;
    }).finally(()=>{contextoSpanishEnginePromise=null});
  }
  return contextoSpanishEnginePromise;
}
const OBS_PUBLIC_PAGES=new Set(['/afterglow-overlay.html','/overlay.html','/viewers.html','/multichat-overlay.html','/multichat-signal.html','/social-overlay.html','/social-overlay-grena-original.html','/viewers-grena-original.html','/social-overlay-classic.html','/loyalty-overlay.html','/super-fans-overlay.html','/personajes-minecraft.html','/taptap-race.html','/chat-en-contexto.html','/chat-en-contexto-ranking.html','/superchat-pro-v3.html','/alertas-horizontal-pro.html','/alertas-tarjeta.html','/viewer-top5-overlay.html']);
const PUBLIC_POST=new Set(['/api/mobile/pair/consume','/api/account/register','/api/account/login','/api/account/logout','/api/account/recovery/request','/api/account/recovery/reset','/api/app/window-heartbeat','/api/app/window-closing','/webhooks/kick','/api/twitch/token','/api/viewers/test']);
const LOCAL_HOSTS=new Set([`127.0.0.1:${PORT}`,`localhost:${PORT}`]);
const MOBILE_PAIRS=new Map();
const mobilePairRate=new Map();
function mobileShareBase(){return PUBLIC_URL||((mobileLanActive&&LAN_IPV4[0])?'http://'+LAN_IPV4[0]+':'+(mobileGateway?PORT+2:PORT):'http://127.0.0.1:'+PORT)}
async function enableMobileLanGateway(){if(CLOUD_MODE)return;if(mobileLanActive)return;if(!LAN_IPV4.length)throw Error('Esta PC no tiene IP local WiFi/Ethernet disponible.');const gw=http.createServer((req,res)=>server.emit('request',req,res));gw.on('upgrade',(req,socket,head)=>server.emit('upgrade',req,socket,head));await new Promise((resolve,reject)=>{gw.once('error',reject);gw.listen(PORT+2,'0.0.0.0',()=>{gw.off('error',reject);resolve()})});mobileGateway=gw;mobileLanActive=true;}
function panelHostOk(req){return CLOUD_MODE?!!requestHost(req):(LOCAL_HOSTS.has(String(req.headers.host||'').toLowerCase())||(mobileLanActive&&MOBILE_HOSTS.has(String(req.headers.host||'').toLowerCase())))}
// Un navegador siempre envía Origin en un POST entre sitios; sin Origin = cliente no-navegador (curl, puente interno).
function panelOriginOk(req){const o=req.headers.origin;if(CLOUD_MODE){if(o!==undefined&&!sameOriginRequest(req,o))return false}else if(o!==undefined&&!(LOCAL_ORIGINS.has(String(o))||(mobileLanActive&&MOBILE_ORIGINS.has(String(o)))))return false;const sfs=String(req.headers['sec-fetch-site']||'').toLowerCase();if(sfs&&!['same-origin','same-site','none'].includes(sfs))return false;return true}
// Devuelve true si la petición puede continuar; si no, ya respondió y devuelve false.
function panelGuard(req,res,pathname){
  const method=req.method||'GET';
  if(pathname==='/webhooks/kick')return true; // lo valida la firma de Kick; llega por el túnel con otro Host
  if(!panelHostOk(req)){res.writeHead(403,{'content-type':'text/plain; charset=utf-8'});res.end('Host no permitido');return false}
  const write=!(method==='GET'||method==='HEAD'||method==='OPTIONS');
  if(write&&!panelOriginOk(req)){if(pathname.startsWith('/api/'))json(res,403,{ok:false,error:'Origen no permitido'});else{res.writeHead(403,{'content-type':'text/plain; charset=utf-8'});res.end('Origen no permitido')}return false}
  if(write&&pathname!=='/webhooks/kick'){
    const hasBody=Number(req.headers['content-length']||0)>0||!!req.headers['transfer-encoding'];
    const type=String(req.headers['content-type']||'').toLowerCase();
    const soundUpload=method==='POST'&&/^\/api\/soundboard\/slot\/[1-5]$/.test(pathname);
    const allowedBody=soundUpload?(type.startsWith('audio/')||type.startsWith('application/octet-stream')):type.startsWith('application/json');
    if(hasBody&&!allowedBody){if(pathname.startsWith('/api/'))json(res,415,{ok:false,error:soundUpload?'Selecciona un archivo de audio válido.':'Content-Type debe ser application/json.'});else{res.writeHead(415);res.end('Unsupported Media Type')}return false}
  }
  if(!pathname.startsWith('/api/'))return true;                // páginas y estáticos: ya los gestiona el router
  // En la pasarela Wi-Fi la API no expone contadores, historiales ni estados antes de vincular GREÑA ID.
  const fromPhoneLan=mobileLanActive&&MOBILE_HOSTS.has(String(req.headers.host||'').toLowerCase());
  if(fromPhoneLan&&!sessionUser(req)&&!obsAuthorized(req)){
    if(!(method==='POST'&&pathname==='/api/mobile/pair/consume')&&!(method==='GET'&&pathname==='/api/account/me')){
      return json(res,401,{ok:false,error:'Vincula este teléfono con el QR temporal de GREÑA Desktop.'});
    }
  }
  if(pathname.startsWith('/api/internal/'))return true;        // llevan su propio token de puente
  // Registro y panel admin poseen su propia autenticación en grena-licensing.mjs.
  if(CLOUD_MODE&&(pathname.startsWith('/api/license/')||pathname.startsWith('/api/license-admin/')))return true;
  if(method==='GET'&&PUBLIC_GET.has(pathname)&&(!CLOUD_MODE||PUBLIC_GET_CLOUD.has(pathname)))return true;
  if(method==='POST'&&PUBLIC_POST.has(pathname)&&(!CLOUD_MODE||pathname!=='/api/viewers/test'))return true;
  if(internalBridgeAllowed(req))return true;                    // chat-server -> server con token por arranque
  if(sessionUser(req))return true;
  if(method==='GET'&&OBS_PUBLIC_API.has(pathname)&&obsAuthorized(req))return true;
   if(method==='GET'&&/^\/api\/custom-alerts\/media\/[A-Za-z0-9_-]{10,80}\.(png|jpg|gif|webp|mp3|wav|ogg|mp4|webm)$/.test(pathname)&&(!CLOUD_MODE||obsAuthorized(req)))return true;
  json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});return false;
}
// ===== GREÑA WEB: proxy interno del motor de chat (8788) sobre el mismo HTTPS público =====
function proxyChatHttp(req,res,url,stripChat=true){
  const pathname=stripChat?(url.pathname==='/chat'?'/':url.pathname.slice('/chat'.length)||'/'):url.pathname;
  const internalOrigin=`http://127.0.0.1:${PORT}`;
  const headers={...req.headers,host:'127.0.0.1:8788',origin:internalOrigin};
  if(pathname==='/api/fish-tts'||pathname==='/api/fish-ready')headers['x-grena-internal']=BRIDGE_TOKEN;
  delete headers['x-forwarded-host'];delete headers['x-forwarded-proto'];delete headers['x-forwarded-for'];
  const upstream=http.request({hostname:'127.0.0.1',port:8788,path:pathname+url.search,method:req.method,headers},u=>{
    const out={...u.headers};delete out['access-control-allow-origin'];delete out['access-control-allow-credentials'];
    res.writeHead(u.statusCode||502,out);u.pipe(res);
  });
  upstream.on('error',e=>{if(res.destroyed||res.writableEnded)return;if(!res.headersSent)json(res,502,{ok:false,error:'Motor de chat no disponible.',detail:String(e?.message||e)});else try{res.end()}catch{}});
  // When a user disables Chat de Voz, cancel both local proxy and Fish generation.
  req.once('aborted',()=>upstream.destroy());
  res.once('close',()=>{if(!res.writableEnded)upstream.destroy();});
  req.pipe(upstream);
}
const CHAT_HTTP_ROUTES=new Set([
  '/api/fish-tts',
  '/api/fish-ready',
  '/api/connection-prefs',
  '/api/moderation/action',
  '/api/moderation/muted',
  '/api/voice-control',
  '/api/multichat-settings',
  '/api/multichat-history',
  '/api/multichat-test',
  '/avatar'
]);

const bridgeMessageSeen=new Map();
function bridgeMessageDuplicate(id){id=String(id||'').trim();if(!id)return false;const now=Date.now(),prev=bridgeMessageSeen.get(id)||0;if(prev&&now-prev<2*60*1000)return true;bridgeMessageSeen.set(id,now);for(const [k,t] of bridgeMessageSeen)if(now-t>2*60*1000)bridgeMessageSeen.delete(k);return false}


// The license gate is inactive until GRENA_LICENSE_REQUIRE=1 is enabled explicitly.
// Check the active profile even for OBS sources (they use tokens, not account cookies).
async function licenseGate(req,res,pathname){
 if(CLOUD_MODE||process.env.GRENA_LICENSE_REQUIRE!=='1'||!activeUserId)return false;
 if(pathname==='/health'||pathname==='/favicon.ico'||pathname==='/license.html'||pathname==='/login.html'||pathname==='/api/overlay-version'||pathname==='/api/internal/chat-license-status'||pathname.startsWith('/api/account/')||pathname.startsWith('/api/app/')||pathname.startsWith('/api/license/')||pathname.startsWith('/api/license-admin/'))return false;
 if(await licensing.canUse(activeUserId))return false;
 if(req.method==='GET'||req.method==='HEAD'){
   if(pathname==='/'||pathname.endsWith('.html')||pathname==='/chat'){res.writeHead(302,{location:'/license.html','cache-control':'no-store'});res.end();return true}
 }
 if(pathname.startsWith('/api/')||pathname.startsWith('/chat/')||pathname==='/chat'){
   json(res,402,{ok:false,error:'Tu período de prueba o licencia venció. Renueva desde GREÑA ID.'});return true;
 }
 return false;
}

const server=http.createServer(async(req,res)=>{let url,pathname='/';try{if(!safeReqPath(req.url))throw 0;url=new URL(req.url,'http://127.0.0.1');pathname=url.pathname}catch{res.writeHead(400,{'content-type':'text/plain; charset=utf-8'});return res.end('Solicitud no válida')}try{
 if(await licenseGate(req,res,pathname))return;
 if(pathname==='/api/phasmo-vote/status'&&req.method==='GET')return json(res,200,{ok:!!phasmoVoteServer,port:phasmoVoteServer?.port||null,panelUrl:phasmoVoteServer?.panelUrl||'',obsUrl:phasmoVoteServer?.obsUrl||''});
 if(pathname==='/chat'||pathname.startsWith('/chat/')){
    const chatOverlay=pathname==='/chat/multichat-overlay.html';
    const chatApi=pathname==='/chat/api/multichat-settings'||pathname==='/chat/api/multichat-history';
    const chatAvatar=pathname==='/chat/avatar';
    // OBS Browser Source no tiene cookie de GREÑA; debe usar el token privado
    // incluso en el servidor local (GRENA_CLOUD=0). Los POST siguen requiriendo sesión.
    if(!sessionUser(req)&&!(obsAuthorized(req)&&req.method==='GET'&&(chatOverlay||chatApi||chatAvatar))){return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'})}
    if(chatOverlay)assignObsCookie(req,res);
    return proxyChatHttp(req,res,url);
  }
 

 
 if(pathname==='/mc/poll'&&req.method==='GET'){
   if(!minecraftBridgeToken||minecraftBridgeToken.length<24)return json(res,503,{ok:false,error:'Puente Minecraft desactivado. Configura GRENA_MINECRAFT_BRIDGE_TOKEN.'});
   const token=url.searchParams.get('token')||'';
   if(!safeTokenEqual(token,minecraftBridgeToken))return json(res,401,{ok:false,error:'Token Minecraft incorrecto'});
   const rawAfter=url.searchParams.get('after');
   if(rawAfter===null)return json(res,200,{events:[],last:minecraftGameSeq});
   const after=Math.max(0,Math.trunc(Number(rawAfter)||0));
   const roomId=String(url.searchParams.get('room')||'').slice(0,80);
   const events=minecraftGameEvents.filter(x=>x.id>after&&(!roomId||x.roomId===roomId));
   return json(res,200,{events,last:minecraftGameSeq});
 }

 if(!panelGuard(req,res,pathname))return;
// GREÑA ID central proxy: only trusted local GREÑA session tokens can relay.
 if(pathname.startsWith('/api/dynamics/central/rooms')&&(req.method==='GET'||req.method==='POST')){
   const me=sessionUser(req);if(!me)return json(res,401,{ok:false,error:'Inicia sesión con tu GREÑA ID'});
   const centralPath=pathname.replace('/api/dynamics/central/','/api/dynamics/');
   let input;
   if(req.method==='POST'){
     try{input=JSON.parse(await readBody(req,4096)||'{}')}
     catch{return json(res,400,{ok:false,error:'JSON inválido'})}
   }
   try{
     const result=await licensing.requestDynamics(me.id,centralPath,req.method,input);
     return json(res,200,result);
   }catch(e){
     const code=Number(e.status)||503;
     return json(res,code>=400&&code<600?code:503,{ok:false,error:String(e.message||e).slice(0,190)});
   }
 }

 if(pathname==='/api/dynamics/minecraft' && (req.method==='GET'||req.method==='POST')){
   const me=sessionUser(req);if(!me)return json(res,401,{ok:false,error:'Se requiere GREÑA ID'});
   const room=minecraftRoomFor(me.id);
   if(req.method==='GET')return json(res,200,{ok:true,enabled:!!minecraftSettings.get(me.id)?.enabled,bedrockBridge:minecraftBedrockBridge.status(),room,invitations:minecraftDynamics.pendingInvitations(me.id),results:minecraftResults.filter(x=>x.streamerId===me.id).slice(-10)});
   let input;try{input=JSON.parse(await readBody(req,8192)||'{}')}catch{return json(res,400,{ok:false,error:'JSON inválido'})}
   try {
     const action=String(input.action||'');
     let value=null;
     if(action==='enable'){
       minecraftSettings.set(me.id,{enabled:!!input.enabled});
       minecraftDynamics.enable({roomId:room.id,userId:me.id,value:!!input.enabled});
       if(input.enabled){
         const sharedRoom=await minecraftCentralRoom(me.id,{create:true});
         if(!sharedRoom){
           minecraftSettings.set(me.id,{enabled:false});
           minecraftDynamics.enable({roomId:room.id,userId:me.id,value:false});
           return json(res,503,{ok:false,error:'No se pudo conectar a GREÑA ID. Dinámicas central no activada.'});
         }
       }
     }
     else if(action==='invite'){value=minecraftDynamics.invite({roomId:room.id,fromId:me.id,toId:String(input.friendId||'').trim()})}
     else if(action==='respond'){value=minecraftDynamics.respond({invitationId:String(input.invitationId||''),userId:me.id,accept:!!input.accept,gamertag:String(input.gamertag||'')});if(input.accept)minecraftRoomsByUser.set(me.id,value.id)}
     else if(action==='test-follow'){if(!minecraftSettings.get(me.id)?.enabled)return json(res,409,{ok:false,error:'Activa la dinámica'});minecraftFollow(String(input.platform||'TikTok'),String(input.name||'Prueba'),String(Date.now()),true)}
     else if(action==='test-vote'){minecraftVoteFromChat({platform:String(input.platform||'TikTok'),userId:'test-'+String(input.userId||'1'),text:String(input.vote||'A')},true)}
     else return json(res,400,{ok:false,error:'Acción desconocida'});
     return json(res,200,{ok:true,value,room:minecraftDynamics.getRoom(room.id)});
   } catch(error){return json(res,400,{ok:false,error:String(error.message||error)})}
 }

 // Re-sync an existing GREÑA ID without destroying the desktop session. Verify
 // the account password locally before sending it to the central identity service.
 if(pathname==='/api/license/identity/sync'&&req.method==='POST'&&!CLOUD_MODE){
   const u=sessionUser(req);
   if(!u)return json(res,401,{ok:false,error:'Debes iniciar sesión en tu GREÑA ID.'});
   const rate=authThrottle();if(rate)return tooMany(res,rate);
   let input;try{input=JSON.parse(await readBody(req,4096))}catch{return json(res,400,{ok:false,error:'Solicitud no válida.'})}
   const password=String(input?.password||'');
   if(!password||password.length>256)return json(res,400,{ok:false,error:'Introduce tu contraseña GREÑA ID.'});
   if(!await verifyPasswordAsync(password,u))return json(res,401,{ok:false,error:'Contraseña GREÑA ID incorrecta.'});
   await licensing.onLocalAuth(u,password);
   const c=await licensing.getCached(u.id);
   if(!c?.token||!c.connected)return json(res,503,{ok:false,registered:!!c?.token,error:c?.syncError||'No se pudo sincronizar Cloudflare.'});
   return json(res,200,{ok:true,registered:true,connected:true});
 }
 if(await licensing.handle(req,res,pathname))return;
 // Owner-only local DPAPI vault; never returns stored key bytes to the browser.
 if(pathname==='/api/owner/fish-keys'&&(req.method==='GET'||req.method==='POST')){
   const me=sessionUser(req);
   if(CLOUD_MODE||!me||!await licensing.isOwner(me.id))return json(res,403,{ok:false,error:'Solo el propietario GREÑA ID puede configurar sus APIs.'});
   if(req.method==='GET')return json(res,200,{ok:true,configured:[!!ownerFishKeys[0],!!ownerFishKeys[1]],windows:process.platform==='win32'});
   if(process.platform!=='win32')return json(res,503,{ok:false,error:'La bóveda privada del propietario solo está disponible en GREÑA Desktop para Windows.'});
   const raw=await readBody(req,4096);let data;
   try{data=JSON.parse(raw||'{}')}catch{return json(res,400,{ok:false,error:'Datos inválidos.'})}
   const slot=Number(data.index),key=String(data.apiKey||'').trim();
   if(!Number.isInteger(slot)||slot<1||slot>2||key.length<20||key.length>512||!/^\S+$/.test(key))
     return json(res,400,{ok:false,error:'Selecciona el espacio 1 o 2 e introduce una API Fish Audio válida.'});
   await storeOwnerFishKey(DATA_DIR,slot,key);
   ownerFishKeys=await readOwnerFishKeys(DATA_DIR);
   return json(res,200,{ok:true,configured:[!!ownerFishKeys[0],!!ownerFishKeys[1]]});
 }
 if(pathname==='/api/internal/chat-license-status'&&req.method==='GET'){
   if(!internalBridgeAllowed(req))return json(res,403,{ok:false,error:'Forbidden'});
   const profile=String(url.searchParams.get('profileId')||'');
   if(!profile||!activeUserId||profile!==activeUserId)return json(res,200,{ok:true,allowed:false});
   const allowed=CLOUD_MODE||process.env.GRENA_LICENSE_REQUIRE!=='1'||await licensing.canUse(profile);
   return json(res,200,{ok:true,allowed});
 }
 if(pathname==='/api/internal/chat-ws-authorize'&&req.method==='POST'){
   if(!internalBridgeAllowed(req))return json(res,403,{ok:false,error:'Forbidden'});
   let body;try{body=JSON.parse(await readBody(req,4096))}catch{return json(res,400,{ok:false,error:'Invalid access request'})}
   const cookie=typeof body.cookie==='string'?body.cookie.slice(0,2800):'';
   const obs=typeof body.obs==='string'?body.obs.slice(0,180):'';
   const probe={headers:{cookie},url:'/chat-ws?obs='+encodeURIComponent(obs)};
   const authenticated=!!sessionUser(probe)||obsAuthorized(probe);
   const allowed=authenticated&&(CLOUD_MODE||process.env.GRENA_LICENSE_REQUIRE!=='1'||(!!activeUserId&&await licensing.canUse(activeUserId)));
   return json(res,200,{ok:true,allowed});
 }
 if(pathname==='/api/internal/fish-credential'&&req.method==='GET'){
   if(!internalBridgeAllowed(req))return json(res,403,{ok:false,error:'Acceso interno no autorizado.'});
   const wanted=String(url.searchParams.get('profileId')||'');
   if(!activeUserId||!wanted||wanted!==activeUserId)return json(res,409,{ok:false,error:'Perfil de voz no coincide con la sesión GREÑA.'});
   // Refresh the authenticated owner's role before deciding whether the local DPAPI Fish vault is available.
   const owner=await licensing.ownerStatus(activeUserId);
   const fish=await licensing.getFishCredential(activeUserId);
   const permanentAccess=fish.permanentAccess===true||owner.isOwner===true;
   return json(res,200,{ok:true,apiKey:fish.apiKey||null,permanentAccess,unavailable:fish.unavailable===true,ownerKeys:permanentAccess?ownerFishKeys:[]});
 }

 // La página de administración está protegida por servidor, no solo oculta en el menú.
 if(pathname==='/license-admin.html'&&(req.method==='GET'||req.method==='HEAD')){
   const u=sessionUser(req);
   if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA ID.'});
   if(!await licensing.isAdministrator(u.id))return json(res,403,{ok:false,error:'Administración reservada a cuentas administradoras verificadas por GREÑA ID.'});
 }
 if(pathname==='/favicon.ico'&&(req.method==='GET'||req.method==='HEAD')){res.writeHead(302,{location:'/favicon.svg','cache-control':'public, max-age=3600'});return res.end()}
 if(CHAT_HTTP_ROUTES.has(pathname))return proxyChatHttp(req,res,url,false);
 if(pathname==='/health')return json(res,200,{ok:true,app:'GREÑA LIVE PRO'});
 // Authorized by the existing GREÑA session or OBS private token (panelGuard).
 // Always uncached so running OBS sources notice deployments without changing their configured URL.
 if(pathname==='/api/overlay-version'&&req.method==='GET')return json(res,200,{ok:true,version:OVERLAY_BUILD_ID});
 if(pathname==='/api/app/window-heartbeat'&&req.method==='POST'){appWindowHeartbeat();return json(res,200,{ok:true});}
 if(pathname==='/api/app/window-closing'&&req.method==='POST'){appWindowClosing();return json(res,200,{ok:true});}
 if(pathname==='/api/app/exit'&&req.method==='POST'){if(CLOUD_MODE)return json(res,200,{ok:true,message:'GREÑA Web continúa en línea. Usa Cerrar sesión para salir de tu cuenta.'});json(res,200,{ok:true,message:'Cerrando GREÑA LIVE PRO…'});setTimeout(()=>requestFullShutdown('boton-salir-de-grena'),120);return;}
 if(pathname==='/api/mobile/lan/enable'&&req.method==='POST'){
   if(CLOUD_MODE)return json(res,400,{ok:false,error:'La versión pública ya utiliza HTTPS.'});
   if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'});
   if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(String(req.socket.remoteAddress||'')))return json(res,403,{ok:false,error:'Activa la red local únicamente desde la PC.'});
   try{await enableMobileLanGateway();return json(res,200,{ok:true,url:mobileShareBase()})}
   catch(error){return json(res,500,{ok:false,error:String(error?.message||error)})}
 }
 if(pathname==='/api/mobile/pair/create'&&req.method==='POST'){
   const owner=sessionUser(req);if(!owner)return json(res,401,{ok:false,error:'Entra en GREÑA Desktop para vincular un móvil.'});
   const token=randomBytes(32).toString('base64url'),id=sessionHash(token),expiresAt=Date.now()+120000;
   for(const [k,v] of MOBILE_PAIRS)if(v.expiresAt<Date.now()||v.userId===owner.id)MOBILE_PAIRS.delete(k);
   MOBILE_PAIRS.set(id,{userId:owner.id,expiresAt});
   const base=mobileShareBase();
   return json(res,200,{ok:true,expiresAt,installationUrl:base+'/mobile.html',pairUrl:base+'/mobile.html?pair='+encodeURIComponent(token),lanEnabled:mobileLanActive,publicAccess:!!PUBLIC_URL});
 }
 if(pathname==='/api/mobile/pair/consume'&&req.method==='POST')return withAccountTransition(async()=>{
   const peer=String(req.socket.remoteAddress||'').slice(0,100);const now=Date.now();
   const hits=mobilePairRate.get(peer)||[];const recent=hits.filter(x=>now-x<60000);recent.push(now);mobilePairRate.set(peer,recent);
   if(recent.length>10)return json(res,429,{ok:false,error:'Demasiados intentos de vinculación.'});
   const body=JSON.parse((await readBody(req))||'{}');
   const token=String(body.token||'');if(!/^[A-Za-z0-9_-]{40,60}$/.test(token))return json(res,400,{ok:false,error:'Código de vinculación inválido.'});
   const key=sessionHash(token),item=MOBILE_PAIRS.get(key);
   if(!item||item.expiresAt<now||item.userId!==activeUserId)return json(res,401,{ok:false,error:'QR caducado. Genera uno nuevo desde la PC.'});
   MOBILE_PAIRS.delete(key);
   const user=usersStore.users.find(x=>x.id===item.userId);if(!user)return json(res,401,{ok:false,error:'GREÑA ID no disponible.'});
   await createSession(res,user,{preserveExisting:true});
   return json(res,200,{ok:true,account:user.displayName||user.username});
 });
 if(pathname==='/api/mobile/logout'&&req.method==='POST'){
   if(!sessionUser(req))return json(res,401,{ok:false});
   await destroySession(req,res);return json(res,200,{ok:true});
 }
 if(pathname==='/api/account/me'&&req.method==='GET'){const u=sessionUser(req);res.setHeader('Cache-Control','no-store');return json(res,200,accountPayload(u));}
  if(pathname==='/api/youtube/diagnostic'&&req.method==='GET'){
  if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'});
  await loadAuthServiceConfig();
  // Viewer count and chat readiness are separate. Never represent a missing
  // YouTube concurrentViewers value as 0 or as a disconnected Google account.
  const viewerFresh=Number(viewerMeta.youtube?.lastGoodAt||0)>0&&Date.now()-Number(viewerMeta.youtube.lastGoodAt)<90000;
  return json(res,200,{ok:true,workerReachable:authService.reachable,brokerEnabled:isBrokerProvider('youtube'),linked:!!savedAuth.youtube?.channelId,channel:savedAuth.youtube?.displayName||'',callback:oauthRedirectFor('youtube',req),workerError:authService.lastError||'',
    realtime:{chatConnected:!!bridgeRuntime.youtube,chatLastSignalAt:Number(bridgeSignals.youtube?.lastSeenAt||0),
      viewers:Number(viewers.youtube)||0,viewerAvailable:viewerMeta.youtube?.available!==false&&viewerFresh,
      viewerLastGoodAt:Number(viewerMeta.youtube?.lastGoodAt||0),viewerSource:String(viewerMeta.youtube?.source||'')}});
 }
 if(pathname==='/api/obs-token'&&req.method==='GET'){const owner=sessionUser(req);if(!owner)return json(res,401,{ok:false,error:'Sesión requerida.'});res.setHeader('Cache-Control','no-store');return json(res,200,{ok:true,token:obsToken});}
 if(pathname==='/api/contexto/ranking'&&req.method==='GET'){
   const viewer=sessionUser(req);if(!viewer&&!obsAuthorized(req))return json(res,401,{ok:false,error:'Enlace privado OBS requerido.'});
   const ownerId=String(viewer?.id||activeUserId||'');
   res.setHeader('Cache-Control','no-store');
   const entries=contextoRankingState.ownerId===ownerId?contextoRankingState.entries:[];
   return json(res,200,{ok:true,entries,updatedAt:contextoRankingState.updatedAt});
 }
 if(pathname==='/api/contexto/semantic'&&req.method==='POST'){
    const owner=sessionUser(req);if(!owner)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA Live.'});
    const now=Date.now(),rate=contextoSemanticRate.get(String(owner.id))||[];
    const recent=rate.filter(t=>now-t<60000);if(recent.length>=6000)return json(res,429,{ok:false,error:'Límite temporal de palabras alcanzado. Inténtalo en un minuto.'});
    let body;try{body=JSON.parse(await readBody(req,4096)||'{}')}catch{return json(res,400,{ok:false,error:'JSON inválido.'})}
    const secret=String(body.secret||'').trim(),guess=String(body.guess||'').trim();
    if(!secret||!guess||secret.length>60||guess.length>60||/[\\r\\n]/.test(secret+guess))return json(res,400,{ok:false,error:'Palabra secreta o intento no válido.'});
    contextoSemanticRate.set(String(owner.id),[...recent,now]);
    try{
      const engine=await getContextoSpanishEngine();
      const result=engine.rank(secret,guess);
      return json(res,200,{ok:true,...result,metric:'spanish-fasttext-ordinal',rankingSource:'SBWC-FastText',similarity:null});
    }catch(error){
      const unknown=error.code==='CONTEXTO_WORD_UNKNOWN'||error.code==='CONTEXTO_WORD_INVALID';
      return json(res,unknown?422:503,{ok:false,error:String(error.message||'No se pudo calcular la posición semántica.').slice(0,220),code:error.code||'CONTEXTO_ENGINE_ERROR'});
    }
  }
  if(pathname==='/api/contexto/ranking'&&req.method==='POST'){
   const owner=sessionUser(req);if(!owner)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA Live.'});
   let body;try{body=JSON.parse(await readBody(req,8192)||'{}')}catch{return json(res,400,{ok:false,error:'JSON inválido.'})}
   const input=Array.isArray(body.entries)?body.entries:[];
   const entries=input.slice(0,100).map(x=>({name:String(x?.name||'').replace(/^@/,'').trim().slice(0,48),wins:Math.max(0,Math.min(100000,Math.trunc(Number(x?.wins)||0)))})).filter(x=>x.name&&x.wins>0);
   contextoRankingState={ownerId:String(owner.id),entries,updatedAt:Date.now()};
   return json(res,200,{ok:true,entries:contextoRankingState.entries,updatedAt:contextoRankingState.updatedAt});
 }
 if(pathname==='/api/soundboard'&&req.method==='GET'){
   const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
   const board=await soundboardState(u.id);
   return json(res,200,{ok:true,slots:board.slots,maxBytes:MAX_SOUNDBOARD_BYTES});
 }
 {
   const audioMatch=/^\/api\/soundboard\/audio\/([1-5])$/.exec(pathname);
   if(audioMatch&&req.method==='GET'){
     const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
     return serveSoundboardAudio(req,res,u.id,Number(audioMatch[1]));
   }
 }
 {
   const configMatch=/^\/api\/soundboard\/config\/([1-5])$/.exec(pathname);
   if(configMatch&&req.method==='POST'){
     const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
     const slot=soundboardSlotNumber(configMatch[1]);
     const body=JSON.parse(await readBody(req)||'{}');
     const label=soundboardLabel(body.label);
     const shortcut=soundboardShortcut(body.shortcut);
     if(shortcut===null)return json(res,400,{ok:false,error:'Atajo inválido. Usa F1–F12 o una combinación con Ctrl o Alt.'});
     const board=await soundboardState(u.id);
     if(shortcut){
       for(let i=1;i<=SOUNDBOARD_SLOT_COUNT;i++){
         if(i!==slot&&soundboardShortcut(board.raw.slots[String(i)]?.shortcut)===shortcut)
           return json(res,409,{ok:false,error:'Este atajo ya está asignado a otro botón.'});
       }
     }
     const meta=board.raw.slots[String(slot)]||{};
     const volume=Number(body.volume);
     if(body.volume!==undefined&&(!Number.isFinite(volume)||volume<0||volume>100))
       return json(res,400,{ok:false,error:'El volumen debe estar entre 0 y 100.'});
     meta.label=label;meta.shortcut=shortcut;
     if(body.volume!==undefined)meta.volume=Math.round(volume);
     board.raw.slots[String(slot)]=meta;
     await safeWriteJson(soundboardMetaFile(u.id),board.raw);
     const fresh=await soundboardState(u.id);
     return json(res,200,{ok:true,slot:fresh.slots[slot-1]});
   }
 }
 {
   const fadeMatch=/^\/api\/soundboard\/fade\/([1-5])$/.exec(pathname);
   if(fadeMatch&&req.method==='POST'){
     const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
     const slot=soundboardSlotNumber(fadeMatch[1]);let raw='';raw=await readBody(req);
     const body=JSON.parse(raw||'{}'),board=await soundboardState(u.id);
     const meta=board.raw.slots[String(slot)];
     if(!meta)return json(res,404,{ok:false,error:'Sube un audio antes de configurar el desvanecido.'});
     meta.fade=body.enabled!==false;
     await safeWriteJson(soundboardMetaFile(u.id),board.raw);
     const fresh=await soundboardState(u.id);
     return json(res,200,{ok:true,slot:fresh.slots[slot-1]});
   }
 }
 {
   const deleteMatch=/^\/api\/soundboard\/delete\/([1-5])$/.exec(pathname);
   if(deleteMatch&&req.method==='POST'){
     const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
     const slot=soundboardSlotNumber(deleteMatch[1]),board=await soundboardState(u.id);
     const meta=board.raw.slots[String(slot)];
     if(meta?.ext&&SOUNDBOARD_EXTS.has(String(meta.ext).toLowerCase()))
       await unlink(join(soundboardDir(u.id),`slot-${slot}${String(meta.ext).toLowerCase()}`)).catch(error=>{
         if(error?.code!=='ENOENT')throw error;
       });
     delete board.raw.slots[String(slot)];
     await safeWriteJson(soundboardMetaFile(u.id),board.raw);
     const fresh=await soundboardState(u.id);
     return json(res,200,{ok:true,slot:fresh.slots[slot-1]});
   }
 }
 {
   const slotMatch=/^\/api\/soundboard\/slot\/([1-5])$/.exec(pathname);
   if(slotMatch&&req.method==='POST'){
     const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
     const slot=soundboardSlotNumber(slotMatch[1]),fileName=soundboardSafeName(req.headers['x-grena-filename']||('audio-'+slot));
     const ext=extname(fileName).toLowerCase(),type=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
     if(!SOUNDBOARD_EXTS.has(ext))return json(res,400,{ok:false,error:'Formato no compatible. Usa MP3, WAV, OGG, M4A, AAC o WEBM.'});
     if(!(type.startsWith('audio/')||type==='application/octet-stream'))return json(res,415,{ok:false,error:'Selecciona un archivo de audio válido.'});
     const data=await readBuffer(req);
     if(!data.length)return json(res,400,{ok:false,error:'El archivo de audio está vacío.'});
     const board=await soundboardState(u.id),old=board.raw.slots[String(slot)];
     await mkdir(soundboardDir(u.id),{recursive:true});
     if(old?.ext&&SOUNDBOARD_EXTS.has(String(old.ext).toLowerCase())&&String(old.ext).toLowerCase()!==ext){
       await unlink(join(soundboardDir(u.id),`slot-${slot}${String(old.ext).toLowerCase()}`)).catch(()=>{});
     }
     const target=join(soundboardDir(u.id),`slot-${slot}${ext}`),tmp=target+'.'+Date.now()+'.tmp';
     await writeFile(tmp,data);await rename(tmp,target);
     board.raw.version=1;board.raw.slots[String(slot)]={name:fileName,type:soundboardMime(ext,type),ext,size:data.length,updatedAt:Date.now(),fade:old?.fade!==false,label:soundboardLabel(old?.label),shortcut:soundboardShortcut(old?.shortcut)||'',volume:Math.round(Math.max(0,Math.min(100,Number.isFinite(Number(old?.volume))?Number(old.volume):100)))};
     await safeWriteJson(soundboardMetaFile(u.id),board.raw);
     const fresh=await soundboardState(u.id);
     return json(res,200,{ok:true,slot:fresh.slots[slot-1]});
   }
 }
 if(pathname==='/api/account/register'&&req.method==='POST'){
  return await withAccountTransition(async()=>{
   {const g=authThrottle();if(g)return tooMany(res,g)}
   let raw='';raw=await readBody(req);const body=JSON.parse(raw||'{}');
   const username=normalizeGrenaUsername(body.username),displayName=String(body.displayName||body.username||'').trim().slice(0,40),password=String(body.password||''),email=normalizeEmail(body.email);
   if(username.length<3)return json(res,400,{ok:false,error:'El usuario debe tener al menos 3 caracteres.'});
   if(!validEmail(email))return json(res,400,{ok:false,error:'Escribe un correo electrónico válido para recuperar tu cuenta.'});
   if(password.length<8)return json(res,400,{ok:false,error:'La contraseña debe tener al menos 8 caracteres.'});
   if(usersStore.users.some(u=>u.username===username))return json(res,409,{ok:false,error:'Ese usuario de GREÑA ya existe en este equipo.'});
   if(usersStore.users.some(u=>normalizeEmail(u.email)===email))return json(res,409,{ok:false,error:'Ese correo ya está vinculado a otra cuenta GREÑA.'});
   const first=usersStore.users.length===0,salt=randomBytes(16).toString('hex');
   const user={id:createHash('sha256').update(username+Date.now()+randomBytes(8).toString('hex')).digest('hex').slice(0,20),username,displayName:displayName||username,email,salt,passwordHash:hashPassword(password,salt),createdAt:Date.now()};
   // Registrar centralmente ANTES de crear el perfil local: evitar cuentas huérfanas.
   let central=null;
   if(!CLOUD_MODE&&licensing.centralConfigured()){
     try{central=await licensing.registerCentralIdentity(user,password)}
     catch(e){return json(res,e.status===409?409:503,{ok:false,error:e.status===409?'Este GREÑA ID o correo ya existe en Cloudflare. Inicia sesión en lugar de registrarte.':'No se pudo vincular GREÑA ID con Cloudflare. Revisa internet e inténtalo de nuevo.'})}
   }
   usersStore.users.push(user);await persistUsers();
   if(first&&!CLOUD_MODE)await migrateLegacyIntoProfile(user.id);
   if(central)await licensing.attachCentralSession(user.id,central,user.username);
   sessionsStore.sessions={};await activateProfile(user.id);await createSession(res,user);
   if(!central)await licensing.onLocalAuth(user,password);
   return json(res,201,{...accountPayload(user),centralLinked:!!central});
  });
 }
 if(pathname==='/api/account/login'&&req.method==='POST'){
   let raw='';raw=await readBody(req);const body=JSON.parse(raw||'{}'),username=normalizeGrenaUsername(body.username),password=String(body.password||'');
   {const g=authThrottle();if(g)return tooMany(res,g)}
   {const l=loginLockedSeconds(username);if(l)return tooMany(res,l)}
   const user=usersStore.users.find(u=>u.username===username);
   const passOk=user?await verifyPasswordAsync(password,user):(await scryptAsync(password,DUMMY_SALT).catch(()=>0),false);
   if(!user&&username.length>=3&&password&&!CLOUD_MODE&&licensing.centralConfigured()){
     // Nueva instalación: un GREÑA ID válido en Cloudflare puede entrar sin
     // registro local previo. El perfil de streaming sigue aislado en este PC.
     let remote;
     try{remote=await licensing.loginCentralIdentity(username,password)}
     catch(e){
       if(e.status===404||e.status===401){loginFailed(username);return json(res,401,{ok:false,error:'Usuario o contraseña incorrectos.'})}
       return json(res,503,{ok:false,error:'No se pudo verificar tu GREÑA ID en Cloudflare. Comprueba la conexión y vuelve a intentarlo.'});
     }
     const remoteUser=remote.user||{},email=normalizeEmail(remoteUser.email);
     if(!validEmail(email))return json(res,502,{ok:false,error:'Tu GREÑA ID central necesita un correo de recuperación válido.'});
     const salt=randomBytes(16).toString('hex');
     const provisioned={id:createHash('sha256').update(username+Date.now()+randomBytes(8).toString('hex')).digest('hex').slice(0,20),
       username,displayName:String(remoteUser.displayName||username).slice(0,40),email,
       salt,passwordHash:hashPassword(password,salt),createdAt:Date.now()};
     try{
       await withAccountTransition(async()=>{
         if(usersStore.users.some(x=>x.username===username||normalizeEmail(x.email)===email))throw Object.assign(Error('La cuenta se creó en otra sesión. Intenta entrar de nuevo.'),{status:409});
         usersStore.users.push(provisioned);
         await persistUsers();
         await licensing.attachCentralSession(provisioned.id,remote,username);
         await activateProfile(provisioned.id);
         await createSession(res,provisioned);
       });
     }catch(e){return json(res,e.status===409?409:500,{ok:false,error:'No se pudo guardar el perfil local. Vuelve a intentarlo.'})}
     return json(res,200,{...accountPayload(provisioned),centralLinked:true,newDevice:true});
   }
   if(!user||!passOk){loginFailed(username);return json(res,401,{ok:false,error:'Usuario o contraseña incorrectos.'})}
   loginRate.delete(username);
   await withAccountTransition(async()=>{sessionsStore.sessions={};await activateProfile(user.id);await createSession(res,user)});
   const sync=await licensing.onLocalAuth(user,password);
   return json(res,200,{...accountPayload(user),centralLinked:sync.connected===true,centralSyncError:sync.error||''});
 }
 if(pathname==='/api/account/logout'&&req.method==='POST'){await withAccountTransition(async()=>{const u=sessionUser(req);await destroySession(req,res);if(u?.id&&u.id===activeUserId)await deactivateProfile()});return json(res,200,{ok:true});}
 if(pathname==='/api/account/recovery-email'&&req.method==='POST'){
   const u=sessionUser(req);if(!u)return json(res,401,{ok:false,error:'Inicia sesión para vincular el correo de recuperación.'});
   let raw='';raw=await readBody(req);const body=JSON.parse(raw||'{}'),email=normalizeEmail(body.email);
   if(!validEmail(email))return json(res,400,{ok:false,error:'Escribe un correo electrónico válido.'});
   if(usersStore.users.some(x=>x.id!==u.id&&normalizeEmail(x.email)===email))return json(res,409,{ok:false,error:'Ese correo ya está vinculado a otra cuenta GREÑA.'});
   u.email=email;u.emailUpdatedAt=Date.now();await persistUsers();return json(res,200,accountPayload(u));
 }
 if(pathname==='/api/account/recovery/status'&&req.method==='GET')return json(res,200,{ok:true,mailConfigured:mailConfigured()});
 if(pathname==='/api/account/recovery/request'&&req.method==='POST'){
   let raw='';raw=await readBody(req);const body=JSON.parse(raw||'{}'),email=normalizeEmail(body.email);
   if(!validEmail(email))return json(res,200,{ok:true,message:'Si ese correo está vinculado a GREÑA, recibirás las instrucciones de recuperación.'});
   if(!mailConfigured())return json(res,503,{ok:false,error:'El administrador de GREÑA aún no configuró el servicio de correo de recuperación.'});
   const user=usersStore.users.find(u=>normalizeEmail(u.email)===email);
   const now=Date.now(),rate=recoveryRate.get(email)||{last:0,hits:[]};rate.hits=rate.hits.filter(t=>now-t<60*60*1000);
   if(now-rate.last<60*1000||rate.hits.length>=5)return json(res,200,{ok:true,message:'Si ese correo está vinculado a GREÑA, recibirás las instrucciones de recuperación.'});
   rate.last=now;rate.hits.push(now);recoveryRate.set(email,rate);
   if(user){
     clearExpiredRecovery();for(const [id,r] of Object.entries(recoveryStore.requests))if(r?.userId===user.id)delete recoveryStore.requests[id];
     const id=randomBytes(16).toString('hex'),code=String(randomInt(100000,1000000));
     recoveryStore.requests[id]={userId:user.id,email,codeHash:codeHash(code,id),createdAt:now,expiresAt:now+10*60*1000,attempts:0,used:false};await persistRecovery();
     try{await sendRecoveryEmail(user,code)}catch(e){delete recoveryStore.requests[id];await persistRecovery().catch(()=>{});console.error('Correo recuperación:',e);return json(res,502,{ok:false,error:'No se pudo enviar el correo de recuperación. Revisa la configuración del correo de GREÑA.'})}
   }
   return json(res,200,{ok:true,message:'Si ese correo está vinculado a GREÑA, recibirás el usuario y un código para crear una contraseña nueva.'});
 }
 if(pathname==='/api/account/recovery/reset'&&req.method==='POST'){
   let raw='';raw=await readBody(req);const body=JSON.parse(raw||'{}'),email=normalizeEmail(body.email),code=String(body.code||'').trim(),password=String(body.password||'');
   if(!validEmail(email)||!/^[0-9]{6}$/.test(code))return json(res,400,{ok:false,error:'Correo o código inválido.'});
   if(password.length<8)return json(res,400,{ok:false,error:'La nueva contraseña debe tener al menos 8 caracteres.'});
   clearExpiredRecovery();const user=usersStore.users.find(u=>normalizeEmail(u.email)===email);if(!user)return json(res,400,{ok:false,error:'Código inválido o vencido.'});
   const entry=Object.entries(recoveryStore.requests).find(([,r])=>r?.userId===user.id&&normalizeEmail(r.email)===email&&!r.used);if(!entry)return json(res,400,{ok:false,error:'Código inválido o vencido.'});
   const [id,rq]=entry;if(Number(rq.expiresAt||0)<Date.now()){delete recoveryStore.requests[id];await persistRecovery();return json(res,400,{ok:false,error:'El código venció. Solicita uno nuevo.'})}
   rq.attempts=Number(rq.attempts||0)+1;if(rq.attempts>5){delete recoveryStore.requests[id];await persistRecovery();return json(res,429,{ok:false,error:'Demasiados intentos. Solicita un código nuevo.'})}
   const got=Buffer.from(codeHash(code,id),'hex'),want=Buffer.from(String(rq.codeHash||''),'hex');if(got.length!==want.length||!timingSafeEqual(got,want)){await persistRecovery();return json(res,400,{ok:false,error:'Código inválido o vencido.'})}
   const salt=randomBytes(16).toString('hex');user.salt=salt;user.passwordHash=hashPassword(password,salt);user.passwordChangedAt=Date.now();rq.used=true;await persistUsers();invalidateUserSessions(user.id);await safeWriteJson(SESSIONS_FILE,sessionsStore);delete recoveryStore.requests[id];await persistRecovery();await withAccountTransition(async()=>{sessionsStore.sessions={};await activateProfile(user.id);await createSession(res,user)});return json(res,200,{...accountPayload(user),message:'Contraseña cambiada correctamente.'});
 }


 if(pathname==='/api/cam-room/current'&&req.method==='GET'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});const room=camOwnerRoom(su.id);
  if(room){
    try{
      const base=await camEnsureExternalAccess();
      if(room.publicBaseUrl!==base){room.publicBaseUrl=base;room.lastProbeOk=false;room.lastProbeAt=0}
      if(!room.lastProbeOk||Date.now()-Number(room.lastProbeAt||0)>45000){
        room.lastProbeAt=Date.now();room.lastProbeOk=false;
        await camProbeExternalGateway(base,2);room.lastProbeOk=true;camGatewayLastError='';
      }
    }catch(e){room.lastProbeOk=false;camGatewayLastError=e?.message||String(e)}
  }
  return json(res,200,{ok:true,room:camHostPayload(room,req),participants:room?camParticipantList(room.id):[],connectedCount:room?camParticipantList(room.id).length:0,tunnelError:room&&!camHostPayload(room,req)?.externalReady?camGatewayLastError:''});
 }
 if(pathname==='/api/cam-room/create'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
  for await(const _ of req){} // consume el body; la sala ya no acepta una URL pública manual.
  const externalBase=await camEnsureExternalAccess();if(!externalBase||camIsLocalBase(externalBase)||!externalBase.startsWith('https://'))return json(res,503,{ok:false,error:'No se pudo crear el enlace HTTPS externo de Cam Room.'});
  await camProbeExternalGateway(externalBase,3);
  const old=camOwnerRoom(su.id);if(old)camCloseRoom(old,'El anfitrión creó una sala nueva.');
  let code='';do{code=`GRENA${randomInt(1000,10000)}`}while([...camRooms.values()].some(r=>r.active&&r.code===code));const room={id:camId('room'),code,ownerUserId:su.id,ownerName:su.displayName||su.username,inviteToken:camToken(24),obsToken:'',obsTokens:{},publicBaseUrl:externalBase,lastProbeOk:true,lastProbeAt:Date.now(),createdAt:Date.now(),active:true};camRooms.set(room.id,room);return json(res,201,{ok:true,room:camHostPayload(room,req),participants:[]});
 }
 if(pathname==='/api/cam-room/close'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});const room=camOwnerRoom(su.id);if(room)camCloseRoom(room);return json(res,200,{ok:true});
 }
 if(pathname==='/api/cam-room/invite'&&req.method==='GET'){
  const room=camRoomByInvite(url.searchParams.get('token'));if(!room)return json(res,404,{ok:false,error:'Invitación inválida o vencida.'});return json(res,200,{ok:true,room:{id:room.id,code:room.code,hostName:room.ownerName,createdAt:room.createdAt},secureContextRequired:true});
 }

 if(pathname==='/api/internal/youtube/data'&&req.method==='GET'){
  // Solo el motor local autenticado con el token de arranque puede leer datos
  // del YouTube enlazado; nunca se envía el OAuth token a OBS ni al navegador.
  if(!requireInternalBridge(req,res))return;
  const yt=savedAuth.youtube;
  if(!yt?.channelId)return json(res,401,{ok:false,error:'Vincula tu canal YouTube en GREÑA ID primero.'});
  const resource=String(url.searchParams.get('resource')||'');
  if(!['videos','liveChat/messages','session'].includes(resource))return json(res,400,{ok:false,error:'Recurso YouTube inválido'});
  const uri=new URL('https://www.googleapis.com/youtube/v3/'+resource);
  if(resource==='videos'){
   const id=String(url.searchParams.get('id')||'');
   if(!/^[A-Za-z0-9_-]{11}$/.test(id))return json(res,400,{ok:false,error:'ID de vídeo inválido'});
   uri.searchParams.set('id',id);uri.searchParams.set('part','liveStreamingDetails,snippet,status');
  }else if(resource==='liveChat/messages'){
   const liveChatId=String(url.searchParams.get('liveChatId')||'');
   if(!liveChatId||liveChatId.length>256||!/^[A-Za-z0-9_+=/-]+$/.test(liveChatId))return json(res,400,{ok:false,error:'ID de chat inválido'});
   uri.searchParams.set('liveChatId',liveChatId);uri.searchParams.set('part','id,snippet,authorDetails');
   uri.searchParams.set('maxResults',String(Math.max(1,Math.min(200,Number(url.searchParams.get('maxResults'))||200))));
   const pageToken=String(url.searchParams.get('pageToken')||'');
   if(pageToken.length>512)return json(res,400,{ok:false,error:'Token de página demasiado largo'});
   if(pageToken)uri.searchParams.set('pageToken',pageToken);
  }
  try{
   let token=yt.access_token;
   if(!token||Date.now()>Number(yt.expires_at||0)-60000){
    if(!yt.refresh_token)throw Error('Reautoriza YouTube para activar el chat y el contador.');
    if(yt.mode==='grena-auth'){
     const refreshed=await refreshBrokerToken('youtube');
     token=refreshed.access_token;savedAuth.youtube.expires_at=Date.now()+Number(refreshed.expires_in||3600)*1000;
     await persistAuth();
    }else{
     const refreshed=await postForm('https://oauth2.googleapis.com/token',{client_id:process.env.GRENA_YOUTUBE_CLIENT_ID,client_secret:process.env.GRENA_YOUTUBE_CLIENT_SECRET,refresh_token:yt.refresh_token,grant_type:'refresh_token'});
     token=refreshed.access_token;yt.access_token=token;
     yt.expires_at=Date.now()+Number(refreshed.expires_in||3600)*1000;
     await persistAuth();
    }
   }
   if(resource==='session')return json(res,200,{ok:true,accessToken:token,expiresAt:Number(savedAuth.youtube.expires_at||0)});
   const response=await fetch(uri,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(12000)});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)return json(res,response.status,{ok:false,error:String(data.error?.message||'YouTube API rechazada').slice(0,300)});
   return json(res,200,data);
  }catch(e){return json(res,502,{ok:false,error:String(e.message||e).slice(0,300)})}
 }
 if(pathname==='/api/internal/youtube/live'&&req.method==='GET'){
  if(!requireInternalBridge(req,res))return;
  const yt=savedAuth.youtube;
  if(!yt?.channelId)return json(res,200,{ok:true,linked:false,live:false});
  try{
   let token=yt.access_token;
   if(yt.refresh_token&&Date.now()>Number(yt.expires_at||0)-60000){
    if(yt.mode==='grena-auth'){
     const refreshed=await refreshBrokerToken('youtube');
     token=refreshed.access_token;savedAuth.youtube.expires_at=Date.now()+Number(refreshed.expires_in||3600)*1000;await persistAuth();
    }else{
     const refreshed=await postForm('https://oauth2.googleapis.com/token',{client_id:process.env.GRENA_YOUTUBE_CLIENT_ID,client_secret:process.env.GRENA_YOUTUBE_CLIENT_SECRET,refresh_token:yt.refresh_token,grant_type:'refresh_token'});
     token=refreshed.access_token;yt.access_token=token;yt.expires_at=Date.now()+Number(refreshed.expires_in||3600)*1000;await persistAuth();
    }
   }
   const uri='https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&mine=true&maxResults=50';
   const response=await fetch(uri,{headers:{Authorization:'Bearer '+token}});
   const payload=await response.json().catch(()=>({}));
   if(!response.ok)throw Error('YouTube '+response.status+': '+String(payload.error?.message||'Error API'));
   // Dos directos independientes pueden convivir (horizontal y vertical Shorts).
   const lives=(payload.items||[])
    .filter(x=>x.id&&(x.status?.lifeCycleStatus==='live'||x.snippet?.actualStartTime)&&!x.snippet?.actualEndTime)
    .map(x=>({videoId:String(x.id),title:String(x.snippet?.title||'').slice(0,120)}));
   return json(res,200,{ok:true,linked:true,live:lives.length>0,videoId:lives[0]?.videoId||'',lives,channel:yt.displayName||''});
  }catch(e){console.warn('[YouTube detection]',e.message);return json(res,200,{ok:false,linked:true,live:false,error:String(e.message||e).slice(0,180)})}
 }
 if(pathname==='/api/internal/status'&&req.method==='POST'){
  if(!requireInternalBridge(req,res))return;
  let b='';b=await readBody(req);const body=JSON.parse(b||'{}');if(CLOUD_MODE&&(!activeUserId||String(body.profileId||'')!==activeUserId))return json(res,202,{ok:true,ignored:'stale-creator-event'});
  if(!['tiktok','twitch','kick','youtube'].includes(body.platform))return json(res,400,{ok:false,error:'Plataforma no válida'});
  const p=body.platform,wasConnected=!!bridgeRuntime[p],label=String(body.label||'');
  bridgeRuntime[p]=!!body.connected;
  if(p==='kick')console.log('[KICK BRIDGE]',JSON.stringify({connected:!!body.connected,label,account:String(body.account||''),source:String(body.source||'')}));
  noteBridgeSignal(p,'status',{connected:!!body.connected,label,roomId:String(body.roomId||''),source:String(body.source||'')});
  if(p==='tiktok'&&body.connected){
   clearTikTokBridgeDisconnectGrace();
   if(body.roomId){const changed=beginTapTapSession(body.roomId);if(changed){bridgeSignals.tiktok.lastEventAt=0;bridgeSignals.tiktok.lastKind='status';bridgeSignals.tiktok.counts={};}}
   if(tiktok){const old=tiktok;tiktok=null;try{old.disconnect()}catch{}}
  }
  if(!body.connected){
   const backupActive=p==='tiktok'?(tiktokDedicatedCounterHealthy()||!!tiktok):p==='twitch'?(!!counterTwitchTimer||!!twitchWS):p==='kick'?!!kickViewerTimer:false;
   const terminalTikTok=p==='tiktok'&&/termin[oó]|ended|stream_end|offline confirmado/i.test(label);
   if(terminalTikTok){
    clearTikTokBridgeDisconnectGrace();
    setStatus(p,false,label||'TikTok LIVE terminó',body.account);
    setViewers('tiktok',0,'TikTok STREAM_END bridge');
   }else if(p==='twitch'||p==='youtube'){
    // A chat transport failure cannot erase the Helix / YouTube audience count.
    // Verified offline or explicit manual disconnects reset viewers elsewhere.
    setStatus(p,false,label||'Chat desconectado · reintentando',body.account);
    pushViewers();
   }else if(backupActive){
    if(p==='tiktok')clearTikTokBridgeDisconnectGrace();
    setStatus(p,true,String(body.account||accountFromAuth(p)||'')+` · ${p==='kick'?'contador API activo':'contador activo'} · chat reconectando`,body.account);
   }else if(p==='tiktok'&&viewers.tiktok>0&&Date.now()-Number(viewerMeta.tiktok.lastGoodAt||0)<30000){
    // Una caída corta del socket/chat no significa que el LIVE haya quedado en 0.
    // Conservamos la última cifra durante 15 s; STREAM_END sí borra de inmediato.
    const account=String(body.account||accountFromAuth('tiktok')||'').trim();
    setStatus('tiktok',false,`${account?`@${account.replace(/^@/,'')} · `:''}chat reconectando`,account);
    scheduleTikTokBridgeDisconnectGrace(account);
   }else{
    if(p==='tiktok')clearTikTokBridgeDisconnectGrace();
    setStatus(p,false,label||'No conectado',body.account);
    // A chat bridge disconnect is not proof that the LIVE ended.
    // Twitch Helix and YouTube liveStreamingDetails own their audience counters;
    // keep those independent readings alive while their chat readers reconnect.
    if(!['starvios','twitch','youtube'].includes(p))setViewers(p,0,'desconectado por bridge');
   }
  }else setStatus(p,true,label||'Conectado',body.account);
  if(p==='tiktok'&&!body.connected&&wasConnected&&/termin[oó]|ended|stream_end/i.test(label))endTapTapSession();
  pushEventHealth();return json(res,200,{ok:true,status:publicStatus(),eventHealth:eventHealthSnapshot()});
 }
 // Starvios ya no es un proveedor activo. Rechazar también mensajes de instalaciones antiguas.
 if(req.method==='POST'&&['/api/internal/starvios-live','/api/internal/starvios-event'].includes(pathname))return json(res,410,{ok:false,error:'Proveedor retirado de GREÑA Live.'});
 if(pathname==='/api/internal/event'&&req.method==='POST'){
  if(!requireInternalBridge(req,res))return;let b='';b=await readBody(req);const body=JSON.parse(b||'{}');if(CLOUD_MODE&&(!activeUserId||String(body.profileId||'')!==activeUserId))return json(res,202,{ok:true,ignored:'stale-creator-event'});const platform=String(body.platform||''),event=String(body.event||'');
  if(!['TikTok','Twitch','Kick','YouTube','youtube'].includes(platform)||!['follow','sub','gift','cheer','share','raid','like'].includes(event))return json(res,400,{ok:false,error:'Evento interno no válido'});
  if(bridgeMessageDuplicate(body.bridgeEventId))return json(res,200,{ok:true,duplicate:true});
  if(platform==='Twitch'&&twitchCfg){
   const officialFor={follow:['channel.follow'],sub:['channel.subscribe','channel.subscription.message'],gift:['channel.subscription.gift'],cheer:['channel.cheer'],raid:['channel.raid']};
   const covered=!!(twitchWS&&twitchWS.readyState===1)&&(officialFor[event]||[]).some(x=>twitchEventHealth.active.includes(x));
   if(covered)return json(res,200,{ok:true,ignored:'eventsub-is-primary'});
  }
  alert(platform.toLowerCase()==='youtube'?'YouTube':platform,event,body.name||body.user||body.nickname,body.action||'',body);return json(res,200,{ok:true});
 }
 if(pathname==='/api/internal/twitch-user-meta'&&req.method==='GET'){
  if(!internalBridgeAllowed(req))return json(res,403,{ok:false,error:'Forbidden'});
  const userId=String(url.searchParams.get('user_id')||'');return json(res,200,{ok:true,...await twitchUserMeta(userId)});
 }
 if(pathname==='/api/internal/kick-user-meta'&&req.method==='GET'){
  if(!internalBridgeAllowed(req))return json(res,403,{ok:false,error:'Forbidden'});
  const userId=String(url.searchParams.get('user_id')||'');
  return json(res,200,{ok:true,avatar:await kickUserAvatar(userId)});
 }
 if(pathname==='/api/internal/viewer-presence'&&req.method==='POST'){
  if(!requireInternalBridge(req,res))return;
  let b='';b=await readBody(req);const body=JSON.parse(b||'{}');
  if(CLOUD_MODE&&(!activeUserId||String(body.profileId||'')!==activeUserId))return json(res,202,{ok:true,ignored:'stale-creator-event'});
  if(bridgeMessageDuplicate(body.bridgeEventId))return json(res,200,{ok:true,duplicate:true});
  const result=recordViewerWatchPresence(body);
  return json(res,200,{ok:true,result,viewerWatchtime:viewerWatchPublic(Date.now(),5)});
 }
 if(pathname==='/api/viewer-watchtime'&&req.method==='GET'){
  return json(res,200,{ok:true,viewerWatchtime:viewerWatchPublic(Date.now(),5)});
 }
 if(pathname==='/api/internal/loyalty'&&req.method==='POST'){
  if(!requireInternalBridge(req,res))return;let b='';b=await readBody(req);const body=JSON.parse(b||'{}');if(CLOUD_MODE&&(!activeUserId||String(body.profileId||'')!==activeUserId))return json(res,202,{ok:true,ignored:'stale-creator-event'});
  const p=loyaltyPlatform(body.platform);if(!p)return json(res,400,{ok:false,error:'Plataforma de fidelidad no válida'});
  if(bridgeMessageDuplicate(body.bridgeEventId))return json(res,200,{ok:true,duplicate:true});
  noteBridgeSignal(p,String(body.kind||body.event||'loyalty'),{user:body.user||'',amount:Number(body.amount||0)||0});
  if(p==='tiktok'&&String(body.kind||body.event||'').toLowerCase()==='like')recordTapTap(body);
  if(String(body.kind||'').toLowerCase()==='chat')minecraftVoteFromChat(body);
  const result=recordLoyaltyEvent(body);return json(res,200,{ok:true,result,taptap:p==='tiktok'?publicTapTapState():undefined});
 }
 if(pathname==='/api/loyalty'&&req.method==='GET'){
  const limit=Math.max(1,Math.min(50,Number(url.searchParams.get('limit')||loyaltyState.settings.topN||5)||5));
  return json(res,200,{ok:true,loyalty:publicLoyaltyState(limit)});
 }
 if(pathname==='/api/taptap/state'&&req.method==='GET')return json(res,200,{ok:true,...publicTapTapState()});
 if(pathname==='/api/taptap/reset'&&req.method==='POST'){const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});return json(res,200,{ok:true,...resetTapTap()});}
 if(pathname==='/api/taptap/test'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});let b='';b=await readBody(req);let body={};try{body=JSON.parse(b||'{}')}catch{}
  const preview=tapTapPreviewState(body.amount);broadcast(preview);if(tapTapPreviewTimer)clearTimeout(tapTapPreviewTimer);tapTapPreviewTimer=setTimeout(()=>broadcast(publicTapTapState()),5000);
  return json(res,200,{ok:true,...preview});
 }
 if(pathname==='/api/loyalty/settings'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});let b='';b=await readBody(req);const body=JSON.parse(b||'{}');
  loyaltyState.settings={...loyaltyState.settings,rotateSeconds:Math.max(3,Math.min(30,Number(body.rotateSeconds)||8)),topN:Math.max(3,Math.min(10,Number(body.topN)||5)),activeWindowMinutes:Math.max(3,Math.min(20,Number(body.activeWindowMinutes)||10))};
  await persistLoyalty();pushLoyalty();return json(res,200,{ok:true,loyalty:publicLoyaltyState(10)});
 }
 if(pathname==='/api/loyalty/test'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});let b='';b=await readBody(req);const body=JSON.parse(b||'{}');
  const p=loyaltyPlatform(body.platform||['tiktok','twitch','kick'][Math.floor(Math.random()*3)]);if(!p)return json(res,400,{ok:false,error:'Plataforma no válida'});
  const names=['UsuarioUno','CreadorDos','LaMVP','ShadowLive','TeamLive','ChatActivo','LunaChat'];
  for(let i=0;i<5;i++){const name=names[(i+(p==='twitch'?1:p==='kick'?2:0))%names.length];const rec=ensureLoyaltyUser(p,name,name,'');if(rec){rec.u.score=Math.max(Number(rec.u.score)||0,120+(5-i)*95+Math.floor(Math.random()*35));rec.u.lastSeen=Date.now()-i*40000;rec.u.stats.comments=Math.max(Number(rec.u.stats.comments)||0,8+i*2);rec.u.activeDays=Math.max(Number(rec.u.activeDays)||0,2+i)}}
  scheduleLoyaltySave();pushLoyalty();return json(res,200,{ok:true,loyalty:publicLoyaltyState(10)});
 }
 if(pathname==='/api/loyalty/reset'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});let b='';b=await readBody(req);const body=JSON.parse(b||'{}');const p=loyaltyPlatform(body.platform||'');
  if(p)loyaltyState.users[p]={};else loyaltyState.users={tiktok:{},twitch:{},kick:{},youtube:{}};loyaltyRuntime.clear();await persistLoyalty();pushLoyalty();return json(res,200,{ok:true,loyalty:publicLoyaltyState(10)});
 }
 if(pathname==='/api/internal/viewers'&&req.method==='POST'){
  if(!requireInternalBridge(req,res))return;let b='';b=await readBody(req);const body=JSON.parse(b||'{}');if(CLOUD_MODE&&(!activeUserId||String(body.profileId||'')!==activeUserId))return json(res,202,{ok:true,ignored:'stale-creator-event'});
  if(!['tiktok','twitch','kick','youtube','starvios'].includes(body.platform))return json(res,400,{ok:false,error:'Plataforma no válida'});
  // TikTok usa una sola conexión LIVE en chat-server. Ese bridge alimenta chat, eventos,
  // contador y widgets; no se abre un segundo TikTokLiveConnection para el contador.
  const source=String(body.source||'').trim()||(body.platform==='kick'?'Kick browser realtime':body.platform==='tiktok'?'TikTok LIVE bridge':'Twitch IRC bridge');
  if(body.platform==='starvios'&&body.count===null){
   viewerMeta.starvios.available=false;
   viewerMeta.starvios.source=source+' · sin cifra verificable';
   viewers.starvios=0;
   pushViewers();
   return json(res,200,{ok:true,accepted:false,available:false,viewers:currentViewers(),meta:viewerMeta.starvios});
  }
  // null: la API no publicó un contador. Nunca convertirlo en cero.
  if(body.count===null&&(body.platform==='youtube'||body.platform==='twitch')){
   viewerMeta[body.platform].source=source+' · sin cifra verificable';
   viewerMeta[body.platform].available=false;
   pushViewers();
   return json(res,200,{ok:true,accepted:false,available:false,viewers:currentViewers(),meta:viewerMeta[body.platform]});
  }
  const transientTikTokBridgeZero=body.platform==='tiktok'&&Number(body.count)===0&&/bridge disconnected|chat.*desconect|socket.*disconnect/i.test(source)&&tiktokDedicatedCounterHealthy();
  const accepted=transientTikTokBridgeZero?false:setViewers(body.platform,body.count,source);
  if(transientTikTokBridgeZero)viewerMeta.tiktok.source='TikTok chat reconectando · contador dedicado activo';
  // El bridge actualiza el valor visible, pero NO marca sana la conexión dedicada.
  // Así el watchdog puede reparar un contador dedicado zombi sin afectar el dato del bridge.
  noteBridgeSignal(body.platform,'viewer',{count:Number(body.count)||0,source,accepted});
  return json(res,200,{ok:true,accepted,viewers:currentViewers(),meta:viewerMeta[body.platform]});
 }
 if(pathname==='/api/follower-goals'&&req.method==='GET')return json(res,200,publicFollowerGoals());
 if(pathname==='/api/follower-goals'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}'),next={...followerGoals.settings};for(const p of ['tiktok','twitch','kick','starvios'])if(body[p])next[p]={start:Math.max(0,Number(body[p].start)||0),goal:Math.max(1,Number(body[p].goal)||1),show:body[p].show!==false};followerGoals.settings=next;if(body.resetGained)followerGoals.gained={tiktok:0,twitch:0,kick:0,starvios:0};await persistFollowerGoals();broadcast({type:'follower-goals',state:publicFollowerGoals()});return json(res,200,{ok:true,...publicFollowerGoals()})}
 if(pathname==='/api/viewers'){const v=currentViewers();return json(res,200,{ok:true,viewers:v,activePlatforms:activeWidgetPlatforms(),accounts:Object.fromEntries(['tiktok','kick','twitch','youtube'].map(p=>[p,accountFromAuth(p)])),total:Object.values(v).reduce((a,n)=>a+(Number(n)||0),0),meta:viewerMeta,testMode:viewerTest.enabled,updatedAt:Date.now()})}
 if(pathname==='/api/counter-settings'&&req.method==='GET')return json(res,200,{ok:true,settings:publicCounterSettings()});
 if(pathname==='/api/counter-settings'&&req.method==='POST'){let b='';b=await readBody(req);const settings=normalizeCounterWidgetSettings(JSON.parse(b||'{}'));autoPrefs={...autoPrefs,counterStyle:settings.style,counterCardColor:settings.counterCardColor,counterEdge:settings.edge,counterEdgeOffset:settings.edgeOffset};await persistAutoPrefs();broadcast({type:'counter-settings',settings});return json(res,200,{ok:true,settings})}
 if(pathname==='/api/counter/connect'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}');try{if(body.platform==='tiktok'){autoPrefs.counterTikTok=String(body.value||'');autoPrefs.counterTikTokEnabled=true;await persistAutoPrefs();const r=await connectCounterTikTok(body.value);return json(res,200,{ok:true,...r,viewers:currentViewers()})}if(body.platform==='twitch'){autoPrefs.counterTwitch=String(body.value||'');autoPrefs.counterTwitchEnabled=true;await persistAutoPrefs();const r=await connectCounterTwitch(body.value);return json(res,200,{ok:true,...r,viewers:currentViewers()})}if(body.platform==='kick'){const v=String(body.value||'').trim();const slug=v.replace(/^https?:\/\/(www\.)?kick\.com\//i,'').split(/[/?#]/)[0].replace(/^@/,'');if(!slug)throw Error('Pon el link o usuario de Kick.');autoPrefs.counterKick=`https://kick.com/${slug}`;autoPrefs.counterKickEnabled=true;await persistAutoPrefs();await refreshKick();return json(res,200,{ok:true,slug,viewers:currentViewers()})}return json(res,400,{ok:false,error:'Plataforma no válida'})}catch(e){return json(res,400,{ok:false,error:e?.message||String(e)})}}
 if(pathname==='/api/counter/disconnect'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}');if(body.platform==='tiktok'){autoPrefs.counterTikTokEnabled=false;await persistAutoPrefs();const oldCounter=counterTikTok;counterTikTok=null;clearTikTokCounterTimers();counterTikTokLastSignalAt=0;counterTikTokPollFailures=0;if(oldCounter)try{oldCounter.disconnect()}catch{};counterTikTokUser='';setViewers('tiktok',0,'desconectado contador TikTok')}if(body.platform==='twitch'){autoPrefs.counterTwitchEnabled=false;await persistAutoPrefs();if(counterTwitchTimer)clearInterval(counterTwitchTimer);counterTwitchTimer=null;counterTwitchLogin='';setViewers('twitch',0,'desconectado contador Twitch')}if(body.platform==='kick'){autoPrefs.counterKickEnabled=false;await persistAutoPrefs();if(kickViewerTimer)clearInterval(kickViewerTimer);kickViewerTimer=null;kickAppToken='';kickTokenExpiresAt=0;setViewers('kick',0,'desconectado')}return json(res,200,{ok:true,viewers:currentViewers()})}
 if(pathname==='/api/viewers/test'&&req.method==='POST'){
  let b='';b=await readBody(req);let body={};try{body=JSON.parse(b||'{}')}catch{return json(res,400,{ok:false,error:'JSON no válido'})}
  if(viewerTestTimer){clearTimeout(viewerTestTimer);viewerTestTimer=null}
  if(body.enabled===false||String(body.action||'').toLowerCase()==='stop'){
    viewerTest.enabled=false;pushViewers();return json(res,200,{ok:true,testMode:false,viewers:currentViewers(),message:'Modo prueba desactivado. Volvieron los contadores reales.'});
  }
  const clamp=v=>Math.max(0,Math.min(999999,Math.trunc(Number(v)||0)));
  viewerTest.enabled=true;
  viewerTest.tiktok=clamp(body.tiktok ?? body.count ?? 100);
  viewerTest.twitch=clamp(body.twitch ?? 0);
  viewerTest.kick=clamp(body.kick ?? 0);
  pushViewers();
  viewerTestTimer=setTimeout(()=>{viewerTest.enabled=false;viewerTestTimer=null;pushViewers()},5*60*1000);viewerTestTimer.unref?.();
  return json(res,200,{ok:true,testMode:true,viewers:currentViewers(),message:'Modo prueba activo por un máximo de 5 minutos.'});
 }
 if(pathname==='/api/ai-config'&&req.method==='GET')return json(res,200,{ok:true,configured:!!oauthConfig.openai?.apiKey,provider:'OpenAI'});
 if(pathname==='/api/ai-config'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}');const apiKey=String(body.apiKey||'').trim();if(!apiKey)return json(res,400,{ok:false,error:'Falta la API key'});oauthConfig.openai={...(oauthConfig.openai||{}),apiKey};await persistOAuthConfig();return json(res,200,{ok:true,configured:true})}
 if(pathname==='/api/ai-alert'&&req.method==='POST'){let b='';b=await readBody(req);if(b.length>8*1024*1024)return json(res,413,{ok:false,error:'La imagen es demasiado grande'});const body=JSON.parse(b||'{}');const key=oauthConfig.openai?.apiKey;if(!key)return json(res,400,{ok:false,error:'IA real no configurada'});const userPrompt=String(body.prompt||'').trim();if(!userPrompt)return json(res,400,{ok:false,error:'Falta la descripción'});const event=String(body.event||'follow');const eventLabel=({follow:'nuevo seguidor',sub:'nueva suscripción',gift:'nuevo regalo',cheer:'Bits/apoyo'})[event]||'evento de stream';const layout=String(body.layout||'creative'),intensity=String(body.intensity||'high');const allowFrame=body.frame!==false,allowParticles=body.particles!==false;const content=[{type:'input_text',text:`Diseña una ALERTA COMPLETA premium para streaming de ${eventLabel}, no simplemente el avatar original. Petición del creador: ${userPrompt}. Usa el avatar de referencia como personaje principal conservando fielmente identidad, rostro, peinado y ropa, pero intégralo en una composición nueva y espectacular. Estilo de composición: ${layout}. Intensidad visual: ${intensity}. ${allowFrame?'Puedes crear marcos, placas, cintas, formas 3D o bordes decorativos cuando mejoren el diseño.':'Evita marcos cerrados.'} ${allowParticles?'Incluye efectos visuales apropiados como destellos, confeti, energía, partículas o elementos temáticos.':''} El resultado debe sentirse como una alerta profesional de streamer: personaje con pose/expresión adaptada al evento, composición dinámica, espacio visual claro donde GREÑA superpondrá después el nombre real del usuario y el mensaje. NO incrustes nombres, frases ni texto legible en la imagen. Fondo completamente transparente, sin escenario ni rectángulo de fondo. Crea una composición original y muy trabajada, lista para OBS. Devuelve solamente la imagen.`}];if(body.image&&String(body.image).startsWith('data:image/'))content.push({type:'input_image',image_url:body.image});const rr=await fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{Authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',input:[{role:'user',content}],tools:[{type:'image_generation',model:'gpt-image-2.5-sunburst',background:'transparent',output_format:'png',quality:'high',size:'1024x1024',action:'auto'}],tool_choice:{type:'image_generation'}})});const rd=await rr.json().catch(()=>({}));if(!rr.ok)throw Error(rd.error?.message||`OpenAI HTTP ${rr.status}`);const call=(rd.output||[]).find(x=>x.type==='image_generation_call'&&x.result);if(!call?.result)throw Error('La IA no devolvió una imagen.');const image='data:image/png;base64,'+call.result;const theme=/terror|miedo|zombi|dayz/i.test(userPrompt)?'Terror / supervivencia':/anime/i.test(userPrompt)?'Anime':/caricatura|divertid|feliz|sorprend/i.test(userPrompt)?'Caricatura divertida':'Gaming neón';const name='NOMBRE_DEL_USUARIO',message=({follow:'¡Gracias por seguirme!',sub:'¡Bienvenido al equipo!',gift:'¡Gracias por el regalo!',cheer:'¡Gracias por el apoyo!'})[event]||'¡Gracias por el apoyo!';const animation=String(body.animation||'pop');const layers=[{id:'ai-art',type:'image',name:'Arte IA',x:50,y:50,w:78,h:78,opacity:100,animation,src:image},{id:'ai-title',type:'text',role:'title',name:'Título',x:50,y:23,w:70,font:24,opacity:100,animation:'slide',text:''},{id:'ai-name',type:'text',role:'name',name:'Usuario',x:50,y:76,w:65,font:36,opacity:100,animation:'pop',text:name},{id:'ai-message',type:'text',role:'message',name:'Mensaje',x:50,y:86,w:70,font:18,opacity:95,animation:'float',text:message}];const concept={event,theme,name,message,accent:'#a855f7',accent2:'#22d3ee',duration:6,nameSize:36,animation,layers};return json(res,200,{ok:true,generated:true,image,concept})}
 if(pathname==='/api/social-settings'&&req.method==='GET'){const linkedNetworks=['tiktok','twitch','kick','youtube'].filter(p=>p==='tiktok'?!!(savedAuth.tiktok?.username||savedAuth.tiktok?.sessionId||savedAuth.tiktok?.access_token):p==='twitch'?!!(savedAuth.twitch?.access_token||savedAuth.twitch?.login||savedAuth.twitch?.displayName||twitchCfg?.login):p==='kick'?!!savedAuth.kick?.access_token:!!savedAuth.youtube?.channelId);const synced={...socialSettings,linkedNetworks,liveNetworks:activeWidgetPlatforms()};for(const p of linkedNetworks){const name=String(accountFromAuth(p)||'').trim();if(name)synced[p+'User']=name}return json(res,200,{ok:true,settings:synced})}
 if(pathname==='/api/social-settings'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}');socialSettings={...socialDefaults,...body,edge:body.edge==='right'?'right':'left',edgeOffset:Math.max(0,Math.min(80,Number(body.edgeOffset)||0))};await safeWriteJson(stateFile('social.json',LEGACY_SOCIAL_FILE),socialSettings);broadcast({type:'social-settings',settings:socialSettings});return json(res,200,{ok:true,settings:socialSettings})}
 if(pathname==='/api/auto-connect'&&req.method==='GET')return json(res,200,{ok:true,prefs:autoPrefs});
 if(pathname==='/api/auto-connect'&&req.method==='POST'){let b='';b=await readBody(req);autoPrefs={...autoPrefs,...JSON.parse(b||'{}')};await persistAutoPrefs();return json(res,200,{ok:true,prefs:autoPrefs})}
 if(pathname==='/webhooks/kick'&&req.method==='POST'){
   let raw='';raw=await readBody(req);
   const verified=await verifyKickWebhook(req,raw).catch(e=>{console.warn('[KICK WEBHOOK VERIFY]',e?.message||e);return false});if(verified==='duplicate')return json(res,200,{ok:true,duplicate:true});if(!verified)return json(res,403,{ok:false,error:'Firma Kick inválida'});
   // El cambio de perfil no puede interrumpir un webhook ya verificado.
   return withAccountTransition(async()=>{
   const eventType=String(req.headers['kick-event-type']||'');
   let body={};try{body=JSON.parse(raw||'{}')}catch{}
   // La firma verifica el origen Kick, pero no significa que el evento sea del creador activo.
   const linkedId=String(savedAuth.kick?.userId||'').trim(),receivedId=String(body.broadcaster?.user_id??body.broadcaster?.id??'').trim();
   const linkedSlug=normalizeKickSlug(savedAuth.kick?.slug||savedAuth.kick?.username||'').toLowerCase();
   const receivedSlug=normalizeKickSlug(body.broadcaster?.channel_slug||body.broadcaster?.username||'').toLowerCase();
   const sameChannel=linkedId&&receivedId?linkedId===receivedId:!!(linkedSlug&&receivedSlug&&linkedSlug===receivedSlug);
   if(!activeUserId||!sameChannel)return json(res,202,{ok:true,ignored:'webhook-for-different-creator'});
   kickEventHealth.lastWebhookAt=Date.now();noteBridgeSignal('kick',eventType,{official:true});pushEventHealth();
   const person=(x={})=>({name:String(x?.username||x?.name||'Usuario'),avatar:String(x?.profile_picture||x?.profilePicture||'')});
   if(eventType==='chat.message.sent'){
     try{const forwarded=await fetch('http://127.0.0.1:8788/api/internal/kick-chat',{method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify(body)});if(!forwarded.ok)throw Error('Puente de chat HTTP '+forwarded.status)}catch(e){console.warn('[KICK CHAT BRIDGE]',e?.message||e)}
   }else if(eventType==='channel.followed'){const u=person(body.follower);alert('Kick','follow',u.name,'te siguió',{avatar:u.avatar,kickEvent:eventType});
   }else if(eventType==='channel.subscription.new'){const u=person(body.subscriber);alert('Kick','sub',u.name,`se suscribió${Number(body.duration)>0?' · '+Number(body.duration)+' mes(es)':''}`,{avatar:u.avatar,months:Number(body.duration||1),kickEvent:eventType});
   }else if(eventType==='channel.subscription.renewal'){const u=person(body.subscriber);alert('Kick','sub',u.name,`renovó su suscripción${Number(body.duration)>0?' · '+Number(body.duration)+' mes(es)':''}`,{avatar:u.avatar,months:Number(body.duration||1),kickEvent:eventType});
   }else if(eventType==='channel.subscription.gifts'){const u=person(body.gifter||{}),count=Math.max(1,Array.isArray(body.giftees)?body.giftees.length:Number(body.count||1)||1);alert('Kick','gift',body.gifter?.is_anonymous?'Anónimo':u.name,'',{avatar:u.avatar,giftName:'Suscripciones regaladas',giftKind:'subscription',count,kickEvent:eventType});
   }else if(eventType==='kicks.gifted'){const u=person(body.sender||{}),gift=body.gift||{},amount=Math.max(0,Number(gift.amount||0)||0),giftName=String(gift.name||'KICKs'),giftImage=extractFirstMediaUrl(gift),giftAnimatedImage=extractAnimatedMediaUrl(gift);alert('Kick','gift',u.name,'',{avatar:u.avatar,giftName,giftKind:'kicks',amount,giftImage,giftAnimatedImage,kickGiftType:String(gift.type||''),kickGiftTier:String(gift.tier||''),giftMessage:String(gift.message||''),pinnedSeconds:Number(gift.pinned_time_seconds||0),kickEvent:eventType});
   }else if(eventType==='livestream.status.updated'){const live=!!body.is_live,slug=String(body?.broadcaster?.channel_slug||body?.broadcaster?.username||currentKickSlug()||'Kick');setStatus('kick',true,live?`${slug} · cuenta vinculada · LIVE activo`:`${slug} · cuenta vinculada · offline`,slug);if(!live)setViewers('kick',0,'Kick livestream.status.updated · offline');
   }
   return json(res,200,{ok:true,event:eventType});
   });
 }
 if(pathname==='/api/kick/config'&&req.method==='GET')return json(res,200,{ok:true,slug:currentKickSlug()});
 if(pathname==='/api/kick/config'&&req.method==='POST'){let body='';body=await readBody(req);try{const d=JSON.parse(body||'{}');oauthConfig.kick={...(oauthConfig.kick||{}),clientId:String(d.clientId??oauthConfig.kick?.clientId??'').trim(),clientSecret:String(d.clientSecret??oauthConfig.kick?.clientSecret??'').trim()};const slug=normalizeKickSlug(d.slug??currentKickSlug());if(slug){autoPrefs.counterKick=`https://kick.com/${slug}`;autoPrefs.counterKickEnabled=true;await persistAutoPrefs()}await persistOAuthConfig();kickAppToken='';kickTokenExpiresAt=0;if(slug)startKickPolling();return json(res,200,{ok:true,slug})}catch(e){return json(res,400,{error:e.message||'Configuración Kick inválida'})}}
 if(pathname==='/api/tiktok/live-link'&&req.method==='POST'){
  let b='';b=await readBody(req);
  try{
   const body=JSON.parse(b||'{}'),target=await resolveTikTokLiveTarget(body.url||body.value||'');
   if(tiktok){const old=tiktok;tiktok=null;try{old.disconnect()}catch{}}
   clearTikTokBridgeDisconnectGrace();
   savedAuth.tiktok={mode:'live-link',username:target.username,liveUrl:target.url,obtained_at:Date.now()};
   await persistAuth();
   autoPrefs.enabled=true;autoPrefs.counterTikTok=target.url;autoPrefs.counterTikTokEnabled=true;
   await persistAutoPrefs();
   await disconnectChatPlatform('tiktok');
   setStatus('tiktok',false,`@${target.username} · conectando por link del LIVE…`,target.username);
   await syncCreatorAccount('tiktok',target.username);
   connectCounterTikTok(target.url).catch(e=>console.warn('Contador TikTok por link:',e?.message||e));
   return json(res,200,{ok:true,username:target.username,url:target.url,message:`TikTok vinculado al LIVE de @${target.username}.`});
  }catch(e){return json(res,400,{ok:false,error:e?.message||String(e)})}
 }
 if(pathname==='/api/easy-connect'&&req.method==='POST'){let b='';b=await readBody(req);try{const body=JSON.parse(b||'{}'),p=String(body.platform||'').toLowerCase(),raw=String(body.value||'').trim();if(!['tiktok','twitch','kick'].includes(p)||!raw)return json(res,400,{ok:false,error:'Falta plataforma o usuario'});let value=raw;if(p==='tiktok'){const u=parseTikTokUser(raw);value=`https://www.tiktok.com/@${u}/live`;autoPrefs.counterTikTok=value;autoPrefs.counterTikTokEnabled=true;await persistAutoPrefs()}if(p==='twitch'){const u=parseTwitchLogin(raw);value=`https://www.twitch.tv/${u}`;autoPrefs.counterTwitch=value;autoPrefs.counterTwitchEnabled=true;await persistAutoPrefs();connectCounterTwitch(value).catch(()=>{})}if(p==='kick'){const u=raw.replace(/^https?:\/\/(www\.)?kick\.com\//i,'').split(/[/?#]/)[0].replace(/^@/,'');value=`https://kick.com/${u}`;autoPrefs.counterKick=value;autoPrefs.counterKickEnabled=true;await persistAutoPrefs();startKickPolling()}const r=await fetch('http://127.0.0.1:8788/api/connection-prefs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({autoConnect:true,[p+'Url']:value,[p+'Enabled']:true})});if(!r.ok)throw Error('GREÑA Chat no respondió');return json(res,200,{ok:true,platform:p,value,message:'Guardado. GREÑA conectará esta cuenta automáticamente.'})}catch(e){return json(res,400,{ok:false,error:e?.message||String(e)})}}
 if(pathname==='/api/moderation/action'&&req.method==='POST'){
  let raw='';raw=await readBody(req);try{const body=JSON.parse(raw||'{}');const out=await moderationAction(body);return json(res,200,out)}catch(e){const msg=e?.message||String(e);const reconnect=/scope|permission|401|403|unauthor|forbidden/i.test(msg);return json(res,400,{ok:false,error:msg,reconnect})}
 }
 if(pathname==='/api/gift-catalog'&&req.method==='GET'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
  const force=url.searchParams.get('refresh')==='1';
  if(force||!sourceIsFresh('tiktok')){try{await refreshTikTokGiftCatalog(force)}catch(e){giftCatalogCache.sources.tiktok={...(giftCatalogCache.sources.tiktok||{}),source:TIKTOK_GIFT_SOURCE_URL,error:e?.message||String(e),lastErrorAt:Date.now()}}}
  if(twitchCfg?.token&&(force||!sourceIsFresh('twitch'))){try{await refreshTwitchGiftCatalog(force)}catch(e){giftCatalogCache.sources.twitch={...(giftCatalogCache.sources.twitch||{}),source:'Twitch Helix',error:e?.message||String(e),lastErrorAt:Date.now()}}}
  ensureBuiltInGiftCatalog();const data=publicGiftCatalog({platform:url.searchParams.get('platform')||'',q:url.searchParams.get('q')||'',animatedOnly:url.searchParams.get('animated')==='1'});return json(res,200,{ok:true,...data});
 }
 if(pathname==='/api/gift-catalog/refresh'&&req.method==='POST'){
  const su=sessionUser(req);if(!su)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});const results={};
  try{results.tiktok=await refreshTikTokGiftCatalog(true)}catch(e){results.tiktok={ok:false,error:e?.message||String(e)}}
  try{results.twitch=await refreshTwitchGiftCatalog(true)}catch(e){results.twitch={ok:false,error:e?.message||String(e)}}
  ensureBuiltInGiftCatalog();return json(res,200,{ok:true,results,...publicGiftCatalog()});
 }
 if(pathname==='/api/chat/live-messages'&&req.method==='GET'){
  try{
   const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),1600);
   try{const upstream=await fetch('http://127.0.0.1:8788/api/live-messages'+url.search,{signal:controller.signal,cache:'no-store'});
    if(!upstream.ok)throw Error('chat offline');const payload=await upstream.json();return json(res,200,payload);
   }finally{clearTimeout(timeout)}
  }catch{return json(res,503,{ok:false,messages:[],error:'El motor de chat está reconectando'})}
 }
 if(pathname==='/api/status')return json(res,200,{ok:true,profile:publicUser(usersStore.users.find(u=>u.id===activeUserId)),status:publicStatus(),bridgeRuntime,eventHealth:eventHealthSnapshot(),authService:{configured:authService.configured,reachable:authService.reachable,url:AUTH_SERVICE_URL?AUTH_SERVICE_URL.replace(/\/\/[^/]+/,'//'+new URL(AUTH_SERVICE_URL).host):'',providers:authService.providers,lastError:authService.lastError},oauthConfigured:{tiktok:configured('tiktok'),twitch:configured('twitch'),kick:configured('kick'),youtube:configured('youtube')}});
 if(pathname==='/api/event-health'&&req.method==='GET')return json(res,200,{ok:true,eventHealth:eventHealthSnapshot()});
 if(pathname==='/api/auth-service/refresh'&&req.method==='POST'){await loadAuthServiceConfig();return json(res,200,{ok:true,authService});}
 if(pathname==='/api/activity'){const limit=Math.max(1,Math.min(120,Number(url.searchParams.get('limit')||40)||40));return json(res,200,{ok:true,activity:activityHistory.slice(0,limit)});}
 if(pathname.startsWith('/api/oauth-config/')&&req.method==='GET'){const p=pathname.split('/').pop();if(!['twitch'].includes(p))return json(res,400,{ok:false,error:'Plataforma no válida'});return json(res,200,{ok:true,clientId:oauthConfig[p]?.clientId||'',hasClientSecret:!!oauthConfig[p]?.clientSecret});}
 if(pathname==='/api/oauth-config'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}');const p=body.platform;if(!['twitch'].includes(p))return json(res,400,{ok:false,error:'Plataforma no válida'});const clientId=String(body.clientId||'').trim();if(!clientId)return json(res,400,{ok:false,error:'Falta el Client ID'});const clientSecret=String(body.clientSecret||'').trim();oauthConfig[p]={...oauthConfig[p],clientId,...(clientSecret?{clientSecret}: {})};await persistOAuthConfig();return json(res,200,{ok:true,configured:configured(p)});}

 if(pathname==='/api/afterglow-settings'&&req.method==='GET')return json(res,200,{ok:true,settings:afterglowSettings});
 if(pathname==='/api/afterglow-settings'&&req.method==='POST')return withAccountTransition(async()=>{
   if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'});
   const body=JSON.parse((await readBody(req))||'{}');
   afterglowSettings=normalizeAfterglowSettings(body);
   if(activeUserId)await safeWriteJson(profileFile('afterglow-settings.json'),afterglowSettings);
   broadcast({type:'afterglow-settings',settings:afterglowSettings});
   return json(res,200,{ok:true,settings:afterglowSettings});
 });
 if(pathname==='/api/alert-style'&&req.method==='GET')return json(res,200,{ok:true,style:['classic','option-a'].includes(autoPrefs.alertStyle)?autoPrefs.alertStyle:'classic'});
 if(pathname==='/api/alert-style'&&req.method==='POST')return withAccountTransition(async()=>{if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA vencida.'});let b='';b=await readBody(req);const body=JSON.parse(b||'{}');const style=String(body.style||'classic');if(!['classic','option-a'].includes(style))return json(res,400,{ok:false,error:'Estilo de alerta no válido.'});autoPrefs.alertStyle=style;await persistAutoPrefs();broadcast({type:'alert-style',style});return json(res,200,{ok:true,style})});
 // Alertas personalizadas: aisladas por perfil; ningún navegador sin sesión puede editarlas.
  if(pathname==='/api/custom-alerts'&&req.method==='GET')return json(res,200,{ok:true,alerts:customAlerts});
  if(pathname==='/api/custom-alerts'&&req.method==='POST')return withAccountTransition(async()=>{
    const user=sessionUser(req);if(!user)return json(res,401,{ok:false,error:'Inicia sesión en GREÑA.'});
    const body=JSON.parse((await readBody(req))||'{}');
    const next=normalizeCustomRules(body.alerts);
    await safeWriteJson(profileFile('custom-alerts.json',user.id),next);
    customAlerts=next;customAlertCooldowns.clear();
    return json(res,200,{ok:true,alerts:next});
  });
  if(pathname==='/api/custom-alerts/test'&&req.method==='POST'){
    if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'});
    const b=JSON.parse((await readBody(req))||'{}'),rule=normalizeCustomRule(b.rule);
    const platform=rule.platforms.includes(String(b.platform||'').toLowerCase())?String(b.platform).toLowerCase():rule.platforms[0];
    const ev=rule.events.includes(b.event)?b.event:rule.events[0];
    const eventKind=['giftsub','subrenew','shower'].includes(ev)?ev:undefined;
    const event=['giftsub','shower'].includes(ev)?'gift':ev==='subrenew'?'sub':ev;
    const sample={platform:platform==='starvios'?'Starvios':platform==='tiktok'?'TikTok':platform==='twitch'?'Twitch':platform==='kick'?'Kick':'YouTube',
      event,eventKind,name:'USUARIO_PRUEBA',giftName:rule.conditions.giftName||'Rosa',
      giftImage:'/assets/youtube-events/superchat.svg',count:Math.max(5,rule.conditions.minCount||0),
      totalDiamonds:Math.max(100,rule.conditions.minValue||0),bits:Math.max(500,rule.conditions.minValue||0),amount:Math.max(500,rule.conditions.minValue||0),
      customRuleId:rule.id,customAction:rule.action,receivedAt:Date.now(),isPreview:true};
    broadcast({type:'alert',alert:sample});
    return json(res,200,{ok:true,message:'Prueba enviada a OBS.'});
  }
  const customMediaMatch=/^\/api\/custom-alerts\/media\/([A-Za-z0-9_-]{10,80})\.(png|jpg|gif|webp|mp3|wav|ogg|mp4|webm)$/.exec(pathname);
  if(customMediaMatch&&req.method==='GET'){
    if(!activeUserId||(CLOUD_MODE&&!sessionUser(req)&&!obsAuthorized(req)))return json(res,401,{ok:false,error:'Enlace privado requerido.'});
    const ext=customMediaMatch[2],mimeType={png:'image/png',jpg:'image/jpeg',gif:'image/gif',webp:'image/webp',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',mp4:'video/mp4',webm:'video/webm'}[ext];
    const file=join(profileDir(), 'custom-alert-media',customMediaMatch[1]+'.'+ext);
    let blob;try{blob=await readFile(file)}catch{return json(res,404,{ok:false,error:'Archivo multimedia no encontrado.'})}
    res.writeHead(200,{'content-type':mimeType,'content-length':blob.length,'cache-control':'private, no-store','x-content-type-options':'nosniff'});
    return res.end(blob);
  }
  if(pathname==='/api/custom-alerts/media'&&req.method==='POST')return withAccountTransition(async()=>{
    const user=sessionUser(req);if(!user)return json(res,401,{ok:false,error:'Sesión GREÑA requerida.'});
    const b=JSON.parse((await readBody(req))||'{}');
    const types={'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','audio/mpeg':'mp3','audio/mp3':'mp3','audio/wav':'wav','audio/ogg':'ogg','video/mp4':'mp4','video/webm':'webm'};
    const type=String(b.mime||'').toLowerCase(),ext=types[type],encoded=String(b.data||'');
    if(!ext||!encoded||encoded.length>8400000||!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))return json(res,400,{ok:false,error:'Formato o tamaño no permitido (máximo 6 MB).'});
    const buf=Buffer.from(encoded,'base64');
    if(!buf.length||buf.length>6*1024*1024)return json(res,413,{ok:false,error:'El archivo supera 6 MB.'});
    const sig=buf.subarray(0,16),str=(a,z)=>buf.toString('ascii',a,z);
    const valid=ext==='png'?sig.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):
      ext==='jpg'?sig[0]===255&&sig[1]===216:
      ext==='gif'?/^GIF8[79]a$/.test(str(0,6)):
      ext==='webp'?str(0,4)==='RIFF'&&str(8,12)==='WEBP':
      ext==='mp3'?str(0,3)==='ID3'||(sig[0]===255&&(sig[1]&0xe0)===0xe0):
      ext==='wav'?str(0,4)==='RIFF'&&str(8,12)==='WAVE':
      ext==='ogg'?str(0,4)==='OggS':
      ext==='mp4'?str(4,8)==='ftyp':
      ext==='webm'?sig.subarray(0,4).equals(Buffer.from([26,69,223,163])):false;
    if(!valid)return json(res,415,{ok:false,error:'El contenido no coincide con el formato declarado.'});
    const id=randomBytes(18).toString('base64url'),dir=join(profileDir(user.id),'custom-alert-media');
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,id+'.'+ext),buf,{flag:'wx'});
    return json(res,200,{ok:true,url:'/api/custom-alerts/media/'+id+'.'+ext});
  });
  if(pathname==='/api/designs'&&req.method==='GET')return json(res,200,{ok:true,designs:savedAlertDesigns});
 if(pathname==='/api/design'&&req.method==='POST')return withAccountTransition(async()=>{if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA vencida.'});let b='';b=await readBody(req);const d=JSON.parse(b||'{}');const ev=String(d.event||'follow');savedAlertDesigns[ev]={...d,soundProfileVersion:SOUND_PROFILE_VERSION};await safeWriteJson(stateFile('alert-designs.json',LEGACY_ALERTS_FILE),savedAlertDesigns);return json(res,200,{ok:true,event:ev})});
 if(pathname==='/api/alert'&&req.method==='POST')return withAccountTransition(async()=>{if(!sessionUser(req))return json(res,401,{ok:false,error:'Sesión GREÑA vencida.'});let b='';b=await readBody(req);const a=JSON.parse(b||'{}');if(String(a.platform||'').toLowerCase()==='starvios')return json(res,410,{ok:false,error:'Plataforma retirada.'});if(a.platform&&a.event&&['follow','sub','gift','cheer','share','raid','like'].includes(String(a.event))){alert(String(a.platform),String(a.event),a.name,a.action||'',a)}else{broadcast({type:'alert',alert:{...a,receivedAt:Date.now()}})}return json(res,200,{ok:true})});
 if(pathname==='/api/tiktok/browser-login'&&req.method==='POST'){json(res,202,{ok:true,message:'Abriendo TikTok…'});beginTikTokBrowserLogin().catch(e=>{console.error('TikTok Browser Login:',e);if(tiktokLoginContext){tiktokLoginContext.close().catch(()=>{});tiktokLoginContext=null}setStatus('tiktok',false,'Error de login: '+(e?.message||e))});return}
 // El cliente de escritorio prepara la autorización usando SU sesión; Chrome solo recibe URL Kick.
 // No se acepta ningún GREÑA ID ni redirect URI del navegador como entrada del cliente.
 if(pathname==='/api/oauth/kick/prepare'&&req.method==='POST'){
   if(!sessionUser(req))return json(res,401,{ok:false,error:'Inicia sesión con GREÑA ID en la aplicación.'});
   res.setHeader('Cache-Control','no-store');
   return beginOAuth('kick',req,res,true);
 }
 // Electron permite solamente esta ventana local y protegida para preparar Kick.
 // No inicia OAuth por si sola: el POST autenticado crea el state en la sesión GREÑA actual.
 if(pathname==='/oauth/kick/ready'&&req.method==='GET'){
   if(!sessionUser(req))return callbackPage(res,false,'Inicia sesión con GREÑA ID antes de conectar Kick.');
   res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
   res.end('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GREÑA Live · Kick</title><style>html,body{margin:0;min-height:100%;background:#0a0908;color:#f5efe3;font:16px Segoe UI,Arial,sans-serif;display:grid;place-items:center;text-align:center}main{padding:24px;border:1px solid #6d5226;border-radius:18px;background:#131110;max-width:430px}h2{color:#d9a441}</style><main><h2>GREÑA Live · Kick</h2><p>Completa la autorización de Kick en tu navegador.</p><p>Esta ventana se cerrará cuando la cuenta quede conectada.</p></main></html>');
   return;
 }
 const m=pathname.match(/^\/oauth\/(tiktok|twitch|kick|youtube)\/(start|callback)$/);if(m){if(m[2]==='start')return await beginOAuth(m[1],req,res);return await withAccountTransition(()=>finishOAuth(m[1],url,res,req))}
 if(pathname==='/api/twitch/device/status'&&req.method==='GET'){
  const id=String(url.searchParams.get('id')||''),session=twitchDeviceSessions.get(id);if(!session||sessionUser(req)?.id!==session.userId)return json(res,404,{ok:false,error:'Esta autorización de Twitch ya no existe o venció.'});
  return json(res,200,{ok:true,status:session.status,message:session.message||'',account:session.account||'',expiresAt:session.expiresAt});
 }
 if(pathname==='/auth/twitch/callback')return twitchImplicitCallback(res);
 if(pathname==='/api/twitch/token'&&req.method==='POST'){let b='';b=await readBody(req);const body=JSON.parse(b||'{}'),st=oauthState.get(body.state);oauthState.delete(body.state);if(!st||st.platform!=='twitch'||Date.now()-st.created>10*60e3)throw Error('La autorización de Twitch expiró. Pulsa Iniciar sesión de nuevo.');const owner=sessionUser(req);if(!st.userId||!owner||owner.id!==st.userId||owner.id!==activeUserId)throw Error('La autorización de Twitch no corresponde a la sesión activa.');if(!body.token)throw Error('Twitch no devolvió un token.');savedAuth.twitch={access_token:body.token,mode:'implicit'};await persistAuth();await startTwitch(body.token);return json(res,200,{ok:true,message:`Twitch conectado como ${twitchCfg?.login||'tu cuenta'}.`})}
 if(pathname.startsWith('/api/disconnect/')&&req.method==='POST'){
  const p=pathname.split('/').pop();delete savedAuth[p];await persistAuth();
  if(['tiktok','twitch','kick','youtube','starvios'].includes(p))await disconnectChatPlatform(p);
  if(p==='tiktok'){clearTikTokBridgeDisconnectGrace();autoPrefs.counterTikTokEnabled=false;autoPrefs.counterTikTok='';await persistAutoPrefs();const oldCounter=counterTikTok;counterTikTok=null;clearTikTokCounterTimers();counterTikTokUser='';counterTikTokLastSignalAt=0;counterTikTokPollFailures=0;if(oldCounter)try{oldCounter.disconnect()}catch{};setViewers('tiktok',0,'desconectado TikTok manual');if(tiktok){try{tiktok.disconnect()}catch{}tiktok=null}if(tiktokLoginContext){try{await tiktokLoginContext.close()}catch{}tiktokLoginContext=null}}
  if(p==='twitch'){setViewers('twitch',0);if(twitchViewerTimer)clearInterval(twitchViewerTimer);twitchViewerTimer=null;if(twitchValidationTimer)clearInterval(twitchValidationTimer);twitchValidationTimer=null;twitchCfg=null;twitchFollowerCache.clear();twitchEventHealth.ready=false;twitchEventHealth.active=[];twitchEventHealth.failed=[];twitchEventHealth.lastError='';if(twitchWS)try{twitchWS.close()}catch{};twitchWS=null}
  if(p==='kick'){kickViewerStabilizer.reset();if(kickViewerTimer)clearInterval(kickViewerTimer);kickViewerTimer=null;kickAppToken='';kickTokenExpiresAt=0;kickEventHealth.subscriptionsReady=false;kickEventHealth.active=[];kickEventHealth.failed=[];kickEventHealth.lastWebhookAt=0;kickEventHealth.lastError='';setViewers('kick',0,'desconectado contador Kick')}
  if(p==='starvios'){status.starvios={connected:false,account:'',label:'No conectado'};bridgeRuntime.starvios=false;starviosLive={live:false,known:false,updatedAt:Date.now()};setViewers('starvios',0,'Starvios desconectado');}
  if(p==='youtube')setViewers('youtube',0,'YouTube desvinculado');
  setStatus(p,false,'No conectado');pushEventHealth();return json(res,200,{ok:true,eventHealth:eventHealthSnapshot()});
 }
 if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);return res.end('Método no permitido')}
 if((pathname==='/alerts.html'||pathname==='/widgets.html'||pathname==='/gift-catalog.html'||pathname==='/cam-room.html')&&url.searchParams.get('embed')!=='1'){
   const target=pathname==='/alerts.html'?'alerts':pathname==='/widgets.html'?'widgets':pathname==='/cam-room.html'?'cam':'catalog';
   res.writeHead(302,{location:`/#${target}`,'cache-control':'no-store'});
   return res.end();
 }
 // Páginas del panel que requieren sesión.
 // IMPORTANTE: viewers.html es un widget OBS y debe ser público; OBS no comparte la cookie de sesión del navegador.
 const interactive=new Set(['/','/index.html','/live-panel.html','/preview.html','/afterglow-studio.html','/alerts.html','/custom-alerts.html','/widgets.html','/widget-compact.html','/gift-catalog.html','/cam-room.html','/mode.html','/mobile.html','/mobile-device.html','/license.html','/license-admin.html','/dynamics.html']);
  if(CLOUD_MODE&&OBS_PUBLIC_PAGES.has(pathname)&&!sessionUser(req)&&!obsAuthorized(req))return json(res,401,{ok:false,error:'Este widget necesita el enlace privado actualizado de OBS.'});
  if(OBS_PUBLIC_PAGES.has(pathname))assignObsCookie(req,res);
 if(interactive.has(pathname)){const su=sessionUser(req);const pairingLanding=pathname==='/mobile.html'&&/^[A-Za-z0-9_-]{40,60}$/.test(url.searchParams.get('pair')||'');if(!su&&!pairingLanding){res.writeHead(302,{location:'/login.html','cache-control':'no-store'});return res.end()}if(su&&!su.email){res.writeHead(302,{location:'/login.html#recovery-email','cache-control':'no-store'});return res.end()}}
 const file=resolveStaticFile(pathname);if(!file){res.writeHead(404,{'content-type':'text/plain; charset=utf-8'});return res.end('No encontrado')}const abs=join(ROOT,file);if(!abs.startsWith(ROOT)){res.writeHead(404,{'content-type':'text/plain; charset=utf-8'});return res.end('No encontrado')}const data=await readFile(abs);
 // Stamp the initial OBS HTML with the deployment version, so its first poll
 // can detect a newly deployed release even if CEF kept an older document alive.
 const page=file==='afterglow-overlay.html'?data.toString('utf8').replace('GRENA_RELEASE_PLACEHOLDER',OVERLAY_BUILD_ID):data;
 res.writeHead(200,{'content-type':mime[extname(file).toLowerCase()]||'application/octet-stream','cache-control':'no-store, max-age=0','x-content-type-options':'nosniff'});res.end(req.method==='HEAD'?undefined:page)
 }catch(e){console.error(pathname,e);if(pathname.startsWith('/oauth/'))return callbackPage(res,false,e?.message||String(e));if(pathname.startsWith('/api/'))return json(res,e?.statusCode||400,{ok:false,error:e?.message||String(e)});res.writeHead(404,{'content-type':'text/plain; charset=utf-8'});res.end('No encontrado')}});
// Gateway público mínimo de Cam Room. Cloudflare apunta aquí, nunca al panel 8787.
const CAM_GATEWAY_FILES=new Set(['/cam-join.html','/cam-join.js','/cam-room.css','/cam-webrtc.js','/cam-source.html','/cam-source.js']);
const camGatewayServer=http.createServer(async(req,res)=>{
 let url,pathname='/';
 try{if(!safeReqPath(req.url))throw 0;url=new URL(req.url,'http://127.0.0.1');pathname=url.pathname}catch{res.writeHead(400,{'content-type':'text/plain; charset=utf-8'});return res.end('Solicitud no válida')}
 const headers={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','permissions-policy':'camera=(self), microphone=(self)'};
 try{
  if(pathname==='/health')return json(res,200,{ok:true,app:'GREÑA Cam Gateway',port:CAM_GATEWAY_PORT});
  if(pathname==='/api/cam-room/invite'&&req.method==='GET'){
   const room=camRoomByInvite(url.searchParams.get('token'));if(!room)return json(res,404,{ok:false,error:'Invitación inválida o vencida.'});
   for(const [k,v] of Object.entries(headers))res.setHeader(k,v);return json(res,200,{ok:true,room:{id:room.id,code:room.code,hostName:room.ownerName,createdAt:room.createdAt},secureContextRequired:true});
  }
  if((req.method==='GET'||req.method==='HEAD')&&CAM_GATEWAY_FILES.has(pathname)){
   const file=pathname.slice(1),data=await readFile(join(APP_ROOT,file));res.writeHead(200,{'content-type':mime[extname(file).toLowerCase()]||'application/octet-stream',...headers});return res.end(req.method==='HEAD'?undefined:data);
  }
  res.writeHead(404,{'content-type':'text/plain; charset=utf-8',...headers});res.end('GREÑA Cam Room · recurso no disponible');
 }catch(e){res.writeHead(500,{'content-type':'text/plain; charset=utf-8',...headers});res.end('Error de Cam Room')}
});
const camGatewayWss=new WebSocketServer({server:camGatewayServer,maxPayload:64*1024});
camGatewayWss.on('connection',(ws,req)=>{
 ws.on('message',data=>camWsMessage(ws,req,data));
 ws.on('close',()=>camDropSocket(ws));ws.on('error',()=>camDropSocket(ws));
});
camGatewayServer.on('error',e=>{camGatewayReady=false;camGatewayLastError=`Gateway Cam Room ${CAM_GATEWAY_PORT}: ${e?.message||e}`;console.error(camGatewayLastError)});
camGatewayServer.on('close',()=>{camGatewayReady=false});
camGatewayServer.listen(CAM_GATEWAY_PORT,CAM_GATEWAY_HOST,()=>{camGatewayReady=true;camGatewayLastError='';console.log(`GREÑA Cam Gateway listo: http://${CAM_GATEWAY_HOST}:${CAM_GATEWAY_PORT}`)});

const wss=new WebSocketServer({noServer:true,maxPayload:256*1024});wss.on('connection',(ws,req)=>{
 clients.add(ws);{const v=currentViewers();camSend(ws,{type:'hello',app:'GREÑA LIVE PRO',overlayVersion:OVERLAY_BUILD_ID,status:publicStatus(),viewers:v,total:Object.values(v).reduce((a,n)=>a+(Number(n)||0),0),testMode:viewerTest.enabled,bridgeRuntime,eventHealth:eventHealthSnapshot(),loyalty:publicLoyaltyState(10),taptap:publicTapTapState(),counterSettings:publicCounterSettings(),socialSettings})}
 ws.on('message',data=>camWsMessage(ws,req,data));
 ws.on('close',()=>{camDropSocket(ws);clients.delete(ws)});ws.on('error',()=>{camDropSocket(ws);clients.delete(ws)});
});

const chatProxyWss=new WebSocketServer({noServer:true,maxPayload:256*1024});
chatProxyWss.on('connection',(client)=>{
   chatProxyClients.add(client);
  const upstream=new WebSocket('ws://127.0.0.1:8788/ws',{headers:{Origin:`http://127.0.0.1:${PORT}`,Host:'127.0.0.1:8788','x-grena-internal':BRIDGE_TOKEN}});
  const pending=[];
  client.on('message',(data,isBinary)=>{if(upstream.readyState===WebSocket.OPEN)upstream.send(data,{binary:isBinary});else if(upstream.readyState===WebSocket.CONNECTING&&pending.length<100)pending.push([data,isBinary])});
  upstream.on('open',()=>{for(const [data,isBinary] of pending.splice(0))if(upstream.readyState===WebSocket.OPEN)upstream.send(data,{binary:isBinary})});
  upstream.on('message',(data,isBinary)=>{if(client.readyState===WebSocket.OPEN)client.send(data,{binary:isBinary})});
  const closeBoth=()=>{try{if(client.readyState===WebSocket.OPEN||client.readyState===WebSocket.CONNECTING)client.close()}catch{};try{if(upstream.readyState===WebSocket.OPEN||upstream.readyState===WebSocket.CONNECTING)upstream.close()}catch{}};
  client.on('close',()=>{chatProxyClients.delete(client);closeBoth()});client.on('error',()=>{chatProxyClients.delete(client);closeBoth()});upstream.on('close',closeBoth);upstream.on('error',closeBoth);
});
server.on('upgrade',async(req,socket,head)=>{
  let pathname='/';try{pathname=new URL(req.url||'/','http://127.0.0.1').pathname}catch{return socket.destroy()}
  if(!panelHostOk(req)||!localOriginOk(req.headers.origin,req))return socket.destroy();
  if(mobileLanActive&&MOBILE_HOSTS.has(String(req.headers.host||'').toLowerCase())&&!sessionUser(req)&&!obsAuthorized(req))return socket.destroy();
  if(!CLOUD_MODE&&process.env.GRENA_LICENSE_REQUIRE==='1'&&activeUserId){
    try{if(!await licensing.canUse(activeUserId))return socket.destroy()}catch{return socket.destroy()}
  }
   if(CLOUD_MODE&&!sessionUser(req)&&!obsAuthorized(req))return socket.destroy();
  if(pathname==='/chat-ws')return chatProxyWss.handleUpgrade(req,socket,head,ws=>chatProxyWss.emit('connection',ws,req));
  if(pathname!=='/')return socket.destroy();
  wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
});
// Close already-open sockets once a paid/trial license expires; do not wait for reconnect.
const liveLicenseTimer=setInterval(async()=>{
 if(CLOUD_MODE||process.env.GRENA_LICENSE_REQUIRE!=='1'||!activeUserId)return;
 try{
   if(await licensing.canUse(activeUserId))return;
   for(const peer of [...clients,...chatProxyClients]){
     try{if(peer.readyState===WebSocket.OPEN)peer.close(4003,'GREÑA license expired')}catch{}
   }
 }catch{}
},15000);
liveLicenseTimer.unref?.();
let autoTikTokBusy=false;
let nextTikTokBridgeEnsureAt=0;
async function ensureTikTokLiveAuto(){
 // Chat-server controla las reconexiones; aquí evitamos reenviar preferencias
 // y solicitudes de activación cada 30 segundos cuando la emisión no está activa.
 if(!autoPrefs.enabled||bridgeRuntime.tiktok||autoTikTokBusy||Date.now()<nextTikTokBridgeEnsureAt)return;
 const value=String(autoPrefs.counterTikTok||'').trim()||(savedAuth.tiktok?.username?`https://www.tiktok.com/@${String(savedAuth.tiktok.username).replace(/^@/,'')}/live`:'');
 if(!value)return;
 nextTikTokBridgeEnsureAt=Date.now()+120000;
 autoTikTokBusy=true;
 try{await connectCounterTikTok(value)}catch(e){console.warn('[TikTok shared bridge]',e?.message||e)}
 finally{autoTikTokBusy=false}
}
async function ensureCountersAuto(){if(!autoPrefs.enabled)return;try{if(autoPrefs.counterTwitchEnabled&&autoPrefs.counterTwitch&&!counterTwitchLogin)await connectCounterTwitch(autoPrefs.counterTwitch)}catch{}try{if(autoPrefs.counterKickEnabled&&autoPrefs.counterKick&&!kickViewerTimer)startKickPolling()}catch{}}
server.listen(PORT,HOST,async()=>{
 console.log(`GREÑA LIVE PRO WEB FIX14 completo listo: ${BASE}`);
 purgeSessionsAndPersist();setInterval(purgeSessionsAndPersist,6*60*60*1000).unref();
 refreshTikTokGiftCatalog(false).catch(e=>console.warn('Catálogo TikTok:',e?.message||e));
 await loadAuthServiceConfig();
 console.log('GREÑA Auth:',AUTH_SERVICE_URL?(authService.reachable?'conectado':'no disponible'):'sin configurar');
 console.log('Login OAuth:',Object.fromEntries(['tiktok','twitch','kick'].map(p=>[p,configured(p)?'configurado':'pendiente'])));
 await syncAllCreatorAccounts();
 try{await restoreTwitchSession()}catch(e){console.warn('Twitch auto-login:',e?.message||e)}
 try{if(currentKickSlug()&&(savedAuth.kick?.access_token||isBrokerProvider('kick')||oauthConfig.kick?.clientId&&oauthConfig.kick?.clientSecret))startKickPolling();if(savedAuth.kick?.access_token)startKickEventRetryLoop()}catch(e){console.warn('Kick auto-login:',e?.message||e)}
 await ensureTikTokLiveAuto();
 await ensureCountersAuto();
 pushEventHealth();
 setInterval(()=>{ensureTikTokLiveAuto();ensureCountersAuto()},30000);
});
