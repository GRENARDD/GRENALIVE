import http from 'node:http';
import { readFile, writeFile, mkdir, copyFile, unlink, appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { URL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

import {
  TikTokLiveConnection,
  WebcastEvent,
  ControlEvent,
  RoomIdRouteConfig,
  IsLiveRouteConfig
} from 'tiktok-live-connector';

import tmi from 'tmi.js';
import {YouTubeLiveReader,youtubeVideoId} from './youtube-live.mjs';
import { chromium } from 'playwright-core';
import {kickRealtimeFrames as decodeKickRealtimeFrames,kickRealtimeSubscriptionRequest} from './kick-realtime.mjs';
import {createRealtimeTikTokChatRouter,createRealtimeSocketWatchdog} from './chat-realtime-guard.mjs';

import fishNaturalVoice from './fish-natural-voice.cjs';
const {prepareFishNaturalRequest} = fishNaturalVoice;

// GREÑA 3.1.7: no usar los fallbacks premium de EulerStream para Room ID / estado LIVE.
RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
IsLiveRouteConfig.skipFetchRoomIdFromEulerRoute = true;

const HOST = '127.0.0.1';
const PORT = 8788;
const MAIN_PORT = Number(process.env.PORT||8787);
const MAIN_ORIGIN = `http://127.0.0.1:${MAIN_PORT}`;
const CLOUD_MODE = process.env.GRENA_CLOUD === '1';
const EULERSTREAM_API_KEY = String(process.env.EULERSTREAM_API_KEY || process.env.EULER_API_KEY || '').trim();
let tiktokRateLimitUntil = 0;

async function safeWriteJson(file,data){
  const text=JSON.stringify(data,null,2);
  JSON.parse(text);
  const tmp=file instanceof URL ? new URL(`${file.href}.${process.pid}.${Date.now()}.tmp`) : `${file}.${process.pid}.${Date.now()}.tmp`;
  const bak=file instanceof URL ? new URL(`${file.href}.bak`) : `${file}.bak`;
  await writeFile(tmp,text,'utf8');
  try{await copyFile(file,bak)}catch{}
  try{await copyFile(tmp,file)}finally{await unlink(tmp).catch(()=>{})}
}

const clients = new Set();
// GREÑA LIVE 3.0: el motor de chat usa los archivos del perfil activo para evitar
// que dos creadores compartan URLs, filtros o widgets al iniciar sesión en el mismo equipo.
const DATA_DIR = process.env.GRENA_DATA_DIR || join(process.env.APPDATA || join(homedir(),'AppData','Roaming'),'GREÑA LIVE PRO');
await mkdir(DATA_DIR,{recursive:true}).catch(()=>{});
const CHAT_LOG_DIR=join(DATA_DIR,'logs');await mkdir(CHAT_LOG_DIR,{recursive:true}).catch(()=>{});const CHAT_ERROR_LOG=join(CHAT_LOG_DIR,'chat-errors.log');
const PROFILES_DIR=join(DATA_DIR,'profiles');
const ACTIVE_PROFILE_FILE=join(DATA_DIR,'active-profile.json');
const LEGACY_CONNECTIONS_FILE=join(DATA_DIR,'grena-chat-connections.json');
const LEGACY_MUTED_USERS_FILE=join(DATA_DIR,'grena-chat-muted-users.json');
const LEGACY_MULTICHAT_SETTINGS_FILE=new URL('./multichat-settings.json', import.meta.url);
await mkdir(PROFILES_DIR,{recursive:true}).catch(()=>{});
async function readJson(file,fallback={}){try{return JSON.parse(await readFile(file,'utf8'))}catch{return fallback}}
let activeProfileId=String((await readJson(ACTIVE_PROFILE_FILE,{})).userId||'');
let CONNECTIONS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-connections.json'):LEGACY_CONNECTIONS_FILE;
let MULTICHAT_SETTINGS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-settings.json'):LEGACY_MULTICHAT_SETTINGS_FILE;
let MUTED_USERS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-muted-users.json'):LEGACY_MUTED_USERS_FILE;
const connectionDefaults={autoConnect:true,tiktokUrl:'',twitchUrl:'',kickUrl:'',youtubeUrl:'',tiktokEnabled:false,twitchEnabled:false,kickEnabled:false,youtubeEnabled:false};
let connectionPrefs={...connectionDefaults,...await readJson(CONNECTIONS_FILE,{})};
async function saveConnectionPrefs(){await safeWriteJson(CONNECTIONS_FILE,connectionPrefs).catch(()=>{})}

// ===== GREÑA FIX3: robustez y endurecimiento =====
function logChatFault(kind,e){const line=`[${new Date().toISOString()}] ${kind}: ${e?.stack||e?.message||String(e)}\n`;console.error(line.trim());appendFile(CHAT_ERROR_LOG,line,'utf8').catch(()=>{})}
process.on('unhandledRejection',e=>logChatFault('unhandledRejection',e));
process.on('uncaughtException',e=>logChatFault('uncaughtException',e));
const BRIDGE_TOKEN=process.env.GRENA_BRIDGE_TOKEN||randomBytes(24).toString('hex');
if(!process.env.GRENA_BRIDGE_TOKEN)console.warn('[GREÑA] GRENA_BRIDGE_TOKEN no definido: arranca con INICIAR_GRENA.vbs (launcher) o con server.mjs para que el puente con el servidor principal funcione.');
// No API Fish Audio se distribuye en el código o el instalador.
// Solo el backend principal, tras validar GREÑA ID, entrega la API al motor local.

// Model is chosen per request using a server-side allowlist. Free remains the default.

// GREÑA Dual Fish Pool:
// - cada credencial tiene su propio carril de hasta 5 generaciones simultáneas;
// - las solicitudes se reparten round-robin entre las cuentas disponibles;
// - ante 429/5xx/autenticación de una cuenta, se prueba la otra sin romper la cola;
// - si solo existe la cuenta 1, el comportamiento sigue siendo compatible con la versión anterior.
const FISH_PER_ACCOUNT_MAX_CONCURRENT = 5;
const FISH_WAIT_MAX_MS = 9000;
// Live speech may skip a saturated generation instead of waiting nine seconds.
const FISH_LIVE_ACQUIRE_WAIT_MS = 1500;
const FISH_FAILOVER_WAIT_MS = 3500;
const fishAccounts = []; // Owner keys are supplied only from the authenticated local backend.
function reconcileOwnerFishAccounts(keys){
 const next=[];
 for(let i=0;i<Math.min(2,keys?.length||0);i++){
   const key=keys[i];
   if(typeof key!=='string'||key.length<20)continue;
   const id='fish-'+(i+1);
   next.push(fishAccounts.find(x=>x.id===id&&x.key===key)||{id,key,active:0,cooldownUntil:0});
 }
 fishAccounts.splice(0,fishAccounts.length,...next);
 return fishAccounts;
}

let fishProfileAccount=null;
// Cache only successful credential resolutions in the same GREÑA ID for 15 s.
// Keep API keys in RAM; avoid per-comment Cloudflare D1 network latency.
// Short-lived, memory-only Fish audio cache. Bounded to 24 MB and 48 entries.
// Keys include the GREÑA ID and a hash of that profile's API credentials,
// so neither a profile switch nor key rotation can reuse another account's audio.
const FISH_AUDIO_CACHE_TTL_MS=90000;
const FISH_AUDIO_CACHE_MAX_BYTES=24*1024*1024;
const FISH_AUDIO_CACHE_MAX_ENTRIES=48;
const fishAudioCache=new Map();
let fishAudioCacheBytes=0;
function fishAudioCacheGet(key){
 const entry=fishAudioCache.get(key);
 if(!entry)return null;
 if(entry.expiresAt<=Date.now()){
  fishAudioCache.delete(key);fishAudioCacheBytes-=entry.audio.length;return null;
 }
 fishAudioCache.delete(key);fishAudioCache.set(key,entry);
 return entry.audio;
}
function fishAudioCachePut(key,audio){
 if(!Buffer.isBuffer(audio)||!audio.length||audio.length>FISH_AUDIO_CACHE_MAX_BYTES)return;
 const prior=fishAudioCache.get(key);
 if(prior){fishAudioCacheBytes-=prior.audio.length;fishAudioCache.delete(key);}
 fishAudioCache.set(key,{audio,expiresAt:Date.now()+FISH_AUDIO_CACHE_TTL_MS});
 fishAudioCacheBytes+=audio.length;
 for(const [oldKey,entry] of fishAudioCache){
  if(fishAudioCacheBytes<=FISH_AUDIO_CACHE_MAX_BYTES&&fishAudioCache.size<=FISH_AUDIO_CACHE_MAX_ENTRIES)break;
  fishAudioCache.delete(oldKey);fishAudioCacheBytes-=entry.audio.length;
 }
}
const FISH_CREDENTIAL_CACHE_MS=15000;
let fishCredentialCache={profileId:'',result:null,expiresAt:0,pending:null};
function clearFishCredentialCache(){
  fishCredentialCache={profileId:'',result:null,expiresAt:0,pending:null};
}
async function fetchFishPoolForProfile(profileId){
 const requested=String(profileId||'');
 if(!requested||requested!==activeProfileId)return {accounts:[],error:'Inicia sesión en tu GREÑA ID para usar Fish Audio.'};
 try{
   const url=MAIN_ORIGIN+'/api/internal/fish-credential?profileId='+encodeURIComponent(requested);
   const r=await fetch(url,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:AbortSignal.timeout(4500),cache:'no-store'});
   const result=await r.json().catch(()=>({}));
   if(!r.ok||!result.ok)return {accounts:[],error:'No se pudo verificar la API de tu GREÑA ID.'};
   if(requested!==activeProfileId)return {accounts:[],error:'El perfil cambió. Inténtalo otra vez.'};
   if(typeof result.apiKey==='string'&&result.apiKey.length>=20){
     if(!fishProfileAccount||fishProfileAccount.id!=='account:'+requested||fishProfileAccount.key!==result.apiKey)
       fishProfileAccount={id:'account:'+requested,key:result.apiKey,active:0,cooldownUntil:0};
     return {accounts:[fishProfileAccount]};
   }
   // The owner's legacy Fish pool is preserved in full; no other GREÑA ID shares it.
   if(result.permanentAccess===true)return {accounts:reconcileOwnerFishAccounts(result.ownerKeys)};
   return {accounts:[],error:result.unavailable?'No se pudo consultar la API de Fish Audio. Revisa Cloudflare.':'Configura tu propia API Fish Audio en Configuración para activar el chat de voz.'};
 }catch{return {accounts:[],error:'No se pudo verificar la API Fish Audio de esta cuenta.'}}
}
async function fishPoolForProfile(profileId){
 const profileIdString=String(profileId||'');
 if(!profileIdString||profileIdString!==activeProfileId)return {accounts:[],error:'Perfil de GREÑA ID no activo.'};
 if(fishCredentialCache.profileId!==profileIdString){
   clearFishCredentialCache();
   fishCredentialCache.profileId=profileIdString;
 }
 // Start refreshing a still-valid credential before it expires, off the
 // critical audio path. Cached credentials never leave RAM or cross GREÑA IDs.
 const beginRefresh=()=>{
   if(fishCredentialCache.pending)return fishCredentialCache.pending;
   const pending=fetchFishPoolForProfile(profileIdString);
   fishCredentialCache.pending=pending;
   void pending.then(result=>{
     if(profileIdString!==activeProfileId||fishCredentialCache.profileId!==profileIdString||fishCredentialCache.pending!==pending)return;
     // A revoked key or a missing license must not remain in a cached pool.
     if(result.accounts?.length){
       fishCredentialCache.result=result;
       fishCredentialCache.expiresAt=Date.now()+FISH_CREDENTIAL_CACHE_MS;
     }else{
       fishCredentialCache.result=null;
       fishCredentialCache.expiresAt=0;
     }
   }).catch(()=>{}).finally(()=>{
     if(fishCredentialCache.pending===pending)fishCredentialCache.pending=null;
   });
   return pending;
 };
 const now=Date.now();
 if(fishCredentialCache.result&&fishCredentialCache.expiresAt>now){
   if(fishCredentialCache.expiresAt-now<=6000 && !fishCredentialCache.pending)beginRefresh();
   return fishCredentialCache.result;
 }
 const result=await beginRefresh();
 return profileIdString===activeProfileId?result:{accounts:[],error:'El perfil cambió durante la solicitud de voz.'};
}

let fishRoundRobin = 0;
const fishWaiters = [];

function takeFishAccount(excludedIds=new Set(),pool=fishAccounts){
  const total=pool.length;
  if(!total)return null;
  const now=Date.now();
  for(let step=0;step<total;step++){
    const index=(fishRoundRobin+step)%total;
    const account=pool[index];
    if(excludedIds.has(account.id))continue;
    if(account.cooldownUntil>now)continue;
    if(account.active>=FISH_PER_ACCOUNT_MAX_CONCURRENT)continue;
    account.active++;
    fishRoundRobin=(index+1)%total;
    return account;
  }
  return null;
}
function pumpFishWaiters(){
  for(let i=0;i<fishWaiters.length;){
    const waiter=fishWaiters[i];
    const account=takeFishAccount(waiter.excludedIds,waiter.pool);
    if(!account){i++;continue;}
    fishWaiters.splice(i,1);
    clearTimeout(waiter.timer);
    waiter.resolve(account);
  }
}
function acquireFishAccount(excludedIds=new Set(),waitMs=FISH_WAIT_MAX_MS,pool=fishAccounts){
  const account=takeFishAccount(excludedIds,pool);
  if(account)return Promise.resolve(account);
  return new Promise(resolve=>{
    const waiter={resolve,excludedIds:new Set(excludedIds),pool,timer:null};
    waiter.timer=setTimeout(()=>{
      const i=fishWaiters.indexOf(waiter);
      if(i>=0)fishWaiters.splice(i,1);
      resolve(null);
    },waitMs);
    fishWaiters.push(waiter);
  });
}
function releaseFishAccount(account){
  if(!account)return;
  account.active=Math.max(0,account.active-1);
  pumpFishWaiters();
}
function coolDownFishAccount(account,ms){
  if(!account)return;
  const until=Date.now()+Math.max(250,Number(ms)||0);
  account.cooldownUntil=Math.max(account.cooldownUntil,until);
  const timer=setTimeout(()=>pumpFishWaiters(),Math.max(300,until-Date.now()+25));
  timer.unref?.();
}
function fishRetryDelayMs(response){
  const raw=String(response?.headers?.get?.('retry-after')||'').trim();
  if(/^\d+(?:\.\d+)?$/.test(raw))return Math.min(60000,Math.max(1000,Number(raw)*1000));
  return 8000;
}
// A provider rejection must never turn into a misleading "capacity busy" error.
// Once every key is cooling down, preserve the original Fish Audio failure.
// Scope this to the already authenticated GREÑA ID's in-memory key pool.
function fishCooldownFailure(pool,now=Date.now()){
  if(!pool?.length||!pool.every(account=>account.cooldownUntil>now))return null;
  const account=pool.find(item=>item.lastFailure&&item.cooldownUntil>now);
  if(account)return {status:account.lastFailure.status,error:account.lastFailure.error};
  const seconds=Math.max(1,Math.ceil(Math.min(...pool.map(item=>item.cooldownUntil-now))/1000));
  return {status:429,error:`Fish Audio está limitando temporalmente las solicitudes. Reintenta en ${seconds} segundos.`};
}
const ALLOWED_ORIGINS=new Set([MAIN_ORIGIN,`http://localhost:${MAIN_PORT}`,'http://127.0.0.1:8788','http://localhost:8788']);
const ALLOWED_HOSTS=new Set(['127.0.0.1:8788','localhost:8788']);
function hostAllowed(h){return ALLOWED_HOSTS.has(String(h||'').toLowerCase())}
function originAllowed(o){return !o||ALLOWED_ORIGINS.has(o)}
function applyCors(request,response){const o=request.headers.origin;if(o&&ALLOWED_ORIGINS.has(o)){response.setHeader('Access-Control-Allow-Origin',o);response.setHeader('Vary','Origin')}}
const MAX_BODY_BYTES=1024*1024;
function readBody(req,limit=MAX_BODY_BYTES){
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0,over=false;
    req.on('data',c=>{if(over)return;size+=c.length;if(size>limit){over=true;chunks.length=0;return}chunks.push(c)});
    req.on('end',()=>{if(over){const e=new Error('El cuerpo de la petición es demasiado grande.');e.statusCode=413;reject(e)}else resolve(Buffer.concat(chunks).toString('utf8'))});
    req.on('error',reject);
    req.on('close',()=>{if(!req.complete)reject(new Error('Petición cancelada'))});
  });
}
// Ajustes de multichat: solo claves conocidas, tipos y rangos válidos (se escriben en disco y se difunden a OBS).
const MC_RANGES={iconSize:[16,40],shadowStrength:[0,100],edgeOffset:[0,80],fontSize:[8,96],nameSize:[8,64],bubbleWidth:[10,100],bubbleScale:[30,200],padY:[0,60],padX:[0,80],avatarSize:[12,120],gap:[0,80],radius:[0,80],opacity:[0,100],maxMessages:[1,30],duration:[1,120],fadeAfter:[0,120],signalFontSize:[18,120]};
function sanitizeMultichatSettings(input,defaults){
  const src=(input&&typeof input==='object'&&!Array.isArray(input))?input:{};
  const out={};
  for(const [k,def] of Object.entries(defaults)){
    const v=src[k];
    if(typeof def==='number'){const n=Number(v);const [lo,hi]=MC_RANGES[k]||[0,1000];out[k]=Number.isFinite(n)?Math.min(hi,Math.max(lo,n)):def}
    else if(typeof def==='boolean'){out[k]=typeof v==='boolean'?v:def}
    else if(k==='readability'){out[k]=['none','shadow','outline','both'].includes(v)?v:def}
    else if(k==='direction'){out[k]=v==='right'?'right':'left'}
    else if(k==='theme'){out[k]=['clean','blossom','comicpop','timeline','signal','superchat','alertas-horizontal'].includes(v)?v:'clean'}
    else if(k==='enabledPlatforms'){out[k]=Array.isArray(v)?[...new Set(v.map(x=>String(x).toLowerCase()).filter(x=>['tiktok','twitch','kick','youtube'].includes(x)))]:['tiktok','twitch','kick','youtube']}
    else{out[k]=typeof v==='string'?v.slice(0,64):def}
  }
  return out;
}
// Proxy de avatar: solo http(s) público, sin redes privadas/loopback, solo imágenes y con tope de tamaño.
function isPrivateIp(ip){
  if(net.isIPv4(ip)){const [a,b]=ip.split('.').map(Number);return a===0||a===10||a===127||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127)||a>=224}
  if(net.isIPv6(ip)){const x=ip.toLowerCase();if(x==='::'||x==='::1')return true;if(x.startsWith('::ffff:'))return isPrivateIp(x.slice(7));return /^f[cd]/.test(x)||/^fe[89ab]/.test(x)}
  return true;
}
async function hostIsPublic(hostname){
  const h=String(hostname||'').replace(/^\[|\]$/g,'').toLowerCase();
  if(!h||h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h.endsWith('.internal'))return false;
  if(net.isIP(h))return !isPrivateIp(h);
  try{const list=await dns.lookup(h,{all:true});return list.length>0&&list.every(a=>!isPrivateIp(a.address))}catch{return false}
}

const multichatDefaults = {iconSize:24,readability:'both',shadowStrength:70,direction:'left',edgeOffset:0,fontSize:16,nameSize:14,bubbleWidth:94,bubbleScale:100,padY:8,padX:13,avatarSize:36,gap:8,radius:17,opacity:78,maxMessages:6,duration:14,showAvatar:true,showPlatform:true,theme:'clean',showHandle:false,fadeAfter:5,signalFontSize:42,enabledPlatforms:['tiktok','twitch','kick','youtube']};
let multichatSettings = sanitizeMultichatSettings(await readJson(MULTICHAT_SETTINGS_FILE,{}),multichatDefaults);
async function loadChatProfile(userId=''){
  activeProfileId=String(userId||'');
  fishProfileAccount=null; // Never carry API key material across GREÑA ID switches.
  clearFishCredentialCache(); // No credential cache survives an account change.
  if(activeProfileId)await mkdir(join(PROFILES_DIR,activeProfileId),{recursive:true}).catch(()=>{});
  CONNECTIONS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-connections.json'):LEGACY_CONNECTIONS_FILE;
  MULTICHAT_SETTINGS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-settings.json'):LEGACY_MULTICHAT_SETTINGS_FILE;
  MUTED_USERS_FILE=activeProfileId?join(PROFILES_DIR,activeProfileId,'chat-muted-users.json'):LEGACY_MUTED_USERS_FILE;
  connectionPrefs={...connectionDefaults,...await readJson(CONNECTIONS_FILE,{})};
  multichatSettings=sanitizeMultichatSettings(await readJson(MULTICHAT_SETTINGS_FILE,{}),multichatDefaults);
  await loadLocalMutedUsers();
}


// =====================================
// CONEXIONES INDEPENDIENTES
// =====================================

let tiktokConn = null;
let tiktokViewerPollTimer = null;
let tiktokViewerLastSignalAt = 0;
let tiktokViewerLastPositiveAt = 0;
let tiktokViewerPollBusy=false,tiktokViewerPollFailures=0,tiktokViewerNextPollAt=0;
let tiktokConnectionReady=false;
let tiktokRealtimeTimer=null,tiktokRealtimeWatchdog=null,tiktokLastFrameAt=0,tiktokTransportRestarts=0;
function stopTikTokRealtimeMonitor(){
  if(tiktokRealtimeTimer){clearInterval(tiktokRealtimeTimer);tiktokRealtimeTimer=null;}
  tiktokRealtimeWatchdog=null;
}
const TIKTOK_CONNECTION_LOG=join(CHAT_LOG_DIR,'tiktok-connection.log');
const tiktokRetry={failures:0,nextAt:0,kind:'',lastOutcome:'',lastAt:0,connectedAt:0};
// Diagnóstico sin nombres, comentarios ni datos privados. Cuenta mensajes que el
// conector realmente emitió, versus omitidos localmente por bloqueo o texto vacío.
const tiktokChatStats={received:0,forwarded:0,empty:0,muted:0,unidentified:0,errors:0,socketFailures:0,decodedRecovered:0,lastReceivedAt:0,lastForwardedAt:0,sessionReceived:0,sessionForwarded:0,sessionEmpty:0,sessionMuted:0};
const TIKTOK_BACKOFF_MS=[15000,30000,60000,120000,240000,480000,600000];
function tiktokConnectionLog(event,details={}){
 const line=JSON.stringify({at:new Date().toISOString(),event,...details});
 console.info('[GREÑA TikTok]',line);
 // Registrar solamente categorías y estados: nunca cookies, tokens o mensajes de espectadores.
 appendFile(TIKTOK_CONNECTION_LOG,line+'\n','utf8').catch(()=>{});
}
function tiktokFailureKind(error){
 const m=String(error?.message||error||'');
 if(/rate_limit_account_day|too many connections started|\[rate limited\]|rate.limited|rate.limit|too many requests|\b429\b/i.test(m))return 'rate-limit';
 if(/not (?:currently )?(?:in a )?live|not live|isn.t live|offline|live.*(?:ended|not found)|stream.*(?:ended|not found)|room.*(?:not found|offline)|no live|livestream.*not/i.test(m))return 'offline';
 if(/\b401\b|\b403\b|unauthori[sz]ed|invalid.*(?:key|token)|access denied|forbidden/i.test(m))return 'authorization';
 return 'connection';
}
function tiktokRetryLabel(){
 if(tiktokRetry.nextAt<=Date.now())return '';
 const seconds=Math.max(1,Math.ceil((tiktokRetry.nextAt-Date.now())/1000));
 return seconds>=60?Math.ceil(seconds/60)+' min':seconds+' s';
}
function tiktokScheduleRetry(kind='connection'){
 if(!connectionPrefs.autoConnect||!connectionPrefs.tiktokEnabled||!connectionPrefs.tiktokUrl)return;
 const now=Date.now();tiktokRetry.failures+=1;
 const base=kind==='offline'||kind==='ended'?120000:
   kind==='authorization'?900000:TIKTOK_BACKOFF_MS[Math.min(TIKTOK_BACKOFF_MS.length-1,tiktokRetry.failures-1)];
 const delay=kind==='rate-limit'?Math.max(3600000,tiktokRateLimitUntil-now):base;
 tiktokRetry.nextAt=Math.max(tiktokRetry.nextAt,now+delay,tiktokRateLimitUntil);
 tiktokRetry.kind=kind;tiktokRetry.lastAt=now;tiktokRetry.lastOutcome=kind;
 tiktokConnectionLog('retry-scheduled',{kind,attempt:tiktokRetry.failures,waitSeconds:Math.ceil((tiktokRetry.nextAt-now)/1000)});
 const user=usernameFromTikTokUrl(connectionPrefs.tiktokUrl);
 const msg=kind==='rate-limit'?'límite temporal':kind==='offline'||kind==='ended'?'LIVE no disponible':kind==='authorization'?'autorización pendiente':'reconexión pendiente';
 bridgeStatus('tiktok',false,`@${user} · ${msg} · siguiente intento en ${tiktokRetryLabel()}`,user,{source:'tiktok-backoff',retryAt:tiktokRetry.nextAt});
}
function tiktokResetRetry(){
 tiktokRetry.failures=0;tiktokRetry.nextAt=0;tiktokRetry.kind='';tiktokRetry.lastAt=Date.now();tiktokRetry.lastOutcome='connected';tiktokRetry.connectedAt=Date.now();
}
function tiktokConnectionDiagnostics(){
 return {connected:tiktokConnectionReady&&!!tiktokConn,connecting:!!tiktokConn&&!tiktokConnectionReady,
  retryAt:tiktokRetry.nextAt,retryReason:tiktokRetry.kind,retryCount:tiktokRetry.failures,
  lastOutcome:tiktokRetry.lastOutcome,lastAttemptAt:tiktokRetry.lastAt,lastConnectedAt:tiktokRetry.connectedAt,
  lastViewerSignalAt:tiktokViewerLastSignalAt,viewerFallbackFailures:tiktokViewerPollFailures,
  transport:{socketOpen:!!tiktokConn?.wsClient?.open,lastFrameAt:tiktokLastFrameAt,watchdogRestarts:tiktokTransportRestarts,lastHealthyAt:tiktokRealtimeWatchdog?.getState().lastHealthyAt||0},
  comments:{...tiktokChatStats,websocketClients:[...clients].filter(ws=>ws.readyState===1).length}};
}
let twitchClient = null;
let kickConnected = false;
let kickBrowser = null;
let kickPage = null;
let kickSocket = null;
let kickReconnectTimer = null;
let kickChatroomId = 0;
let kickSeenMessages = new Map();
let kickPagePollTimer = null;
let kickPagePollBusy = false;
let kickViewerDiagnosticAt = 0;
let kickViewerDiagnosticSource = '';
let kickRealtimeFrames = 0;
let kickPusherReady = false;
let kickBrowserChatReady = false;
let kickRealtimeLastError = '';
let kickRealtimeProvider = '';
let kickBrowserPusherUrl = '';
let kickLastChatAt = 0;
let kickFollowerSeeded = false;
let kickFollowerProbeLogged = false;
let kickFollowerListDisabled = false;
let kickFollowerCountBaseline = null;
const kickSeenFollowers = new Set();
const kickRealtimeEventNames = new Set();

let currentTikTokUser = '';
let currentTwitchChannel = '';
let currentKickChannel = '';

// =====================================
// INFORMACIÓN DE USUARIOS
// =====================================

const tiktokUsers = new Map();
const twitchUsers = new Map();
const kickUsers = new Map();
const localMutedUsers={tiktok:new Set(),twitch:new Set(),kick:new Set(),starvios:new Set()};
function moderationKey(v=''){return String(v||'').trim().replace(/^@/,'').toLowerCase()}
function isLocallyMuted(platform,user){return !!localMutedUsers[String(platform||'').toLowerCase()]?.has(moderationKey(user))}
function publicLocalMutedUsers(){
  return {
    tiktok:[...localMutedUsers.tiktok].sort(),
    twitch:[...localMutedUsers.twitch].sort(),
    kick:[...localMutedUsers.kick].sort(),
    starvios:[...localMutedUsers.starvios].sort()
  };
}
async function loadLocalMutedUsers(){
  const raw=await readJson(MUTED_USERS_FILE,{});
  const source=raw&&typeof raw==='object'&&raw.users&&typeof raw.users==='object'?raw.users:raw;
  for(const platform of ['tiktok','twitch','kick','starvios']){
    localMutedUsers[platform].clear();
    const values=Array.isArray(source?.[platform])?source[platform]:[];
    for(const value of values){
      const key=moderationKey(value);
      if(key)localMutedUsers[platform].add(key);
    }
  }
}
async function saveLocalMutedUsers(){
  if(activeProfileId)await mkdir(join(PROFILES_DIR,activeProfileId),{recursive:true}).catch(()=>{});
  await safeWriteJson(MUTED_USERS_FILE,{version:1,updatedAt:Date.now(),users:publicLocalMutedUsers()}).catch(e=>logChatFault('saveMutedUsers',e));
}
function removeMutedUserFromHistory(platform,user){
  const p=String(platform||'').toLowerCase(),key=moderationKey(user);
  for(let i=recentChatHistory.length-1;i>=0;i--){
    const item=recentChatHistory[i];
    if(String(item?.platform||'').toLowerCase()===p&&moderationKey(item?.user||item?.nickname)===key)recentChatHistory.splice(i,1);
  }
}
await loadLocalMutedUsers();

// =====================================
// ENVÍO DE DATOS AL NAVEGADOR
// =====================================

const send = (ws, data) => {
  try {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(data),error=>{
        if(error&&data?.platform==='tiktok'&&data?.type==='chat')tiktokChatStats.socketFailures++;
      });
    }
  } catch(error) {
    if(data?.platform==='tiktok'&&data?.type==='chat')tiktokChatStats.socketFailures++;
  }
};

const recentChatHistory = [];
// Retain enough events to replay a busy LIVE after temporary UI or proxy outages.
const CHAT_HISTORY_LIMIT = 3000;
const CHAT_HISTORY_EPOCH = randomBytes(8).toString('hex');
let chatHistorySequence = 0;
let voiceControlState = null; // null = usa la preferencia local del navegador; boolean = orden del Preview LIVE

const broadcast = data => {
  // Conservamos los mensajes recientes para que un overlay que se abra o recargue
  // no quede vacío hasta que llegue el siguiente mensaje. Esto es especialmente
  // útil para OBS, que puede recargar la Fuente de navegador en cualquier momento.
  if (data?.type === 'chat' && ['tiktok','twitch','kick','youtube'].includes(String(data?.platform||'').toLowerCase())) {
    const item = {...data, receivedAt: Number(data.receivedAt)||Date.now(), _historyId: data._historyId || `${Date.now()}-${Math.random().toString(36).slice(2,9)}`, _historyCursor: `${CHAT_HISTORY_EPOCH}.${++chatHistorySequence}`};
    recentChatHistory.push(item);
    if (recentChatHistory.length > CHAT_HISTORY_LIMIT) recentChatHistory.splice(0, recentChatHistory.length - CHAT_HISTORY_LIMIT);
    data = item;
  }
  clients.forEach(ws => send(ws, data));
};

const broadcastPlatform = (platform, data) => {
  if(data?.type==='chat'&&isLocallyMuted(platform,data?.user||data?.nickname))return;
  const payload={...data,platform};
  broadcast(payload);
  // Fidelidad y watch-time usan el mismo evento real, sin bloquear el chat.
  if(data?.type==='chat'){
    bridgeLoyalty(platform,'chat',data.user||data.nickname,{nickname:data.nickname||data.user,text:data.text||'',avatar:data.avatar||''});
    bridgeViewerPresence(platform,'activity',data);
  }else if(data?.type==='join')bridgeViewerPresence(platform,'join',data);
  else if(data?.type==='part'||data?.type==='leave')bridgeViewerPresence(platform,'leave',data);
};

// Puente interno: GREÑA Chat es la fuente de eventos LIVE de TikTok y de eventos IRC de Twitch.
// Así las alertas reales usan exactamente la misma conexión que ya funciona para el chat.
const bridgeQueue=[];let bridgeFlushing=false;const BRIDGE_QUEUE_MAX=200,BRIDGE_QUEUE_MAX_AGE=60*1000;
function bridgeMessageId(prefix='evt'){return `${prefix}-${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`}
function queueBridge(path,payload){const now=Date.now();while(bridgeQueue.length&&(now-bridgeQueue[0].createdAt>BRIDGE_QUEUE_MAX_AGE))bridgeQueue.shift();if(bridgeQueue.length>=BRIDGE_QUEUE_MAX)bridgeQueue.shift();bridgeQueue.push({path,payload,createdAt:now})}
async function sendToAlerts(path,payload,{reliable=false,fromQueue=false}={}) {
  // Conserva el dueño original incluso si la solicitud se reintenta después de otro login.
  if(path.startsWith('/api/internal/'))payload={...payload,profileId:payload.profileId??activeProfileId};
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),2500);
  try {
    const response=await fetch(`${MAIN_ORIGIN}${path}`, {method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify(payload),signal:controller.signal});
    const text=await response.text().catch(()=> '');
    if(!response.ok){console.warn(`[GREÑA BRIDGE] ${path} HTTP ${response.status}${text?` · ${text.slice(0,240)}`:''}`);if(reliable&&!fromQueue&&(response.status>=500||response.status===0))queueBridge(path,payload);return {ok:false,status:response.status,error:text}}
    let data={};try{data=text?JSON.parse(text):{}}catch{}
    return {ok:true,status:response.status,data};
  } catch (e) {
    console.warn(`[GREÑA BRIDGE] ${path}`, e?.name==='AbortError'?'timeout':(e?.message || e));
    if(reliable&&!fromQueue)queueBridge(path,payload);
    return {ok:false,status:0,error:e?.message||String(e)};
  } finally {clearTimeout(timer)}
}
async function flushBridgeQueue(){if(bridgeFlushing||!bridgeQueue.length)return;bridgeFlushing=true;try{while(bridgeQueue.length){const item=bridgeQueue[0];if(Date.now()-item.createdAt>BRIDGE_QUEUE_MAX_AGE){bridgeQueue.shift();continue}const r=await sendToAlerts(item.path,item.payload,{fromQueue:true});if(!r.ok)break;bridgeQueue.shift()}}finally{bridgeFlushing=false}}
setInterval(()=>flushBridgeQueue().catch(()=>{}),1000).unref?.();
const twitchMetaCache=new Map();
const kickMetaCache=new Map();
async function twitchChatUserMeta(userId){
  const id=String(userId||'').trim();if(!id)return {avatar:'',isFollower:null};
  const hit=twitchMetaCache.get(id);if(hit&&Date.now()-hit.at<(hit.value.isFollower===null?15000:5*60e3))return hit.value;
  try{
    const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),1800);
    const r=await fetch(`${MAIN_ORIGIN}/api/internal/twitch-user-meta?user_id=${encodeURIComponent(id)}`,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:ac.signal,cache:'no-store'}).finally(()=>clearTimeout(timer));
    const d=await r.json().catch(()=>({}));const value={avatar:String(d.avatar||''),isFollower:typeof d.isFollower==='boolean'?d.isFollower:null};
    twitchMetaCache.set(id,{at:Date.now(),value});return value;
  }catch{return hit?.value||{avatar:'',isFollower:null}}
}
async function kickChatUserMeta(userId){
  const id=String(userId||'').trim();if(!id)return {avatar:''};
  const hit=kickMetaCache.get(id);if(hit&&Date.now()-hit.at<30*60e3)return hit.value;
  try{
    const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),1800);
    const r=await fetch(`${MAIN_ORIGIN}/api/internal/kick-user-meta?user_id=${encodeURIComponent(id)}`,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:ac.signal,cache:'no-store'}).finally(()=>clearTimeout(timer));
    const d=await r.json().catch(()=>({}));
    const value={avatar:String(d.avatar||'')};
    kickMetaCache.set(id,{at:Date.now(),value});
    if(kickMetaCache.size>1000){const first=kickMetaCache.keys().next().value;kickMetaCache.delete(first)}
    return value;
  }catch{return hit?.value||{avatar:''}}
}

function ttUser(data={}) {
  return data.user||data.User||data.author||data.data?.user||data.data?.User||
    data.data?.author||data.data?.data?.user||data.data?.data?.author||{};
}
function ttWho(data={}) {
  const u=ttUser(data);
  return firstString(u.nickname,u.nickName,u.displayName,u.display_name,u.uniqueId,u.unique_id,
    data.nickname,data.nickName,data.displayName,data.uniqueId,data.unique_id,'Usuario');
}
function ttAvatar(data={}) {
  const u=ttUser(data);
  return findUrl(u.profilePictureUrl,u.avatarThumb,u.avatarMedium,u.avatarLarger,u.avatar,
    data.profilePictureUrl,data.avatar,data.data?.avatar,data.data?.profilePictureUrl);
}
function ttUserId(data={}){
  const u=ttUser(data);
  return firstString(u.uniqueId,u.unique_id,u.id,u.userId,u.user_id,
    data.uniqueId,data.unique_id,data.userId,data.user_id,ttWho(data));
}
function ttSocialLooksLikeFollow(data={}){
  const parts=[];
  const walk=(value,key='',depth=0)=>{
    if(depth>4||value==null)return;
    if(typeof value==='string'){if(/display|action|label|event|type|pattern|key|text|schema|describe/i.test(key))parts.push(value);return}
    if(Array.isArray(value)){for(const x of value.slice(0,20))walk(x,key,depth+1);return}
    if(typeof value==='object')for(const [k,v] of Object.entries(value))walk(v,k,depth+1);
  };
  walk(data);
  const text=parts.join(' ').toLowerCase();
  return /(^|[^a-z])(follow|followed|follows|following)([^a-z]|$)|ttlive[^ ]*follow|sigui[oó]|empez[oó] a seguir|nuevo seguidor/i.test(text);
}

function ttGiftImage(data={}, ext={}) {
  return firstString(
    findUrl(data?.giftPictureUrl),
    findUrl(data?.giftPicture),
    findUrl(data?.giftImage),
    findUrl(data?.giftIcon),
    findUrl(data?.giftDetails?.giftPictureUrl),
    findUrl(data?.giftDetails?.giftPicture),
    findUrl(data?.giftDetails?.giftImage),
    findUrl(data?.giftDetails?.image),
    findUrl(data?.giftDetails?.icon),
    findUrl(data?.gift?.image),
    findUrl(data?.gift?.icon),
    findUrl(data?.gift?.previewImage),
    findUrl(data?.gift?.giftLabelIcon),
    findUrl(ext?.image),
    findUrl(ext?.giftImage),
    findUrl(ext?.icon),
    findUrl(ext)
  );
}
function ttGiftData(data={}, connection=tiktokConn) {
  const giftId=String(data?.giftId||data?.giftDetails?.giftId||data?.gift?.id||data?.extendedGiftInfo?.id||'');
  const cached=Array.isArray(connection?.availableGifts)?connection.availableGifts.find(g=>String(g?.id??g?.giftId??'')===giftId):null;
  const ext=data?.extendedGiftInfo||cached||{};
  const giftName=firstString(data?.giftDetails?.giftName,data?.giftName,data?.gift?.name,data?.gift?.describe,ext?.giftName,ext?.name,ext?.displayName,'Regalo de TikTok');
  const count=Math.max(1,Number(data?.repeatCount||data?.repeat_count||1)||1);
  const unitDiamonds=Math.max(0,Number(data?.giftDetails?.diamondCount??data?.diamondCount??data?.gift?.diamondCount??ext?.diamondCount??ext?.diamond_count??ext?.cost??ext?.price??0)||0);
  return {giftId,giftName,count,unitDiamonds,totalDiamonds:unitDiamonds*count,giftImage:ttGiftImage(data,ext)};
}
function bridgeAlert(platform,event,name,action,extra={}) {
  const payload={platform,event,name:name||'Usuario',action,...extra};if(!payload.bridgeEventId&&String(platform).toLowerCase()!=='kick')payload.bridgeEventId=bridgeMessageId(`${String(platform).toLowerCase()}-${event}`);sendToAlerts('/api/internal/event',payload,{reliable:true});
}
function bridgeViewers(platform,count,source='') {
  // null representa lectura desconocida, no cero espectadores.
  sendToAlerts('/api/internal/viewers',{platform,count:count===null?null:Number(count)||0,source});
}
function bridgeStatus(platform,connected,label,account='',extra={}) {
  sendToAlerts('/api/internal/status',{platform,connected,label,account,...extra});
}
function bridgeLoyalty(platform,kind,user,extra={}) {
  const payload={platform,kind,user:user||'Usuario',...extra,bridgeEventId:bridgeMessageId(`${String(platform).toLowerCase()}-${kind}`)};sendToAlerts('/api/internal/loyalty',payload,{reliable:true});
}
function bridgeViewerPresence(platform,kind,data={}){
 const payload={platform,kind,user:data.user||data.nickname||'',userId:data.userId||'',nickname:data.nickname||data.user||'',avatar:data.avatar||'',bridgeEventId:bridgeMessageId(`watch-${String(platform).toLowerCase()}-${kind}`)};
 sendToAlerts('/api/internal/viewer-presence',payload,{reliable:true});
}

const getError = error => {
  return (
    error?.message ||
    String(error || 'Error desconocido')
  );
};

function tiktokRateLimitBackoff(error) {
 if(tiktokFailureKind(error)!=='rate-limit')return 0;
 const raw=Number(error?.retryAfter||0);
 const waitMs=Number.isFinite(raw)&&raw>0?Math.max(60000,Math.min(86400000,raw<1000?raw*1000:raw)):3600000;
 tiktokRateLimitUntil=Math.max(tiktokRateLimitUntil,Date.now()+waitMs);
 return waitMs;
}
function tiktokRateLimitLabel() {
  const ms = Math.max(0, tiktokRateLimitUntil - Date.now());
  if (!ms) return '';
  const mins = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return hours ? `${hours}h ${rest}m` : `${mins} min`;
}

// =====================================
// PRIMER TEXTO VÁLIDO
// =====================================

function firstString(...values) {
  for (const value of values) {
    if (
      typeof value === 'string' &&
      value.trim()
    ) {
      return value.trim();
    }

    if (
      typeof value === 'number' &&
      Number.isFinite(value)
    ) {
      return String(value);
    }
  }

  return '';
}

// =====================================
// BUSCAR URL DE AVATAR
// =====================================

function findUrl(value) {
  if (
    typeof value === 'string' &&
    /^https?:\/\//i.test(value)
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const result = findUrl(item);

      if (result) {
        return result;
      }
    }
  }

  if (
    value &&
    typeof value === 'object'
  ) {
    return firstString(
      findUrl(value.url),
      findUrl(value.uri),
      findUrl(value.urlList),
      findUrl(value.url_list)
    );
  }

  return '';
}

// =====================================
// DETERMINAR FOLLOWER DE TIKTOK
// =====================================

function getTikTokFollowerStatus(data, user) {
  // TikTokLiveConnector puede mezclar flags genéricos obsoletos con el
  // followStatus real dentro de userInfo/authorInfo. Una señal negativa
  // superficial NO debe ocultar una señal positiva más específica.
  const queue=[user,data],seen=new Set();
  let visited=0,sawNegative=false;
  while(queue.length&&visited++<160){
    const record=queue.shift();
    if(!record||typeof record!=='object'||seen.has(record))continue;
    seen.add(record);
    // WebcastChatMessage puede incluir UserIdentity, que expresa la relación
    // directamente respecto al creador (no respecto a otras cuentas).
    for(const flag of [record.isFollower,record.is_follower,record.isFollowing,record.is_following,record.isFollowerOfAnchor,record.is_follower_of_anchor]){
      if(flag===true||flag===1||flag==='1'||String(flag).toLowerCase()==='true')return true;
      if(flag===false||flag===0||flag==='0'||String(flag).toLowerCase()==='false')sawNegative=true;
    }
    if(record.isMutualFollowingWithAnchor===true||record.is_mutual_following_with_anchor===true)return true;
    const rawRole=record.followRole??record.follow_role??record.followStatus??record.follow_status;
    if(rawRole!==undefined&&rawRole!==null&&rawRole!==''){
      const role=Number(rawRole);
      if(role===1||role===2)return true;
      if(role===0)sawNegative=true;
      const label=String(rawRole).trim().toUpperCase().replace(/[\\s-]+/g,'_');
      if(/FOLLOWED|FOLLOWING|IS_FOLLOWER|FOLLOW_STATUS_FOLLOW/.test(label)&&!/(NOT_|UNFOLLOW|NO_FOLLOW)/.test(label))return true;
      if(/NOT_FOLLOW|UNFOLLOW|FOLLOW_STATUS_NONE|FOLLOW_STATUS_UNFOLLOW/.test(label))sawNegative=true;
    }
    for(const [key,value] of Object.entries(record)){
      if(value&&typeof value==='object'&&/^(user|userinfo|author|authorinfo|data|followinfo|follow_info|follow_status|followstatus|useridentity|identity)$/i.test(key))
        queue.push(value);
    }
  }
  // Si hay datos contradictorios, gana la evidencia positiva del perfil.
  // Solo devolver false cuando no se encontró ninguna señal positiva.
  return sawNegative?false:null;
}

function cacheTikTokFollowerIdentity(data) {
  const user=data?.user||data?.User||data?.author||data?.authorInfo||data?.userInfo||
    data?.data?.user||data?.data?.User||data?.data?.author||data?.data?.authorInfo||data?.data?.userInfo||data||{};
  const status=getTikTokFollowerStatus(data,user);
  if(status!==true)return status; // Solo una señal positiva puede promover a un usuario a seguidor.
  const username=firstString(user?.uniqueId,user?.unique_id,user?.username,user?.displayId,
    data?.uniqueId,data?.unique_id,data?.username,data?.data?.user?.uniqueId);
  const userId=firstString(user?.id,user?.userId,user?.user_id,user?.user_id_str,
    data?.userId,data?.user_id,data?.user_id_str,data?.data?.userId,data?.data?.user?.id);
  const key=String(username||'').replace(/^@/,'').trim().toLowerCase();
  const idKey=userId?'id:'+String(userId):'';
  if(!key&&!idKey)return status;
  const previous=(key&&tiktokUsers.get(key))||(idKey&&tiktokUsers.get(idKey))||{};
  const cached={...previous,username:username||previous.username||'',userId:userId||previous.userId||'',isFollower:true,lastSeen:Date.now()};
  if(key)tiktokUsers.set(key,cached);
  if(idKey)tiktokUsers.set(idKey,cached);
  return true;
}

function getTikTokSubscriberStatus(data, user) {
  const direct = [
    user?.isSubscriber,
    user?.is_subscriber,
    user?.isSubscriberToAnchor,
    user?.is_subscriber_to_anchor,
    data?.isSubscriber,
    data?.is_subscriber,
    data?.isSubscriberToAnchor,
    data?.is_subscriber_to_anchor,
    data?.user?.isSubscriber,
    data?.user?.is_subscriber,
    data?.user?.isSubscriberToAnchor,
    data?.user?.is_subscriber_to_anchor
  ];
  if(direct.some(v => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true')) return true;

  const badgeText = JSON.stringify([
    user?.badges,
    user?.badge,
    user?.badgeList,
    user?.badge_list,
    data?.badges,
    data?.badge,
    data?.badgeList,
    data?.badge_list,
    data?.user?.badges
  ]).toLowerCase();

  return /subscriber|subscription|subscribed|member|fan club|fanclub/.test(badgeText);
}

// =====================================
// EXTRAER DATOS DE TIKTOK
// =====================================

// Solo leer campos textuales de mensajes: no convertir objetos en "[object Object]".
function tiktokDeepCommentText(data) {
 const candidates=[data?.comment,data?.message,data?.text,data?.content,data?.chat,
  data?.chatMessage,data?.data?.comment,data?.data?.message,data?.data?.text,
  data?.data?.content,data?.data?.chat,data?.data?.chatMessage,
  data?.data?.data?.comment,data?.data?.data?.message,data?.data?.data?.text,
  data?.data?.data?.content,data?.data?.data?.chat,data?.data?.data?.chatMessage];
 const extract=(value,depth=0)=>{
  if(typeof value==='string')return value.trim();
  if(!value||typeof value!=='object'||depth>4)return '';
  for(const k of ['text','comment','message','content','body','chatMessage','chat','value','textContent']){
   if(Object.prototype.hasOwnProperty.call(value,k)){
    const found=extract(value[k],depth+1);if(found)return found;
   }
  }
  return '';
 };
 for(const value of candidates){const found=extract(value);if(found)return found}
 return '';
}
function extractTikTokChat(data) {
  const user =
    data?.user ||
    data?.User ||
    data?.author ||
    data?.authorInfo ||
    data?.userInfo ||
    data?.data?.user ||
    data?.data?.User ||
    data?.data?.author ||
    data?.data?.authorInfo ||
    data?.data?.userInfo ||
    data?.data?.data?.user ||
    data?.data?.data?.User ||
    data?.data?.data?.author ||
    data?.data?.data?.authorInfo ||
    data?.data?.data?.userInfo ||
    {};

  const username = firstString(
    user.uniqueId,
    user.unique_id,
    user.username,
    user.userName,
    user.handle,
    user?.user?.uniqueId,
    data?.data?.user?.uniqueId,
    data?.data?.user?.unique_id,
    data?.data?.data?.user?.uniqueId,
    data?.data?.data?.user?.unique_id,
    data?.data?.data?.author?.uniqueId,
    data?.data?.data?.author?.username,
    data?.data?.data?.authorInfo?.uniqueId,
    data?.data?.data?.authorInfo?.username,
    data?.data?.data?.userInfo?.uniqueId,
    data?.data?.data?.userInfo?.username,

    data?.uniqueId,
    data?.unique_id,
    data?.username,
    data?.userName,
    data?.handle,
    data?.data?.author?.uniqueId,
    data?.data?.author?.username,
    data?.data?.userInfo?.uniqueId,
    data?.data?.user?.user?.uniqueId,
    data?.userInfo?.user?.uniqueId
  );

  const nickname = firstString(
    user.nickname,
    user.nickName,
    user.displayName,
    user.display_name,

    data?.nickname,
    data?.nickName,
    data?.displayName,
    data?.display_name,
    data?.data?.user?.nickname,
    data?.data?.data?.user?.nickname,
    data?.data?.data?.author?.nickname,
    data?.data?.data?.authorInfo?.nickname,
    data?.data?.data?.userInfo?.nickname,
    data?.data?.nickname,
    data?.data?.author?.nickname,
    data?.data?.userInfo?.nickname,
    data?.data?.user?.user?.nickname,
    data?.userInfo?.user?.nickname
  );

  const text = firstString(
    data?.comment,
    data?.message,
    data?.text,
    data?.content,

    data?.commentText,
    data?.comment_text,

    data?.data?.comment,
    data?.data?.message,
    data?.data?.text,
    data?.data?.content,
    data?.data?.commentText,
    data?.data?.comment?.text,
    data?.data?.message?.text,
    data?.data?.content?.text,
    data?.data?.data?.comment,
    data?.data?.data?.message,
    data?.data?.data?.text,
    data?.data?.data?.content,
    data?.data?.data?.comment?.text,
    data?.data?.data?.message?.text,
    data?.data?.data?.content?.text,
    data?.data?.data?.chat?.text,
    data?.data?.data?.chatMessage?.text,
    data?.chat?.text,
    data?.data?.chat?.text,
    data?.comment?.text,
    data?.message?.text,
    data?.content?.text
  ) || tiktokDeepCommentText(data);

  const avatar = findUrl(
    user.avatarThumb,
    user.avatarLarger,

    user.avatar_thumb,
    user.avatar_larger,

    user.profilePictureUrl,
    user.profile_picture_url,

    user.avatar,

    data?.profilePictureUrl,
    data?.profile_picture_url,

    data?.avatar,
    data?.avatarThumb,
    data?.avatarLarger
  );

  const isFollower =
    getTikTokFollowerStatus(
      data,
      user
    );

  const isSubscriber =
    getTikTokSubscriberStatus(
      data,
      user
    );

  return {
    user:
      username ||
      nickname ||
      (user?.id ? 'tiktok_'+String(user.id).slice(-10) : 'Usuario'),

    nickname:
      nickname ||
      username ||
      'Usuario',

    text:
      text ||
      '',

    avatar:
      avatar ||
      '',

    userId: String(user?.id || user?.userId || user?.user_id || data?.userId || data?.user_id || data?.user?.id || data?.data?.user?.id || data?.data?.userId || data?.data?.data?.user?.id || data?.data?.data?.user?.userId || data?.data?.data?.userId || ''),
    messageId: String(data?.msgId || data?.msgIdStr || data?.messageId || data?.message_id || data?.common?.msgId || data?.data?.msgId || data?.data?.messageId || data?.data?.common?.msgId || data?.data?.data?.msgId || data?.data?.data?.msgIdStr || data?.data?.data?.messageId || data?.data?.data?.common?.msgId || ''),
    isFollower,
    isSubscriber,
    isModerator: !!(user?.isModerator || user?.is_moderator || data?.isModerator || data?.is_moderator || data?.user?.isModerator || data?.data?.data?.user?.isModerator || data?.data?.data?.user?.is_moderator),
    isBroadcaster: !!(user?.isBroadcaster || user?.is_broadcaster || data?.isBroadcaster || data?.is_broadcaster || data?.data?.data?.user?.isBroadcaster || data?.data?.data?.user?.is_broadcaster)
  };
}

// =====================================
// OBTENER USUARIO TIKTOK DESDE URL
// =====================================

function usernameFromTikTokUrl(input) {
  let url;

  try {
    url = new URL(
      String(input).trim()
    );
  } catch {
    throw Error(
      'Enlace de TikTok inválido. Usa https://www.tiktok.com/@usuario/live'
    );
  }

  if (
    !/(^|\.)tiktok\.com$/i.test(
      url.hostname
    )
  ) {
    throw Error(
      'El enlace debe ser de TikTok.'
    );
  }

  const parts =
    url.pathname
      .split('/')
      .filter(Boolean);

  const account =
    parts.find(
      part =>
        part.startsWith('@')
    );

  if (!account) {
    throw Error(
      'No encontré el @usuario en el enlace de TikTok.'
    );
  }

  return account.slice(1);
}

// =====================================
// OBTENER CANAL TWITCH DESDE URL
// =====================================

function twitchChannelFromUrl(input) {
  const value =
    String(
      input || ''
    ).trim();

  if (!value) {
    throw Error(
      'Debes indicar un canal de Twitch.'
    );
  }

  if (
    !value.includes('/') &&
    !value.includes('.') &&
    !value.includes(' ')
  ) {
    return value
      .replace(/^@/, '')
      .toLowerCase();
  }

  let url;

  try {
    url = new URL(value);
  } catch {
    throw Error(
      'Enlace de Twitch inválido. Usa https://www.twitch.tv/canal'
    );
  }

  if (
    !/(^|\.)twitch\.tv$/i.test(
      url.hostname
    )
  ) {
    throw Error(
      'El enlace debe ser de Twitch.'
    );
  }

  const parts =
    url.pathname
      .split('/')
      .filter(Boolean);

  if (!parts.length) {
    throw Error(
      'No encontré el canal de Twitch en el enlace.'
    );
  }

  return parts[0]
    .replace(/^@/, '')
    .toLowerCase();
}


// =====================================
// KICK
// =====================================

function kickChannelFromUrl(input) {
  const value=String(input||'').trim();
  if(!value) throw Error('Debes indicar un canal de Kick.');
  if(!value.includes('/')&&!value.includes('.')&&!value.includes(' ')) return value.replace(/^@/,'').toLowerCase();
  let url;
  try { url=new URL(value); } catch { throw Error('Enlace de Kick inválido. Usa https://kick.com/usuario'); }
  if(!/(^|\.)kick\.com$/i.test(url.hostname)) throw Error('El enlace debe ser de Kick.');
  const parts=url.pathname.split('/').filter(Boolean);
  if(!parts.length) throw Error('No encontré el canal de Kick en el enlace.');
  return parts[0].replace(/^@/,'').toLowerCase();
}

async function disconnectKick() {
  const old=currentKickChannel;
  kickConnected=false;
  currentKickChannel='';
  kickUsers.clear();
  kickSeenMessages.clear();
  kickFollowerSeeded=false;
  kickFollowerProbeLogged=false;
  kickFollowerListDisabled=false;
  kickFollowerCountBaseline=null;
  kickSeenFollowers.clear();
  kickRealtimeEventNames.clear();
  if(kickReconnectTimer){clearTimeout(kickReconnectTimer);kickReconnectTimer=null;}
  if(kickPagePollTimer){clearInterval(kickPagePollTimer);kickPagePollTimer=null;}
  if(kickSocket){try{kickSocket.removeAllListeners();kickSocket.close()}catch{}}
  kickSocket=null;kickChatroomId=0;kickRealtimeFrames=0;kickPusherReady=false;kickBrowserChatReady=false;kickRealtimeLastError='';kickRealtimeProvider='';kickBrowserPusherUrl='';kickLastChatAt=0;
  if(kickBrowser){ try{await kickBrowser.close()}catch{} }
  kickBrowser=null; kickPage=null;
  if(old) broadcastPlatform('kick',{type:'disconnected',message:`Kick se desconectó de ${old}.`});
  bridgeStatus('kick',false,old?`Kick desconectado: ${old}`:'Kick desconectado',old);
}

function normalizeKickChatPayload(raw){
  let root=raw;
  // Pusher y los webhooks pueden serializar data más de una vez.
  for(let i=0;i<5;i++){
    if(typeof root==='string'){
      try{root=JSON.parse(root)}catch{break}
      continue;
    }
    if(root&&typeof root==='object'&&typeof root.data==='string'){
      try{root={...root,data:JSON.parse(root.data)}}catch{break}
      continue;
    }
    break;
  }
  const candidates=[];
  const visited=new Set();
  const walk=(value,depth=0)=>{
    if(!value||typeof value!=='object'||depth>8||visited.has(value))return;
    visited.add(value);
    if(Array.isArray(value)){for(const item of value)walk(item,depth+1);return}
    candidates.push(value);
    for(const child of Object.values(value))if(child&&typeof child==='object')walk(child,depth+1);
  };
  walk(root);
  for(const o of candidates){
    const sender=o.sender||o.user||o.author||o.identity||o.from||{};
    const senderObject=sender&&typeof sender==='object'?sender:{};
    const senderUser=senderObject.user||senderObject.account||senderObject.profile||{};
    const identity=senderObject.identity||o.identity||{};
    const senderName=typeof sender==='string'?sender:'';
    const contentValue=o.content??o.message_text??o.message??o.text??o.body;
    const content=typeof contentValue==='string'?contentValue:
      (contentValue&&typeof contentValue==='object'
        ?(contentValue.content??contentValue.text??contentValue.message??''):'');
    const username=senderObject.username||senderObject.name||senderObject.slug||senderObject.channel_slug||
      senderUser.username||senderUser.name||senderUser.slug||
      identity.username||senderName||o.username||o.user_name||o.sender_username||o.author_name;
    if(typeof content==='string'&&content.trim()&&username){
      const badges=[sender.badges,identity.badges,identity,o.badges,o.sender_identity,senderUser.badges];
      let roleText='';try{roleText=JSON.stringify(badges).toLowerCase()}catch{}
      const avatar=findUrl(
        senderObject.profile_picture,senderObject.profile_picture_url,senderObject.profilePicture,
        senderObject.profilePic,senderObject.avatar,senderObject.avatar_url,senderObject.avatarUrl,
        senderUser.profile_picture,senderUser.profile_picture_url,senderUser.avatar,
        o.profile_picture,o.profile_picture_url,o.avatar,o.avatar_url
      );
      return {
        user:String(username).trim(),
        nickname:String(senderObject.displayname||senderObject.display_name||senderObject.username||senderObject.name||senderName||username).trim(),
        text:content.trim(),
        avatar,
        userId:String(senderObject.user_id||senderObject.userId||senderObject.id||senderUser.id||
          o.user_id||o.userId||o.sender_id||o.author_id||''),
        messageId:String(o.message_id||o.messageId||o.id||root?.message_id||root?.id||''),
        isSubscriber:/subscriber|subscription|subscribed|founder/.test(roleText),
        isModerator:/moderator|["']mod["']/.test(roleText),
        isBroadcaster:/broadcaster|channel_owner|owner/.test(roleText)
      };
    }
  }
  return null;
}

async function deliverKickChat(msg){
  const origin=String(arguments[1]||'realtime');
  if(!msg?.text||!msg?.user)return false;
  // El mismo mensaje llega por Kick Pusher, WebSocket del navegador y webhook oficial.
  // Los tres caminos comparten este filtro: ID estable cuando existe; si no,
  // coincidencia de usuario + texto solo entre canales independientes durante un corto intervalo.
  // El mismo usuario puede escribir el mismo texto dos veces: nunca descartarlo
  // si ambas entradas vienen del mismo canal de tiempo real.
  const userKey=String(msg.user).trim().toLowerCase();
  const contentKey=`text:${userKey}|${String(msg.text).trim()}`;
  const messageId=String(msg.messageId||'').trim();
  const idKey=messageId?`id:${messageId}`:'';
  const now=Date.now();
  const sameId=idKey?kickSeenMessages.get(idKey):null;
  const sameText=kickSeenMessages.get(contentKey);
  if((sameId&&now-sameId.at<120000)||
     (sameText&&now-sameText.at<500&&sameText.origin!==origin&&(!messageId||!sameText.id||sameText.id===messageId)))return false;
  const record={at:now,id:messageId,origin};
  kickSeenMessages.set(contentKey,record);
  if(idKey)kickSeenMessages.set(idKey,record);
  for(const [k,t] of kickSeenMessages) if(now-Number(t?.at||0)>120000)kickSeenMessages.delete(k);
  while(kickSeenMessages.size>4000)kickSeenMessages.delete(kickSeenMessages.keys().next().value);
  const oldUser=kickUsers.get(msg.user.toLowerCase())||{};
  const isFollower=typeof oldUser.isFollower==='boolean'?oldUser.isFollower:null;
  const isSubscriber=!!msg.isSubscriber||!!oldUser.isSubscriber;
  // Never hold a chat message (or TTS) while waiting up to 1.8s for an avatar.
  // An already cached avatar is immediate; missing avatars load in the background.
  let avatar=findUrl(msg.avatar,oldUser.avatar);
  if(!avatar&&msg.userId){
    const cached=kickMetaCache.get(String(msg.userId));
    if(cached&&Date.now()-cached.at<30*60*1000)avatar=findUrl(cached.value?.avatar);
  }
  kickUsers.set(msg.user.toLowerCase(),{
    ...oldUser,
    username:msg.user,
    nickname:msg.nickname||msg.user,
    userId:msg.userId||oldUser.userId||'',
    avatar:avatar||oldUser.avatar||'',
    isFollower,
    isSubscriber,
    lastSeen:now
  });
  kickLastChatAt=Date.now();
  console.log('[KICK CHAT]',msg.user,'|',String(msg.text).slice(0,180),'| origen:',origin);
  broadcastPlatform('kick',{
    type:'chat',
    user:msg.user,
    nickname:msg.nickname||msg.user,
    text:msg.text,
    avatar:avatar||'',
    userId:msg.userId||'',
    messageId:msg.messageId||'',
    isFollower,
    isSubscriber,
    broadcaster:currentKickChannel,
    isModerator:!!msg.isModerator,
    isBroadcaster:!!msg.isBroadcaster||String(msg.user||'').toLowerCase()===String(currentKickChannel||'').toLowerCase()
  });
  if(!avatar&&msg.userId){
    const profileAtMessage=activeProfileId;
    const userIdAtMessage=String(msg.userId);
    const userKeyAtMessage=String(msg.user).toLowerCase();
    void kickChatUserMeta(userIdAtMessage).then(meta=>{
      if(profileAtMessage!==activeProfileId)return;
      const current=kickUsers.get(userKeyAtMessage);
      if(!current||String(current.userId)!==userIdAtMessage)return;
      const fresh=findUrl(meta?.avatar);
      if(fresh){kickUsers.set(userKeyAtMessage,{...current,avatar:fresh});bridgeViewerPresence('kick','activity',{user:msg.user,userId:userIdAtMessage,nickname:msg.nickname||msg.user,avatar:fresh})}
    }).catch(()=>{});
  }
  return true;
}

function consumeKickRealtimeFrame(payload){
  const origin=String(arguments[1]||'realtime');
  const items=decodeKickRealtimeFrames(payload);let handled=false;
  for(const ev of items){
    if(!ev||typeof ev!=='object')continue;
    if(ev.centrifugoControl)continue;
    const name=String(ev.event||ev.type||'');
    if(name==='pusher:ping'){try{kickSocket?.send(JSON.stringify({event:'pusher:pong',data:{}}))}catch{};continue}
    const room=/^chatrooms\.(\d+)(?:\.v2)?$/.exec(String(ev.channel||''));
    if(name==='pusher_internal:subscription_succeeded'&&room){
      kickBrowserChatReady=true;
      if(!kickChatroomId)kickChatroomId=Number(room[1])||0;
      continue;
    }
    if(/^pusher(?:_internal)?:/i.test(name))continue;
    const d=kickEventData(ev);
    const dataType=String(d?.type||d?.event_type||d?.event||'').toLowerCase();
    if(name&&!kickRealtimeEventNames.has(name)){
      kickRealtimeEventNames.add(name);
      console.log('[KICK RT EVENT]',name);
    }

    if(/ChatMessage(?:Sent)?Event$/i.test(name)||name==='chat.message.sent'||dataType==='message'||dataType==='chat_message'){
      const m=normalizeKickChatPayload(d);
      if(m){kickBrowserChatReady=true;void deliverKickChat(m,origin);handled=true}
      else console.warn('[KICK CHAT] evento recibido pero no se pudo normalizar',JSON.stringify({event:name,dataKeys:Object.keys(d||{}),senderKeys:Object.keys(d?.sender||d?.user||{})}));
      continue;
    }

    if(/GiftedSubscriptionsEvent$/i.test(name)||name==='channel.subscription.gifts'||dataType==='gifted_subscriptions'){
      const who=kickPerson(d);
      const count=Math.max(1,Number(
        d.count||d.quantity||d.gifts?.length||d.gifted_usernames?.length||
        d.giftees?.length||d.recipients?.length||1
      )||1);
      bridgeAlert('Kick','gift',who,`regaló ${count} suscripción${count===1?'':'es'}`,{
        count,giftName:'Suscripciones regaladas',giftKind:'subscription',
        avatar:findUrl(d?.gifter?.profile_picture||d?.sender?.profile_picture||''),
        eventId:String(d.event_id||d.message_id||d.notification_id||''),
        kickEvent:name||dataType
      });handled=true;continue;
    }

    if(/KicksGiftedEvent$/i.test(name)||/KicksGifted$/i.test(name)||name==='kicks.gifted'||dataType==='kicks_gifted'){
      const who=kickPerson(d),gift=d.gift||d.data?.gift||{};
      const amount=Math.max(0,Number(gift.amount||d.amount||0)||0);
      const giftName=firstString(gift.name,d.gift_name,d.name,'KICKs');
      bridgeAlert('Kick','gift',who,`envió ${giftName}${amount>0?' · '+amount.toLocaleString('es-DO')+' KICKs':''}`,{
        giftName,giftKind:'kicks',amount,
        kickGiftType:firstString(gift.type,d.type),
        kickGiftTier:firstString(gift.tier,d.tier),
        giftMessage:firstString(gift.message,d.message),
        avatar:findUrl(d?.sender?.profile_picture||d?.gifter?.profile_picture||''),
        eventId:String(d.event_id||d.message_id||d.notification_id||''),
        kickEvent:name||dataType
      });handled=true;continue;
    }

    if(/SubscriptionEvent$/i.test(name)||name==='channel.subscription.new'||name==='channel.subscription.renewal'||dataType==='subscription'){
      const who=kickPerson(d),key=String(who||'').toLowerCase();
      if(key){const old=kickUsers.get(key)||{username:who,nickname:who,userId:'',lastSeen:Date.now()};kickUsers.set(key,{...old,isSubscriber:true,lastSeen:Date.now()})}
      bridgeAlert('Kick','sub',who,name==='channel.subscription.renewal'?'renovó su suscripción':'se suscribió',{
        avatar:findUrl(d?.subscriber?.profile_picture||d?.sender?.profile_picture||''),
        eventId:String(d.event_id||d.message_id||d.notification_id||''),
        kickEvent:name||dataType
      });handled=true;continue;
    }

    if(/FollowEvent$/i.test(name)||name==='channel.followed'||dataType==='follow'||dataType==='followed'){
      const who=kickPerson(d),key=String(who||'').toLowerCase();
      if(key){const old=kickUsers.get(key)||{username:who,nickname:who,userId:'',lastSeen:Date.now()};kickUsers.set(key,{...old,isFollower:true,lastSeen:Date.now()})}
      bridgeAlert('Kick','follow',who,'te siguió',{kickEvent:name||dataType,eventId:String(d.event_id||d.message_id||d.notification_id||'')});handled=true;continue;
    }
  }
  return handled;
}
function kickEventData(ev){let d=ev?.data;try{if(typeof d==='string')d=JSON.parse(d)}catch{};return d||{}}
function kickPerson(d={}){
  const u=d.sender||d.user||d.follower||d.subscriber||d.gifter||d.created_by||{};
  return String(
    u.username||u.name||u.slug||
    d.username||d.user_name||d.gifter_username||
    (typeof d.gifted_by==='string'?d.gifted_by:'')||
    (typeof d.gifter==='string'?d.gifter:'')||
    'Usuario'
  )
}
function handleKickPusherEvent(ev){consumeKickRealtimeFrame(JSON.stringify(ev),'pusher')}

function kickFollowerRows(payload){
  if(Array.isArray(payload))return payload;
  const queue=[payload];const seen=new Set();
  for(let depth=0;depth<5&&queue.length;depth++){
    const level=queue.splice(0);
    for(const v of level){
      if(!v||typeof v!=='object'||seen.has(v))continue;
      seen.add(v);
      for(const key of ['data','followers','results','items']){
        const x=v[key];
        if(Array.isArray(x))return x;
        if(x&&typeof x==='object')queue.push(x);
      }
    }
  }
  return [];
}
function handleKickFollowerCount(value){
  const n=Number(value);
  if(!Number.isFinite(n)||n<0)return;
  if(kickFollowerCountBaseline===null){
    kickFollowerCountBaseline=n;
    console.log('[KICK FOLLOWERS COUNT] base',n);
    return;
  }
  const previous=kickFollowerCountBaseline;
  kickFollowerCountBaseline=n;
  if(n<=previous)return;
  const gained=Math.max(1,Math.round(n-previous));
  if(gained===1){
    bridgeAlert('Kick','follow','Nuevo seguidor','te siguió en Kick',{count:1,kickEvent:'followers-count-fallback',anonymousFollower:true});
  }else{
    bridgeAlert('Kick','follow',`${gained} nuevos seguidores`,'te siguieron en Kick',{count:gained,kickEvent:'followers-count-fallback',anonymousFollower:true});
  }
  console.log('[KICK FOLLOWERS COUNT] +'+gained,'→',n);
}
function normalizeKickFollower(row={}){
  const u=row?.user||row?.follower||row?.followed_by||row||{};
  const username=String(u.username||u.name||u.slug||u.channel_slug||row?.username||row?.user_name||'').trim();
  const id=String(u.id||u.user_id||row?.user_id||row?.id||username).trim();
  const avatar=String(u.profile_picture||u.profile_picture_url||u.avatar||row?.profile_picture||'').trim();
  return username?{id:id||username,username,avatar}:null;
}
async function pollKickFollowers(channel){
  if(!kickPage||!channel||kickFollowerListDisabled)return;
  try{
    const data=await kickPage.evaluate(async slug=>{
      const urls=[
        `/api/v1/channels/${encodeURIComponent(slug)}/followers?limit=50`,
        `/api/v1/channels/${encodeURIComponent(slug)}/followers`
      ];
      const attempts=[];
      for(const url of urls){
        try{
          const r=await fetch(url,{credentials:'include',cache:'no-store'});
          attempts.push({url,status:r.status});
          if(!r.ok)continue;
          const d=await r.json();
          return {ok:true,data:d,url,status:r.status,attempts};
        }catch(e){attempts.push({url,status:0,error:String(e?.message||e||'fetch error')})}
      }
      return {ok:false,attempts};
    },channel);
    if(!data?.ok){
      const statuses=(data?.attempts||[]).map(x=>Number(x?.status||0));
      if(statuses.length&&statuses.every(x=>x===404))kickFollowerListDisabled=true;
      if(!kickFollowerProbeLogged){
        kickFollowerProbeLogged=true;
        console.warn('[KICK FOLLOWERS] lista nominal no disponible; usando followers_count',JSON.stringify(data?.attempts||[]));
      }
      return;
    }
    const rows=kickFollowerRows(data.data).map(normalizeKickFollower).filter(Boolean);
    if(!kickFollowerProbeLogged){
      kickFollowerProbeLogged=true;
      console.log('[KICK FOLLOWERS] endpoint activo',JSON.stringify({status:data.status,rows:rows.length,url:data.url,keys:Object.keys(data.data||{}).slice(0,12)}));
    }
    if(!rows.length)return;
    if(!kickFollowerSeeded){
      for(const f of rows)kickSeenFollowers.add(f.id||f.username.toLowerCase());
      kickFollowerSeeded=true;
      console.log('[KICK FOLLOWERS] respaldo inicializado con',rows.length,'seguidores recientes');
      return;
    }
    for(const f of rows){
      const key=f.id||f.username.toLowerCase();
      if(kickSeenFollowers.has(key))continue;
      kickSeenFollowers.add(key);
      const k=f.username.toLowerCase(),old=kickUsers.get(k)||{};
      kickUsers.set(k,{...old,username:f.username,nickname:f.username,isFollower:true,lastSeen:Date.now()});
      bridgeAlert('Kick','follow',f.username,'te siguió',{avatar:f.avatar,kickEvent:'followers-poll-fallback'});
    }
    while(kickSeenFollowers.size>500){
      const first=kickSeenFollowers.values().next().value;
      kickSeenFollowers.delete(first);
    }
  }catch(e){
    console.warn('[KICK FOLLOWERS]',e?.message||e);
  }
}

async function resolveKickPageState(channel,{keepBrowser=true}={}){
  let browser=kickBrowser,page=kickPage,created=false;
  if(!browser||!page){
    const launchOpts={headless:true,args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows','--mute-audio']};
    if(CLOUD_MODE){
      const executablePath=process.env.GRENA_CHROMIUM_PATH||'/usr/bin/chromium';
      browser=await chromium.launch({...launchOpts,executablePath,args:[...launchOpts.args,'--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']})
        .catch(()=>{throw Error('GREÑA no pudo abrir Chromium en Railway para el respaldo realtime de Kick.')});
    }else{
      try{browser=await chromium.launch({...launchOpts,channel:'chrome'})}
      catch(e1){try{browser=await chromium.launch({...launchOpts,channel:'msedge'})}catch(e2){throw Error('GREÑA no pudo abrir Chrome/Edge para leer Kick. Instala Chrome o Edge e inténtalo otra vez.')}}
    }
    page=await browser.newPage({viewport:{width:1280,height:720}});created=true;
    kickBrowser=browser;kickPage=page;
    // La propia web de Kick abre su realtime actual. Escucharlo desde Playwright evita
    // depender exclusivamente de un nombre de evento o canal Pusher que Kick pueda cambiar.
    page.on('websocket',socket=>{
      let hasChatSubscription=false;
      const requests=new Map();
      const socketUrl=String(socket.url()||'');
      if(/^wss:\/\/ws-[a-z0-9-]+\.pusher\.com\/app\/[A-Za-z0-9_-]{12,80}(?:\?|$)/i.test(socketUrl)){
        kickBrowserPusherUrl=socketUrl;kickRealtimeProvider='pusher-browser';
      }else if(/^wss:\/\//i.test(socketUrl)&&/centrifug|websockets\.kick\.com/i.test(socketUrl)){
        kickRealtimeProvider='centrifugo-browser';
      }
      socket.on('framesent',frame=>{
        for(const req of kickRealtimeSubscriptionRequest(frame.payload)){
          requests.set(req.id,req);
          if(requests.size>150)requests.delete(requests.keys().next().value);
        }
      });
      socket.on('framereceived',frame=>{
        const wasReady=kickBrowserChatReady;
        kickRealtimeFrames++;
        for(const line of String(frame.payload||'').split(/\r?\n/).slice(0,32)){
          let reply;try{reply=JSON.parse(line)}catch{continue}
          if(reply?.id&&reply.subscribe&&!reply.error){
            const info=requests.get(Number(reply.id));
            if(info){kickBrowserChatReady=true;kickChatroomId=info.roomId||kickChatroomId;}
          }
          if(reply?.push?.pub&&/^chatrooms\.[0-9]+(?:\.v2)?$/.test(String(reply.push.channel||''))){
            kickBrowserChatReady=true;
            kickChatroomId=Number(String(reply.push.channel).match(/[0-9]+/)?.[0])||kickChatroomId;
          }
        }
        consumeKickRealtimeFrame(frame.payload,'browser');
        if(!wasReady&&kickBrowserChatReady)hasChatSubscription=true;
      });
      socket.on('close',()=>{if(hasChatSubscription&&kickPage===page){kickBrowserChatReady=false;if(!kickPusherReady&&kickConnected){kickConnected=false;bridgeStatus('kick',false,'Kick · chat realtime desconectado',currentKickChannel,{lastError:'Se cerró el WebSocket del navegador'});}}});
    });
    const response=await page.goto(`https://kick.com/${encodeURIComponent(channel)}`,{waitUntil:'domcontentloaded',timeout:45000}).catch(()=>null);
    if(!response){try{await browser.close()}catch{};kickBrowser=null;kickPage=null;throw Error('No pude abrir el canal de Kick. Revisa Internet o el nombre del canal.')}
  }
  const state=await page.evaluate(async slug=>{
    const out={chatroomId:0,viewerCount:null,viewerSource:'',streamId:0,liveKnown:false,channelId:0,followerCount:null,source:''};
    const asNum=v=>{if(v===null||v===undefined||v==='')return null;const n=Number(v);return Number.isFinite(n)&&n>=0?n:null};
    const absorb=(d,allowRootId=false,src='')=>{
      if(!d||typeof d!=='object')return;
      const data=d.data&&typeof d.data==='object'&&!Array.isArray(d.data)?d.data:d;
      const chatroom=data.chatroom||d.chatroom||{};
      const cr=asNum(chatroom.id??data.chatroom_id??d.chatroom_id??(allowRootId?data.id:null));
      if(cr&&cr>0&&!out.chatroomId){out.chatroomId=cr;out.source=src}
      const cid=asNum(data.id??data.channel_id??d.channel_id);if(cid&&cid>0&&!out.channelId)out.channelId=cid;
      const fc=asNum(data.followers_count??data.follower_count??d.followers_count??d.follower_count);
      if(fc!==null)out.followerCount=fc;
      const stream=data.livestream??data.stream??d.livestream??d.stream;
      const streamId=asNum(stream?.id??stream?.livestream_id);
      if(streamId>0)out.streamId=streamId;
      if(stream!==undefined){out.liveKnown=true;const n=asNum(stream?.viewer_count??stream?.viewers??stream?.viewerCount);if(n!==null){out.viewerCount=n;out.viewerSource='Kick browser realtime'}else if(stream===null)out.viewerCount=0}
      const direct=asNum(data.viewer_count??data.viewerCount);if(direct!==null){out.liveKnown=true;out.viewerCount=direct;out.viewerSource='Kick browser realtime'}
    };
    const urls=[
      [`/api/v2/channels/${encodeURIComponent(slug)}/info`,false],
      [`/api/v2/channels/${encodeURIComponent(slug)}`,false],
      [`/api/v1/channels/${encodeURIComponent(slug)}`,false],
      [`/api/v2/channels/${encodeURIComponent(slug)}/chatroom`,true],
      [`/api/v1/channels/${encodeURIComponent(slug)}/chatroom`,true]
    ];
    for(const [u,allowRootId] of urls){
      try{const r=await fetch(u,{credentials:'include',cache:'no-store'});if(!r.ok)continue;const d=await r.json();absorb(d,allowRootId,u);if(out.chatroomId&&out.liveKnown)break}catch{}
    }
    // Kick.com toma el conteo mostrado del endpoint "current-viewers" por ID del LIVE.
    // El perfil de canal es solo el respaldo: puede traer una copia vieja o incompleta.
    try{
      const r=await fetch(`/api/v2/channels/${encodeURIComponent(slug)}/livestream`,{credentials:'include',cache:'no-store'});
      if(r.ok){
        const body=await r.json();
        const root=body?.data&&typeof body.data==='object'&&!Array.isArray(body.data)?body.data:body;
        const stream=root?.livestream??root?.stream??root;
        const sid=asNum(stream?.id??stream?.livestream_id);
        if(sid>0)out.streamId=sid;
        const n=asNum(stream?.viewer_count??stream?.viewerCount??stream?.viewers);
        if(n!==null){out.viewerCount=n;out.liveKnown=true;out.viewerSource='Kick web livestream'}
      }
    }catch{}
    if(out.streamId>0){
      try{
        const r=await fetch(`/current-viewers?ids[]=${encodeURIComponent(out.streamId)}`,{credentials:'include',cache:'no-store'});
        if(r.ok){
          const body=await r.json();
          const rows=Array.isArray(body)?body:Array.isArray(body?.data)?body.data:[body?.data??body];
          const record=rows.find(x=>{
            const id=asNum(x?.livestream_id??x?.stream_id??x?.id);
            return id===null||id===out.streamId;
          });
          const n=asNum(record?.viewers??record?.viewer_count??record?.viewerCount??(typeof record==='number'?record:null));
          if(n!==null){out.viewerCount=n;out.liveKnown=true;out.viewerSource='Kick current-viewers'}
        }
      }catch{}
    }
    return out;
  },channel).catch(()=>({chatroomId:0,viewerCount:null,viewerSource:'',streamId:0,liveKnown:false,channelId:0,followerCount:null,source:''}));
  if(!keepBrowser&&created){try{await browser.close()}catch{};if(kickBrowser===browser){kickBrowser=null;kickPage=null}}
  return state;
}
async function pollKickPageState(channel){
  if(kickPagePollBusy||!kickPage||!kickBrowser||currentKickChannel!==channel)return;
  kickPagePollBusy=true;
  try{
    const state=await resolveKickPageState(channel,{keepBrowser:true});
    if(currentKickChannel!==channel)return;
    if(state.chatroomId&&state.chatroomId!==kickChatroomId)kickChatroomId=state.chatroomId;
    if(state.liveKnown&&state.viewerCount!==null){
      const src=state.viewerSource||'Kick browser realtime';
      bridgeViewers('kick',state.viewerCount,src);
      const now=Date.now();
      if(src!==kickViewerDiagnosticSource||now-kickViewerDiagnosticAt>=60000){
        console.log('[KICK VIEWERS SITE]',JSON.stringify({count:state.viewerCount,source:src}));
        kickViewerDiagnosticAt=now;kickViewerDiagnosticSource=src;
      }
    }
    handleKickFollowerCount(state.followerCount);
  }catch{}finally{kickPagePollBusy=false}
}
function connectKickPusher(channel,chatroomId,channelId=0){
  return new Promise((resolve,reject)=>{
    const url=kickBrowserPusherUrl;
    if(!url) return reject(Error('Kick no publicó una clave Pusher actual; usando el WebSocket del navegador.'));
    const ws=new WebSocket(url,{headers:{Origin:'https://kick.com','User-Agent':'Mozilla/5.0'}});kickSocket=ws;let settled=false;
    const fail=e=>{if(!settled){settled=true;reject(e instanceof Error?e:Error(String(e)))}};
    const subscribeAfterHandshake=()=>{
      // Pusher requires connection_established BEFORE sending subscriptions.
      for(const ch of [`chatrooms.${chatroomId}.v2`,`chatrooms.${chatroomId}`,`chatroom_${chatroomId}`,...(Number(channelId)>0?[`channel.${channelId}`,`channel_${channelId}`,`predictions-channel-${channelId}`]:[])]){
        try{ws.send(JSON.stringify({event:'pusher:subscribe',data:{auth:'',channel:ch}}))}catch{}
      }
    };
    ws.on('message',buf=>{
      let ev;try{ev=JSON.parse(String(buf))}catch{return}
      if(ev.event==='pusher:connection_established'){subscribeAfterHandshake();return}
      if(ev.event==='pusher_internal:subscription_succeeded'){
        if(/^chatrooms\.[0-9]+(?:\.v2)?$/.test(String(ev.channel||''))){
          kickPusherReady=true;kickRealtimeLastError='';
          if(!settled){settled=true;resolve(true)}
        }
        return
      }
      if(ev.event==='pusher:error'){const d=kickEventData(ev);if(!settled)fail(Error(`Kick realtime rechazó la suscripción${d?.message?': '+d.message:''}`));return}
      handleKickPusherEvent(ev)
    });
    ws.on('error',fail);
    ws.on('close',()=>{if(kickSocket===ws){kickSocket=null;kickPusherReady=false}if(kickConnected&&currentKickChannel===channel&&!kickBrowserChatReady){kickConnected=false;bridgeStatus('kick',false,'Kick · chat realtime desconectado',channel,{lastError:'Se cerró el WebSocket Pusher'});return}if(kickConnected&&currentKickChannel===channel){broadcastPlatform('kick',{type:'status',message:'Kick perdió el realtime. Reconectando automáticamente...'});kickReconnectTimer=setTimeout(async()=>{try{const state=await resolveKickPageState(channel,{keepBrowser:true});const id=state.chatroomId||kickChatroomId;if(!id)throw Error('Sin chatroom ID');kickChatroomId=id;await connectKickPusher(channel,id,state.channelId||0);broadcastPlatform('kick',{type:'connected',username:channel,message:`Kick reconectado: ${channel}.`})}catch{}},3000)}});
    setTimeout(()=>fail(Error('Kick no confirmó la suscripción al chat.')),12000);
  });
}
async function launchKickChatReader(channel){
  const state=await resolveKickPageState(channel,{keepBrowser:true});
  kickChatroomId=Number(state.chatroomId)||kickChatroomId||0;
  if(!kickChatroomId&&!kickBrowserChatReady){
    await new Promise(resolve=>setTimeout(resolve,5500));
    if(!kickChatroomId&&!kickBrowserChatReady)
      throw Error('Kick no entregó el chatroom ID y no confirmó el WebSocket. El inicio de sesión está bien, pero el chat no está conectado.');
  }
  if(state.liveKnown&&state.viewerCount!==null)bridgeViewers('kick',state.viewerCount,state.viewerSource||'Kick browser realtime');
  handleKickFollowerCount(state.followerCount);
  if(kickPagePollTimer)clearInterval(kickPagePollTimer);
  kickPagePollTimer=setInterval(()=>pollKickPageState(channel),10000);
  // Primario: Pusher directo cuando tenemos chatroom ID. Respaldo: los frames de la
  // propia página ya están siendo observados por Playwright aunque Pusher directo falle.
  if(kickChatroomId){
    try{await connectKickPusher(channel,kickChatroomId,state.channelId||0)}catch(e){
      kickRealtimeLastError=String(e?.message||e);
      console.warn('[KICK realtime directo]',kickRealtimeLastError,'· verificando lector del navegador');
    }
  }
  if(!kickPusherReady&&!kickBrowserChatReady)
    throw Error('Kick no confirmó una suscripción al chat. '+(kickRealtimeLastError||'Se reintentará la conexión.'));
  return true;
}

async function connectKick(input) {
  const channel=kickChannelFromUrl(input);
  await disconnectKick();
  currentKickChannel=channel;
  broadcastPlatform('kick',{type:'status',message:`Conectando automáticamente al chat de Kick: ${channel}...`});

  fetch(`${MAIN_ORIGIN}/api/kick/config`,{
    method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify({slug:channel})
  }).catch(()=>{});

  // En Railway usamos un modo híbrido: webhook oficial + navegador/Pusher como
  // respaldo. Así el chat puede seguir llegando aunque Kick tarde en habilitar webhooks.
  if(CLOUD_MODE){
    let realtime=false;
    try{await launchKickChatReader(channel);realtime=true}
    catch(e){kickRealtimeLastError=String(e?.message||e);console.warn('[KICK CLOUD REALTIME]',kickRealtimeLastError)}
    kickConnected=realtime;
    broadcastPlatform('kick',{
      type:realtime?'connected':'error',username:channel,
      message:realtime
        ?`Kick conectado: ${channel}. Chat realtime confirmado; los webhooks se validan por separado.`
        :`Kick ${channel}: el lector de chat no consiguió conectarse. ${kickRealtimeLastError}`
    });
    bridgeStatus('kick',realtime,realtime?`${channel} · chat realtime confirmado`:`${channel} · lector sin conexión`,channel,{source:realtime?'kick-realtime':'kick-retry',lastError:realtime?'':kickRealtimeLastError});
    return true;
  }

  await launchKickChatReader(channel);
  kickConnected=true;
  broadcastPlatform('kick',{
    type:'connected',username:channel,
    message:`Kick conectado automáticamente: ${channel}. Chat y contador activos en segundo plano.`
  });
  bridgeStatus('kick',true,`${channel} · chat realtime confirmado`,channel,{source:kickPusherReady?'pusher':'kick-browser'});
  return true;
}

// =====================================
// TIMEOUT
// =====================================

function timeout(
  promise,
  ms,
  message
) {
  let timer;

  return Promise
    .race([
      promise,

      new Promise(
        (_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Error(message)
              ),
            ms
          );
        }
      )
    ])
    .finally(
      () =>
        clearTimeout(timer)
    );
}

// =====================================
// DESCONECTAR TIKTOK
// =====================================

async function disconnectTikTok() {
  stopTikTokRealtimeMonitor();
  if(tiktokViewerPollTimer){clearInterval(tiktokViewerPollTimer);tiktokViewerPollTimer=null;}
  tiktokViewerLastSignalAt=0;tiktokViewerLastPositiveAt=0;
  tiktokViewerPollFailures=0;tiktokViewerNextPollAt=0;tiktokConnectionReady=false;
  if (tiktokConn) {
    // Invalida antes de cerrar para que un cierre solicitado no programe otra conexión.
    const old=tiktokConn;tiktokConn=null;currentTikTokUser='';
    try{await old.disconnect()}catch{}
    tiktokConnectionLog('disconnect-requested');

    tiktokUsers.clear();

    broadcastPlatform(
      'tiktok',
      {
        type:
          'disconnected',

        message:
          'La conexión con TikTok se cerró.'
      }
    );
  }
}

// =====================================
// DESCONECTAR TWITCH
// =====================================

async function disconnectTwitch() {
  twitchMetaCache.clear();
  if (twitchClient) {
    try {
      await twitchClient.disconnect();
    } catch {}

    twitchClient = null;
    currentTwitchChannel = '';

    twitchUsers.clear();

    broadcastPlatform(
      'twitch',
      {
        type:
          'disconnected',

        message:
          'La conexión con Twitch se cerró.'
      }
    );
  }
}


// YouTube: horizontal y vertical son emisiones independientes con lectores propios.
const youtubeReaders=new Map();
const youtubeViewers=new Map();
const youtubeViewerReadAt=new Map();
const youtubeReaderHealth=new Map();
let youtubeViewerTimer=null,youtubeDiscoveryBusy=false,youtubeDiscoveryLastError='';
function youtubeActiveReaders(){return [...youtubeReaders.values()].filter(r=>r.running)}
function publishYoutubeViewers(){
 const active=[...youtubeReaders.keys()];
 if(!active.length){bridgeViewers('youtube',0);return}
 // Si la API no publica concurrentViewers para alguna emisión, conservar
 // la última cifra conocida; no interpretar la ausencia como 0 espectadores.
 // Last good YouTube figures expire; failed reads must not refresh them forever.
 const known=active.filter(id=>Number.isFinite(youtubeViewers.get(id))&&Date.now()-Number(youtubeViewerReadAt.get(id)||0)<90000);
 if(!known.length){bridgeViewers('youtube',null,'YouTube LIVE · contador no disponible ('+active.length+' emisiones)');return}
 bridgeViewers('youtube',known.reduce((total,id)=>total+youtubeViewers.get(id),0),'YouTube LIVE '+known.length+'/'+active.length+' contadores disponibles');
}
function youtubeStatus(label='YouTube LIVE conectado'){
 const active=youtubeActiveReaders().length;
 const healthy=[...youtubeReaderHealth.values()].filter(Boolean).length;
 const title=active>1?'YouTube: '+healthy+'/'+active+' transmisiones con chat conectado':label;
 bridgeStatus('youtube',healthy>0,title,active+' LIVE',{liveCount:active,liveConnected:healthy,videoIds:[...youtubeReaders.keys()]});
}
async function connectYouTube(input){
 const videoId=youtubeVideoId(input);
 if(!videoId)throw Error('URL YouTube LIVE inválida.');
 const existing=youtubeReaders.get(videoId);
 if(existing?.running)return {videoId,chatId:existing.chatId};
 const reader=new YouTubeLiveReader({
  // Obtiene un token temporal solo mediante el puente local autenticado.
  // Nunca se entrega al navegador, a OBS ni a extensiones de terceros.
  getStreamToken:async()=>{
   const u=new URL(MAIN_ORIGIN+'/api/internal/youtube/data');
   u.searchParams.set('resource','session');
   const response=await fetch(u,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:AbortSignal.timeout(12000)});
   const data=await response.json().catch(()=>({}));
   if(!response.ok||!data.accessToken)throw Error('YouTube OAuth: '+String(data.error||response.status));
   return data.accessToken;
  },
  // Usa el OAuth real del GREÑA ID; la clave Google nunca sale al navegador.
  requestProxy:async(resource,params)=>{
   const u=new URL(MAIN_ORIGIN+'/api/internal/youtube/data');
   u.searchParams.set('resource',resource);
   for(const [k,v] of Object.entries(params||{}))if(v!==undefined&&v!==null&&v!=='')u.searchParams.set(k,String(v));
   const response=await fetch(u,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:AbortSignal.timeout(14000)});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw Error('YouTube '+response.status+': '+String(data.error||'Error al leer chat o espectadores'));
   return data;
  },
  onMessage:m=>{
   if(m.kind==='chat'){
    broadcastPlatform('youtube',{type:'chat',videoId,user:m.user,nickname:m.nickname,userId:m.userId,text:m.message,avatar:m.avatar,isModerator:m.isModerator,isBroadcaster:m.isOwner,isSubscriber:m.isMember,messageId:m.id});
    return;
   }
   const event=m.event||'gift',kind=String(m.kind||'');
   // No confundir los dos LIVE, ni duplicar un pago durante una reconexión.
   // Los combos Jewels reutilizan el mismo ID: el contador acumulado diferencia incrementos.
   const comboRevision=kind==='jewelgift'?':'+Math.max(1,Number(m.giftDetails?.comboCount)||1):'';
   const stableId=m.id?'youtube:'+videoId+':'+m.id+comboRevision:bridgeMessageId('youtube-'+kind);
   const labels={superchat:'Super Chat',supersticker:'Super Sticker',membership:'Nueva membresía',membermilestone:'Hito de membresía',membershipgift:'Membresías regaladas',membershipreceived:'Membresía recibida',jewelgift:'Regalo Jewels'};
   const giftName=String(m.giftName||labels[kind]||'Evento YouTube');
   const amountText=String(m.displayAmount||'').trim();
   const detail=kind==='superchat'||kind==='supersticker'
    ?'envió '+(labels[kind]||giftName)+(amountText?' · '+amountText:'')
    :kind==='membershipgift'?'regaló '+Math.max(1,Number(m.count)||1)+' membresías'
    :kind==='membermilestone'?'celebró '+Math.max(1,Number(m.months)||1)+' meses de membresía'
    :kind==='membershipreceived'?'recibió una membresía de regalo'
    :kind==='membership'?(m.isUpgrade?'mejoró su membresía':'se convirtió en miembro')
    :kind==='jewelgift'?'envió '+giftName+' ×'+Math.max(1,Number(m.count)||1)
    :'envió un evento YouTube';
   const details={videoId,event,eventKind:kind,giftKind:kind,giftName,action:detail,
    user:m.user,nickname:m.nickname,avatar:m.avatar,text:m.message||'',message:m.message||'',
    amount:Number(m.amount)||0,currency:m.currency||'',displayAmount:amountText,
    count:Math.max(1,Number(m.count)||1),months:Number(m.months)||0,
    membershipLevel:m.membershipLevel||'',isUpgrade:!!m.isUpgrade,tier:Number(m.tier)||0,
    messageId:m.id,bridgeEventId:stableId};
   // El comentario escrito dentro de un Super Chat o un hito también es chat;
   // la alerta económica continúa siendo un evento separado con el mismo ID real.
   if(m.message&&(kind==='superchat'||kind==='membermilestone')){
    broadcastPlatform('youtube',{type:'chat',videoId,user:m.user,nickname:m.nickname,userId:m.userId,
     text:m.message,avatar:m.avatar,isModerator:m.isModerator,isBroadcaster:m.isOwner,isSubscriber:m.isMember,
     messageId:m.id,isPaid:kind==='superchat',paidKind:kind,displayAmount:amountText});
   }
   broadcastPlatform('youtube',{type:'event',...details});
   sendToAlerts('/api/internal/event',{platform:'youtube',...details},{reliable:true});
  },
  onStatus:st=>{
   youtubeReaderHealth.set(videoId,!!st.connected);
   const waiting=!!st.waiting;
   const label=st.connected?'YouTube LIVE conectado':waiting?(st.error||'YouTube: esperando inicio desde OBS'):(st.error||'Reconectando YouTube');
   broadcastPlatform('youtube',{type:st.connected||waiting?'status':'error',videoId,message:label});
   youtubeStatus(label);
  },
  onViewers:n=>{
   if(n!==null&&Number.isFinite(n)&&n>=0){youtubeViewers.set(videoId,n);youtubeViewerReadAt.set(videoId,Date.now());}
   // También notificar la primera lectura fallida: un 0 inicial no es
   // evidencia de cero espectadores si la API aún no publicó el dato.
   publishYoutubeViewers();
  }
 });
 youtubeReaders.set(videoId,reader);
 try{
  const result=await reader.start(input);
  if(!youtubeViewerTimer){
   youtubeViewerTimer=setInterval(()=>Promise.allSettled(youtubeActiveReaders().map(r=>r.refreshViewers())),30000);
   youtubeViewerTimer.unref?.();
  }
  void reader.refreshViewers();
  youtubeStatus();
  return result;
 }catch(e){
  youtubeReaders.delete(videoId);youtubeViewers.delete(videoId);youtubeViewerReadAt.delete(videoId);youtubeReaderHealth.delete(videoId);
  publishYoutubeViewers();youtubeStatus('YouTube desconectado');
  throw e;
 }
}
async function disconnectYouTube(videoId=''){
 if(videoId){
  const reader=youtubeReaders.get(videoId);
  if(reader)await reader.stop();
  youtubeReaders.delete(videoId);youtubeViewers.delete(videoId);youtubeViewerReadAt.delete(videoId);youtubeReaderHealth.delete(videoId);
 }else{
  await Promise.allSettled([...youtubeReaders.values()].map(r=>r.stop()));
  youtubeReaders.clear();youtubeViewers.clear();youtubeViewerReadAt.clear();youtubeReaderHealth.clear();
 }
 if(!youtubeReaders.size&&youtubeViewerTimer){clearInterval(youtubeViewerTimer);youtubeViewerTimer=null}
 publishYoutubeViewers();
 youtubeStatus(youtubeReaders.size?'YouTube LIVE conectado':'YouTube desconectado');
}
async function autoConnectYouTube(){
 if(!connectionPrefs.autoConnect||youtubeDiscoveryBusy)return;
 youtubeDiscoveryBusy=true;
 try{
  const response=await fetch(MAIN_ORIGIN+'/api/internal/youtube/live',{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:AbortSignal.timeout(9000)});
  const result=await response.json();
  if(!result.ok){
   const reason=String(result.error||'Error detectando YouTube');
   if(reason!==youtubeDiscoveryLastError){broadcastPlatform('youtube',{type:'error',message:reason});console.warn('[YouTube DISCOVERY]',reason)}
   youtubeDiscoveryLastError=reason;return;
  }
  youtubeDiscoveryLastError='';
  const activeIds=new Set((result.lives||((result.live&&result.videoId)?[{videoId:result.videoId}]:[])).map(x=>String(x.videoId||'')).filter(Boolean));
  for(const id of activeIds){
   if(youtubeReaders.get(id)?.running)continue;
   const target='https://www.youtube.com/watch?v='+id;
   try{await connectYouTube(target)}catch(e){broadcastPlatform('youtube',{type:'error',videoId:id,message:String(e.message||e)})}
  }
  for(const id of [...youtubeReaders.keys()])if(!activeIds.has(id))await disconnectYouTube(id);
  if(activeIds.size){
   connectionPrefs.youtubeUrl='https://www.youtube.com/watch?v='+[...activeIds][0];
   connectionPrefs.youtubeEnabled=true;await saveConnectionPrefs();
  }else if(result.linked){
   bridgeStatus('youtube',false,'Canal vinculado · esperando transmisión en vivo',result.channel||'');
  }
 }catch(e){console.warn('[YouTube DISCOVERY]',String(e.message||e))}
 finally{youtubeDiscoveryBusy=false}
}

// Starvios retirado: compatibilidad con referencias heredadas, sin lector ni conexiones de red.
const starviosReader={running:false,connected:false,channel:'',disconnect:async()=>{},getDiagnostics:()=>({retired:true})};
async function connectStarvios(){return;}
async function disconnectStarvios(){return;}
async function autoConnectStarvios(){return;}

// =====================================
// DESCONECTAR TODO
// =====================================

async function disconnectAll() {
  await disconnectStarvios();
  await disconnectYouTube();
  await disconnectTikTok();
  await disconnectTwitch();
  await disconnectKick();
}

// =====================================
// CONECTAR TIKTOK
// =====================================

async function connectTikTok(input,{automatic=false}={}) {
  const username=usernameFromTikTokUrl(input);
  if(!username)throw Error('Pon el enlace o usuario de TikTok.');
  if(automatic&&Date.now()<tiktokRetry.nextAt)return false;
  if (Date.now() < tiktokRateLimitUntil) {
    const message = `TikTok temporalmente limitado · reintento en ${tiktokRateLimitLabel()}`;
    broadcastPlatform('tiktok',{type:'error',message});
    bridgeStatus('tiktok',false,`@${username} · ${message}`,username,{source:'euler-rate-limit'});
    return false;
  }

  await disconnectTikTok();
  if(!automatic){tiktokRetry.nextAt=0;tiktokRetry.failures=0;tiktokRetry.kind='';}
  tiktokRetry.lastAt=Date.now();tiktokRetry.lastOutcome='connecting';
  tiktokConnectionLog('connect-attempt',{mode:automatic?'automatic':'manual',username});
  currentTikTokUser =
    username;

  broadcastPlatform(
    'tiktok',
    {
      type:
        'status',

      message:
        `Comprobando @${username}...`
    }
  );

  const connection =
    new TikTokLiveConnection(
      username,
      {
        signApiKey:
          EULERSTREAM_API_KEY || undefined,

        fetchRoomInfoOnConnect:
          true,

        processInitialData:
          true,

        // Evita la lista premium de regalos. El evento LIVE actual ya trae gift/giftDetails
        // con nombre, costo e imagen en muchos regalos y GREÑA usa esos datos directamente.
        enableExtendedGiftInfo:
          false
      }
    );

  tiktokConn =
    connection;
  tiktokChatStats.sessionReceived=0;tiktokChatStats.sessionForwarded=0;tiktokChatStats.sessionEmpty=0;tiktokChatStats.sessionMuted=0;
  let likeTotal = 0;
  let lastLikeMilestone = 0;
  const recentFollows=new Map();
  const emitFollow=(data,source='follow')=>{
    const id=ttUserId(data),display=ttWho(data),followUser=ttUser(data);
    if(!id&&!display)return false;
    const key=String(id||display).trim().toLowerCase();
    const now=Date.now(),prev=recentFollows.get(key)||0;
    if(now-prev<7000)return false;
    recentFollows.set(key,now);
    for(const [k,t] of recentFollows)if(now-t>60000)recentFollows.delete(k);
    const username=firstString(followUser.uniqueId,followUser.unique_id,followUser.username,
      data?.uniqueId,data?.unique_id,data?.data?.user?.uniqueId,data?.data?.user?.unique_id,id);
    const rawUserId=firstString(followUser.id,followUser.userId,followUser.user_id,
      data?.userId,data?.user_id,data?.data?.user?.id,data?.data?.userId);
    if(username||rawUserId){
      const key=String(username||'').replace(/^@/,'').toLowerCase();
      const oldUser=(key&&tiktokUsers.get(key))||(rawUserId&&tiktokUsers.get('id:'+rawUserId))||{};
      const cached={...oldUser,username:username||oldUser.username||'',nickname:firstString(followUser.nickname,followUser.nickName,data?.nickname,display),isFollower:true,lastSeen:now};
      if(key)tiktokUsers.set(key,cached);
      if(rawUserId)tiktokUsers.set('id:'+rawUserId,cached);
      if(username)broadcastPlatform('tiktok',{type:'follower-update',user:username,isFollower:true});
    }
    bridgeAlert('TikTok','follow',display||username||'Usuario','te siguió',{avatar:ttAvatar(data),tiktokSource:source,userId:id||''});
    return true;
  };

  // =================================
  // COMENTARIOS
  // =================================

  // Every official CHAT event is delivered immediately. If the connector decodes
  // a TikTok chat but skips named dispatch, rescue that event on the next tick.
  // Repeated identical messages remain valid: only provider message IDs are deduped.
  const receiveTikTokComment = (data,source='named') => {
      if(tiktokConn!==connection)return;
      try {
      tiktokChatStats.received++;tiktokChatStats.sessionReceived++;tiktokChatStats.lastReceivedAt=Date.now();
      if(source==='decoded')tiktokChatStats.decodedRecovered++;
      const chat =
        extractTikTokChat(
          data
        );

      if (
        chat.user &&
        chat.user !== 'Usuario'
      ) {
        const userKey=String(chat.user||'').replace(/^@/,'').toLowerCase();
        const idKey=chat.userId?'id:'+String(chat.userId):'';
        const oldByUsername=userKey?tiktokUsers.get(userKey):null;
        const oldById=idKey?tiktokUsers.get(idKey):null;
        const oldUser=oldByUsername||oldById||null;

        // Una señal positiva ya observada para esta identidad no debe ser borrada
        // por un flag negativo genérico/obsoleto de otro paquete de TikTok.
        if(oldByUsername?.isFollower===true||oldById?.isFollower===true){
          chat.isFollower=true;
        }else if(chat.isFollower===null&&typeof oldUser?.isFollower==='boolean'){
          chat.isFollower=oldUser.isFollower;
        }
        const cachedUser={
          ...(oldUser || {}),
          username:chat.user,
          nickname:chat.nickname,
          isFollower:chat.isFollower,
          isSubscriber:chat.isSubscriber,
          lastSeen:Date.now()
        };
        if(userKey)tiktokUsers.set(userKey,cachedUser);
        if(idKey)tiktokUsers.set(idKey,cachedUser);
      }

      if(chat.user==='Usuario')tiktokChatStats.unidentified++;
      if(!chat.text){
        tiktokChatStats.empty++;tiktokChatStats.sessionEmpty++;
        // Sin cuerpo: guardar solamente el tipo de estructura, nunca los datos del espectador.
        if(tiktokChatStats.empty<=3||tiktokChatStats.empty%50===0)console.warn('[GREÑA TikTok] comentario sin texto reconocido', {total:tiktokChatStats.empty});
        return false;
      }
      if(isLocallyMuted('tiktok',chat.user||chat.nickname)){
        tiktokChatStats.muted++;tiktokChatStats.sessionMuted++;
        return true; // Silenciamiento solicitado explícitamente por el creador.
      }
      // No registrar texto/nombres del público. Confirmar volumen sin filtrar información sensible.
      tiktokChatStats.forwarded++;tiktokChatStats.sessionForwarded++;
      tiktokChatStats.lastForwardedAt=Date.now();
      if(tiktokChatStats.forwarded%100===0)tiktokConnectionLog('chat-summary',{received:tiktokChatStats.received,forwarded:tiktokChatStats.forwarded,empty:tiktokChatStats.empty,muted:tiktokChatStats.muted,unidentified:tiktokChatStats.unidentified,errors:tiktokChatStats.errors,socketFailures:tiktokChatStats.socketFailures});

      broadcastPlatform(
        'tiktok',
        {
          type:
            'chat',

          user:
            chat.user,

          nickname:
            chat.nickname,

          text:
            chat.text,

          avatar:
            chat.avatar,

          userId:
            chat.userId,

          messageId:
            chat.messageId,

          broadcaster:
            currentTikTokUser,

          isFollower:
            chat.isFollower,

          isSubscriber:
            chat.isSubscriber,

          isModerator:
            chat.isModerator,

          isBroadcaster:
            chat.isBroadcaster || String(chat.user||'').replace(/^@/,'').toLowerCase()===String(currentTikTokUser||'').replace(/^@/,'').toLowerCase()
        }
      );
      return true;
      } catch(error) {
        // Un evento malformado no debe romper la conexión ni interrumpir a otros usuarios.
        tiktokChatStats.errors++;
        logChatFault('TikTok chat decode',error);
        return false;
      }
  };
  const tiktokCommentRouter=createRealtimeTikTokChatRouter({
    deliver:receiveTikTokComment,
    getId:data=>extractTikTokChat(data).messageId,
    signature:data=>{const c=extractTikTokChat(data);return c.text?`${c.user}|${c.text}`:''}
  });
  connection.on(WebcastEvent.CHAT,data=>tiktokCommentRouter.onNamed(data));
  connection.on(ControlEvent.DECODED_DATA,(method,decoded)=>tiktokCommentRouter.onDecoded(method,decoded));
  connection.on(ControlEvent.WEBSOCKET_DATA,()=>{
    if(tiktokConn!==connection)return;
    tiktokLastFrameAt=Date.now();
    tiktokRealtimeWatchdog?.markHealthy();
  });
  connection.on(ControlEvent.WEBSOCKET_CONNECTED,socket=>{
    if(tiktokConn!==connection)return;
    stopTikTokRealtimeMonitor();
    const watchdog=createRealtimeSocketWatchdog({
      socket,
      active:()=>tiktokConn===connection,
      stale:reason=>{
        if(tiktokConn!==connection)return;
        tiktokTransportRestarts++;
        tiktokConnectionLog('transport-stalled',{username,reason,watchdogRestarts:tiktokTransportRestarts});
        broadcastPlatform('tiktok',{type:'error',message:'TikTok dejó de responder; reconectando el chat para no perder mensajes nuevos.'});
        // A dead socket can stay flagged as connected. Force its regular
        // disconnected path, which applies backoff and connects again.
        try{socket.terminate()}catch{Promise.resolve(connection.disconnect()).catch(()=>{})}
      }
    });
    tiktokRealtimeWatchdog=watchdog;
    socket.on('pong',()=>{if(tiktokConn===connection)watchdog.markHealthy()});
    tiktokRealtimeTimer=setInterval(()=>watchdog.tick(),15000);
    tiktokRealtimeTimer.unref?.();
  });

    // =================================
  // ALERTAS REALES + VIEWERS (MISMA CONEXIÓN DEL CHAT)
  // =================================
  const tiktokViewerCount = (data,{roomUser=false}={}) => {
    // Nunca usar totalUser/memberCount como viewers: en varios payloads son acumulados y
    // causaban el salto falso a cientos de personas antes de volver al valor real.
    const values=[
      data?.viewerCount,data?.viewer_count,data?.userCount,data?.user_count,
      data?.stats?.viewerCount,data?.stats?.viewer_count,data?.stats?.userCount,data?.stats?.user_count,
      data?.roomInfo?.viewerCount,data?.roomInfo?.viewer_count,data?.roomInfo?.userCount,data?.roomInfo?.user_count,
      data?.roomInfo?.data?.viewerCount,data?.roomInfo?.data?.viewer_count,data?.roomInfo?.data?.userCount,data?.roomInfo?.data?.user_count,
      data?.data?.viewerCount,data?.data?.viewer_count,data?.data?.userCount,data?.data?.user_count,
      data?.data?.stats?.viewerCount,data?.data?.stats?.viewer_count,data?.data?.stats?.userCount,data?.data?.stats?.user_count,
      data?.data?.room?.viewerCount,data?.data?.room?.viewer_count,data?.data?.room?.userCount,data?.data?.room?.user_count,
      data?.liveRoomStats?.viewerCount,data?.liveRoomStats?.viewer_count,data?.liveRoomStats?.userCount,data?.liveRoomStats?.user_count,
      data?.live_room_stats?.viewerCount,data?.live_room_stats?.viewer_count,data?.live_room_stats?.userCount,data?.live_room_stats?.user_count,
      data?.data?.liveRoomStats?.viewerCount,data?.data?.liveRoomStats?.viewer_count,data?.data?.liveRoomStats?.userCount,data?.data?.liveRoomStats?.user_count,
      data?.data?.live_room_stats?.viewerCount,data?.data?.live_room_stats?.viewer_count,data?.data?.live_room_stats?.userCount,data?.data?.live_room_stats?.user_count,
      ...(roomUser?[data?.total]:[])
    ];
    let sawExplicitZero=false;
    for(const value of values){
      if(value===null||value===undefined||value===''||typeof value==='boolean')continue;
      const n=Number(value);if(!Number.isFinite(n)||n<0)continue;
      if(n>0)return Math.trunc(n);
      if(n===0)sawExplicitZero=true;
    }
    return sawExplicitZero?0:null;
  };
  const pollTikTokViewers=async(source='TikTok room/info bridge')=>{
    if(tiktokConn!==connection||tiktokViewerPollBusy||Date.now()<tiktokViewerNextPollAt)return false;
    tiktokViewerPollBusy=true;tiktokViewerNextPollAt=Date.now()+25000;
    try{
      const info=await timeout(connection.fetchRoomInfo(),8000,'TikTok room/info tardó demasiado.');
      if(tiktokConn!==connection)return false;
      const count=tiktokViewerCount(info);
      if(count===null)throw Error('room/info sin espectadores');
      tiktokViewerPollFailures=0;tiktokViewerLastSignalAt=Date.now();
      if(count>0)tiktokViewerLastPositiveAt=tiktokViewerLastSignalAt;
      bridgeViewers('tiktok',count,source);return true;
    }catch(error){
      tiktokViewerPollFailures=Math.min(6,tiktokViewerPollFailures+1);
      tiktokViewerNextPollAt=Date.now()+Math.min(180000,25000*Math.pow(2,Math.min(3,tiktokViewerPollFailures)));
      if(tiktokViewerPollFailures===1||tiktokViewerPollFailures===3)
        tiktokConnectionLog('viewer-fallback-failed',{consecutive:tiktokViewerPollFailures,kind:tiktokFailureKind(error)});
      return false;
    }finally{tiktokViewerPollBusy=false}
  };
  // Los eventos MEMBER permiten estimar presencia, pero no prueban cuánto tiempo real
  // permanece cada espectador: TikTok no comunica salidas individuales fiables.
  if(WebcastEvent.MEMBER)connection.on(WebcastEvent.MEMBER,data=>{
    if(tiktokConn!==connection)return;
    const username=firstString(data?.user?.uniqueId,data?.user?.unique_id,data?.uniqueId,data?.data?.user?.uniqueId);
    const nickname=firstString(data?.user?.nickname,data?.nickname,data?.data?.user?.nickname,username);
    // MEMBER también puede transportar followRole/followInfo. Guardarlo permite
    // clasificar el chat aunque el evento CHAT posterior omita esos campos.
    cacheTikTokFollowerIdentity(data);
    if(username)broadcastPlatform('tiktok',{type:'join',user:username,nickname,userId:ttUserId(data),avatar:ttAvatar(data)});
  });
  if (WebcastEvent.ROOM_USER) connection.on(WebcastEvent.ROOM_USER, data => {
    if(tiktokConn!==connection)return;
    const count=tiktokViewerCount(data,{roomUser:true});
    if(count!==null){tiktokViewerLastSignalAt=Date.now();if(count>0)tiktokViewerLastPositiveAt=tiktokViewerLastSignalAt;tiktokViewerPollFailures=0;bridgeViewers('tiktok',count,'TikTok ROOM_USER bridge')}
  });
  // No usamos MEMBER/memberCount para viewers: puede ser acumulado y generar picos falsos.
  if (WebcastEvent.GIFT) connection.on(WebcastEvent.GIFT, data => {
    if ((data?.giftType ?? data?.giftDetails?.giftType ?? data?.gift?.type) === 1 && !data?.repeatEnd) return;
    const gift=ttGiftData(data,connection);
    const action=`envió ${gift.giftName}${gift.count>1?' × '+gift.count:''}${gift.totalDiamonds>0?' · '+gift.totalDiamonds.toLocaleString('es-DO')+' diamantes':''}`;
    bridgeAlert('TikTok','gift',ttWho(data),action,{avatar:ttAvatar(data),...gift,username:firstString(data?.user?.uniqueId,data?.user?.unique_id,data?.uniqueId,data?.data?.user?.uniqueId),userId:ttUserId(data),diamondCount:gift.unitDiamonds,giftKind:'tiktok-gift',eventId:String(data?.msgId||data?.common?.msgId||data?.id||'')});
  });
  const ttSubEvent=WebcastEvent.SUB_NOTIFY||'subNotify';
  connection.on(ttSubEvent, data => {
    bridgeAlert('TikTok','sub',ttWho(data),'se suscribió',{avatar:ttAvatar(data),months:Number(data?.subMonth||0)||undefined,tiktokSource:'subNotify',eventId:String(data?.msgId||data?.common?.msgId||data?.id||'')});
  });
  if (WebcastEvent.SHARE) connection.on(WebcastEvent.SHARE, data => {
    bridgeAlert('TikTok','share',ttWho(data),'compartió el LIVE',{avatar:ttAvatar(data),eventId:String(data?.msgId||data?.common?.msgId||data?.id||'')});
  });
  // TikTok cambia con frecuencia las claves internas del mensaje social. El conector
  // emite FOLLOW cuando reconoce la clave; SOCIAL sirve como respaldo si TikTok cambia
  // esa clave pero el payload aún describe una acción de seguimiento.
  if (WebcastEvent.SOCIAL) connection.on(WebcastEvent.SOCIAL, data => {
    if(ttSocialLooksLikeFollow(data))emitFollow(data,'social-fallback');
  });
  if (WebcastEvent.LIKE) connection.on(WebcastEvent.LIKE, data => {
    const n=Math.max(1,Number(data?.likeCount||1)||1);
    bridgeLoyalty('TikTok','like',ttUserId(data),{nickname:ttWho(data),avatar:ttAvatar(data),amount:n,userId:ttUserId(data)});
    likeTotal+=n;
    const milestone=Math.floor(likeTotal/100)*100;
    if(milestone>=100&&milestone>lastLikeMilestone){
      lastLikeMilestone=milestone;
      bridgeAlert('TikTok','like',ttWho(data),`${milestone.toLocaleString('es-DO')} likes acumulados`,{avatar:ttAvatar(data),likes:milestone});
    }
  });

  // =================================
  // NUEVO FOLLOW
  // =================================

  if (WebcastEvent.FOLLOW) {
    connection.on(WebcastEvent.FOLLOW,data=>emitFollow(data,'follow'));
  }

  // =================================
  // CONECTADO
  // =================================

  connection.on(
    ControlEvent.CONNECTED,
    data => {
      if(tiktokConn!==connection)return;
      tiktokConnectionReady=true;tiktokResetRetry();
      tiktokConnectionLog('connected',{username});
      bridgeStatus('tiktok',true,`@${username} · LIVE conectado`,username,{roomId:String(data?.roomId||connection.roomId||'')});
      broadcastPlatform(
        'tiktok',
        {
          type:
            'connected',

          username,

          roomId:
            data?.roomId ||
            connection.roomId ||
            '',

          message:
            `Conectado al LIVE de @${username}`
        }
      );
    }
  );

  // =================================
  // LIVE TERMINÓ
  // =================================

  connection.on(
    WebcastEvent.STREAM_END,
    () => {
      if(tiktokConn!==connection)return;
      stopTikTokRealtimeMonitor();
      if(tiktokViewerPollTimer){clearInterval(tiktokViewerPollTimer);tiktokViewerPollTimer=null;}tiktokViewerLastSignalAt=0;tiktokViewerLastPositiveAt=0;tiktokConn=null;currentTikTokUser='';tiktokConnectionReady=false;
      tiktokConnectionLog('stream-ended',{username});tiktokScheduleRetry('ended');
      // Cerrar el WebSocket del LIVE terminado; los eventos posteriores son obsoletos.
      try{Promise.resolve(connection.disconnect()).catch(()=>{})}catch{}
      bridgeViewers('tiktok',0,'TikTok STREAM_END');
      bridgeStatus('tiktok',false,`@${username} · LIVE terminó`,username,{ended:true});
      broadcastPlatform(
        'tiktok',
        {
          type:
            'ended',

          message:
            'El LIVE de TikTok terminó.'
        }
      );
    }
  );

  // =================================
  // DESCONECTADO
  // =================================

  connection.on(
    ControlEvent.DISCONNECTED,
    () => {
      if(tiktokConn!==connection)return;
      stopTikTokRealtimeMonitor();
      if(tiktokViewerPollTimer){clearInterval(tiktokViewerPollTimer);tiktokViewerPollTimer=null;}tiktokViewerLastSignalAt=0;tiktokViewerLastPositiveAt=0;tiktokConn=null;currentTikTokUser='';
      const wasConnected=tiktokConnectionReady;tiktokConnectionReady=false;
      tiktokConnectionLog('disconnected',{username,wasConnected});
      tiktokScheduleRetry(Date.now()<tiktokRateLimitUntil?'rate-limit':'connection');
      // No forzamos viewers=0 por una desconexión del chat: el contador dedicado de
      // TikTok puede seguir sano. /api/internal/status decide si existe un respaldo activo.
      bridgeStatus('tiktok',false,`@${username} · desconectado`,username);
      broadcastPlatform(
        'tiktok',
        {
          type:
            'disconnected',

          message:
            'La conexión con TikTok se cerró.'
        }
      );
    }
  );

  // =================================
  // ERROR
  // =================================

  connection.on(
    ControlEvent.ERROR,
    error => {
      if(tiktokConn!==connection)return;
      const limitedFor=tiktokRateLimitBackoff(error);
      tiktokConnectionLog('connection-error',{username,kind:tiktokFailureKind(error),rateLimitSeconds:limitedFor?Math.ceil(limitedFor/1000):0});
      broadcastPlatform(
        'tiktok',
        {
          type:
            'error',

          message:
            getError(error)
        }
      );
    }
  );

  // =================================
  // COMPROBAR LIVE
  // =================================

  try {
    // connect() ya obtiene la sala y comprueba el LIVE; no repetir fetchIsLive().
    broadcastPlatform('tiktok',{type:'status',message:'Intentando conectar al LIVE...'});

    // =================================
    // CONECTAR CHAT
    // =================================

    const result =
      await timeout(
        connection.connect(),
        20000,
        'TikTok tardó demasiado en abrir el chat.'
      );
    if(tiktokConn!==connection){try{await connection.disconnect()}catch{}return false}
    if(!tiktokConnectionReady){
      tiktokConnectionReady=true;tiktokResetRetry();
      tiktokConnectionLog('connected',{username,source:'connect-result'});
      bridgeStatus('tiktok',true,`@${username} · LIVE conectado`,username,{roomId:String(connection.roomId||'')});
    }
    broadcastPlatform(
      'tiktok',
      {
        type:
          'connected',

        username,

        roomId:
          result?.roomId ||
          connection.roomId ||
          '',

        message:
          `Conectado al LIVE de @${username}`
      }
    );

    // ROOM_USER puede faltar en algunos LIVE. room/info devuelve data.user_count,
    // así que la misma conexión del chat mantiene el contador vivo como respaldo.
    if(!tiktokViewerLastSignalAt)await pollTikTokViewers('TikTok room/info bridge inicial');
    if(tiktokViewerPollTimer)clearInterval(tiktokViewerPollTimer);
    tiktokViewerPollTimer=setInterval(()=>{
      if(tiktokConn!==connection||!tiktokConnectionReady)return;
      if(tiktokViewerLastSignalAt&&Date.now()-tiktokViewerLastSignalAt<20000)return;
      pollTikTokViewers();
    },5000);
    tiktokViewerPollTimer.unref?.();

  } catch (error) {
    const limitedFor=tiktokRateLimitBackoff(error);
    // Invalida primero; desconectar genera eventos y no debe duplicar los reintentos.
    if(tiktokConn===connection){
      stopTikTokRealtimeMonitor();
      tiktokConn=null;currentTikTokUser='';tiktokConnectionReady=false;
      tiktokViewerLastSignalAt=0;tiktokViewerLastPositiveAt=0;
      if(tiktokViewerPollTimer){clearInterval(tiktokViewerPollTimer);tiktokViewerPollTimer=null;}
      tiktokConnectionLog('connect-failed',{username,kind:tiktokFailureKind(error)});
      tiktokScheduleRetry(limitedFor?'rate-limit':tiktokFailureKind(error));
    }
    try{await connection.disconnect()}catch{}

    const message=limitedFor
      ? `TikTok temporalmente limitado · reintento en ${tiktokRateLimitLabel()}`
      : getError(error);

    if(limitedFor){
      console.warn('[TIKTOK RATE LIMIT]',message);
      bridgeStatus('tiktok',false,`@${username} · ${message}`,username,{source:'euler-rate-limit'});
    }

    broadcastPlatform(
      'tiktok',
      {
        type:
          'error',

        message
      }
    );
  }
}

// =====================================
// CONECTAR TWITCH
// =====================================

async function connectTwitch(input) {
  const channel =
    twitchChannelFromUrl(
      input
    );

  await disconnectTwitch();

  currentTwitchChannel =
    channel;

  // Vincula el contador desde el mismo clic, sin esperar a que IRC termine de entrar.
  // El servidor principal guarda este canal y lo reintenta automáticamente si
  // Twitch todavía no está autorizado o la API tarda en responder.
  sendToAlerts('/api/counter/connect',{platform:'twitch',value:input});

  broadcastPlatform(
    'twitch',
    {
      type:
        'status',

      message:
        `Conectando al canal de Twitch: ${channel}...`
    }
  );

  const client =
    new tmi.Client({
      options: {
        debug:
          false
      },

      channels: [
        channel
      ]
    });

  twitchClient =
    client;

  // =================================
  // MENSAJE DE TWITCH
  // =================================

  client.on(
    'message',
    async (
      channelName,
      tags,
      message,
      self
    ) => {
      // Los mensajes del propio streamer también cuentan para el multichat
      // y para la prioridad de dueño (self=true en clientes autenticados).
      const username =
        firstString(
          tags?.username,
          tags?.['display-name'],
          'Usuario'
        );

      const nickname =
        firstString(
          tags?.['display-name'],
          tags?.username,
          'Usuario'
        );

      const userId=String(tags?.['user-id'] || '');
      // Nunca bloquear la entrega de comentarios por obtener una foto/perfil.
      // La lectura de followers/avatar se completa de fondo para mensajes futuros.
      const cachedMeta=twitchMetaCache.get(userId);
      const meta=cachedMeta?.value||{avatar:'',isFollower:null};
      if(userId&&(!cachedMeta||Date.now()-cachedMeta.at>(cachedMeta.value.isFollower===null?15000:5*60e3))){
        void twitchChatUserMeta(userId).then(fresh=>{
          const key=username.toLowerCase();
          const current=twitchUsers.get(key);
          if(current&&current.userId===userId){
            twitchUsers.set(key,{...current,avatar:fresh.avatar||current.avatar,isFollower:fresh.isFollower});
            if(fresh.avatar)bridgeViewerPresence('twitch','activity',{user:username,userId,nickname,avatar:fresh.avatar});
          }
        }).catch(()=>{});
      }
      const isFollower=meta.isFollower;

      twitchUsers.set(
        username.toLowerCase(),
        {
          username,
          nickname,
          userId,
          avatar:meta.avatar||'',
          isFollower,
          lastSeen:
            Date.now()
        }
      );

      console.log(
        '[TWITCH CHAT]',
        username,
        '|',
        message
      );

      broadcastPlatform(
        'twitch',
        {
          type:
            'chat',

          user:
            username,

          nickname,

          text:
            message,

          avatar:
            meta.avatar||'',

          userId,

          messageId:
            String(tags?.id || ''),

          broadcaster:
            currentTwitchChannel,

          isFollower,
          // Conservar emotes nativos de Twitch con sus posiciones en el texto.
          // Solo se añaden metadatos al mismo mensaje; el chat de voz sigue intacto.
          emotes:Object.entries(tags?.emotes||{}).slice(0,24).flatMap(([id,ranges])=>
            /^\d{1,18}$/.test(id)&&Array.isArray(ranges)
              ?ranges.slice(0,8).map(pair=>{
                const pos=Array.isArray(pair)?pair:String(pair).split('-');
                return {start:Number(pos[0]),end:Number(pos[1]),url:'https://static-cdn.jtvnw.net/emoticons/v2/'+id+'/default/dark/2.0'};
              }):[]
          ).slice(0,32),

          isSubscriber:
            tags?.subscriber === '1' || !!tags?.badges?.subscriber || !!tags?.badges?.founder,

          isModerator:
            tags?.mod === '1' || !!tags?.badges?.moderator || !!tags?.badges?.broadcaster,

          isBroadcaster:
            !!tags?.badges?.broadcaster || String(username||'').toLowerCase()===String(currentTwitchChannel||'').replace(/^#/,'').toLowerCase()
        }
      );
    }
  );

  // =================================
  // ALERTAS DE TWITCH DISPONIBLES POR IRC
  // (subs, regalos, bits y raids; follows siguen por EventSub si autorizas Twitch)
  // =================================
  const twitchTierFromPlan=plan=>({'1000':'Tier 1','2000':'Tier 2','3000':'Tier 3'})[String(plan||'')]||'';
  const recentMassGifts=new Map();
  client.on('subscription',(channelName,username,method,message,userstate)=>{
    const tier=twitchTierFromPlan(method?.plan||userstate?.['msg-param-sub-plan']);
    bridgeAlert('Twitch','sub',userstate?.['display-name']||username,`se suscribió${tier?' · '+tier:''}`,{tier});
  });
  client.on('resub',(channelName,username,months,message,userstate,methods)=>{
    const tier=twitchTierFromPlan(methods?.plan||userstate?.['msg-param-sub-plan']);
    bridgeAlert('Twitch','sub',userstate?.['display-name']||username,`se resuscribió · ${months||1} meses${tier?' · '+tier:''}`,{months:Number(months||1),tier});
  });
  client.on('submysterygift',(channelName,username,numbOfSubs,methods,userstate)=>{
    const tier=twitchTierFromPlan(methods?.plan||userstate?.['msg-param-sub-plan']);
    const who=userstate?.['display-name']||username||'Anónimo',count=Math.max(1,Number(numbOfSubs||1)||1);
    recentMassGifts.set(String(username||who).toLowerCase(),Date.now());
    bridgeAlert('Twitch','gift',who,'',{giftName:tier?`Suscripciones regaladas · ${tier}`:'Suscripciones regaladas',giftKind:'subscription',count,tier});
  });
  client.on('subgift',(channelName,username,streakMonths,recipient,methods,userstate)=>{
    const key=String(username||'').toLowerCase(),massAt=recentMassGifts.get(key)||0;if(Date.now()-massAt<2500)return;
    const tier=twitchTierFromPlan(methods?.plan||userstate?.['msg-param-sub-plan']);
    bridgeAlert('Twitch','gift',userstate?.['display-name']||username||'Anónimo','',{giftName:tier?`Suscripción regalada · ${tier}`:'Suscripción regalada',giftKind:'subscription',count:1,tier,recipient:recipient||''});
  });
  client.on('anonsubmysterygift',(channelName,numbOfSubs,methods,userstate)=>{
    const tier=twitchTierFromPlan(methods?.plan||userstate?.['msg-param-sub-plan']),count=Math.max(1,Number(numbOfSubs||1)||1);
    recentMassGifts.set('__anonymous__',Date.now());
    bridgeAlert('Twitch','gift','Anónimo','',{giftName:tier?`Suscripciones regaladas · ${tier}`:'Suscripciones regaladas',giftKind:'subscription',count,tier,isAnonymous:true});
  });
  client.on('anonsubgift',(channelName,streakMonths,recipient,methods,userstate)=>{
    if(Date.now()-(recentMassGifts.get('__anonymous__')||0)<2500)return;
    const tier=twitchTierFromPlan(methods?.plan||userstate?.['msg-param-sub-plan']);
    bridgeAlert('Twitch','gift','Anónimo','',{giftName:tier?`Suscripción regalada · ${tier}`:'Suscripción regalada',giftKind:'subscription',count:1,tier,recipient:recipient||'',isAnonymous:true});
  });
  client.on('cheer',(channelName,userstate,message)=>{
    bridgeAlert('Twitch','cheer',userstate?.['display-name']||userstate?.username||'Anónimo','',{bits:Number(userstate?.bits||0),giftName:'Bits',giftKind:'bits'});
  });
  client.on('raided',(channelName,username,viewers)=>{
    bridgeAlert('Twitch','raid',username||'Canal',`hizo una raid con ${viewers||0} espectadores`,{viewers:Number(viewers||0)});
  });

  // =================================
  // CONECTADO
  // =================================

  client.on(
    'connected',
    (
      address,
      port
    ) => {
      console.log(
        `[TWITCH] Conectado a ${channel}`
      );
      bridgeStatus('twitch',true,`${channel} · chat conectado`,channel);

      broadcastPlatform(
        'twitch',
        {
          type:
            'connected',

          username:
            channel,

          message:
            `Conectado al canal de Twitch: ${channel}`
        }
      );
    }
  );

  // =================================
  // DESCONECTADO
  // =================================

  client.on(
    'disconnected',
    reason => {
      // tmi.js reconecta automáticamente: conservar la referencia del cliente y el canal
      // para que disconnectTwitch pueda cerrarlo y el evento connected reactive el estado.
      // Un fallo de IRC no significa que el directo terminó. Helix es la fuente
      // del contador; no sobrescribirlo con cero al reconectar el chat.
      bridgeStatus('twitch',false,`${channel} · chat desconectado`,channel);
      broadcastPlatform(
        'twitch',
        {
          type:
            'disconnected',

          message:
            `Twitch se desconectó${
              reason
                ? ': ' + reason
                : '.'
            }`
        }
      );
    }
  );

  // =================================
  // UNIDO AL CANAL
  // =================================

  client.on(
    'join',
    (joinedChannel, username, self) => {
      if(!self&&username)broadcastPlatform('twitch',{type:'join',user:String(username),nickname:String(username)});
      console.log(
        `[TWITCH] Unido a #${String(joinedChannel||'').replace(/^#+/,'')}`
      );
    }
  );
  client.on('part',(channelName,username,self)=>{
    if(!self&&username)broadcastPlatform('twitch',{type:'part',user:String(username),nickname:String(username)});
  });

  // =================================
  // ERROR
  // =================================

  client.on(
    'error',
    error => {
      broadcastPlatform(
        'twitch',
        {
          type:
            'error',

          message:
            getError(error)
        }
      );
    }
  );

  try {
    await timeout(
      client.connect(),
      20000,
      'Twitch tardó demasiado en conectar.'
    );

    broadcastPlatform(
      'twitch',
      {
        type:
          'connected',

        username:
          channel,

        message:
          `Conectado al canal de Twitch: ${channel}`
      }
    );

  } catch (error) {
    try {
      await client.disconnect();
    } catch {}

    if (
      twitchClient === client
    ) {
      twitchClient = null;
      currentTwitchChannel = '';
    }

    broadcastPlatform(
      'twitch',
      {
        type:
          'error',

        message:
          getError(error)
      }
    );
  }
}

// =====================================
// PROXY PARA AVATARES
// =====================================

async function proxyAvatar(rawUrl,response){
  const fail=(code,msg)=>{try{response.writeHead(code,{'content-type':'text/plain; charset=utf-8'});response.end(msg)}catch{}};
  let url;
  try{url=new URL(rawUrl)}catch{return fail(400,'URL inválida')}
  try{
    let result=null;
    for(let hop=0;hop<4;hop++){
      if(!/^https?:$/i.test(url.protocol))return fail(400,'Protocolo no permitido');
      if(!await hostIsPublic(url.hostname))return fail(403,'Destino no permitido');
      result=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000),headers:{'User-Agent':'Mozilla/5.0','Referer':'https://www.tiktok.com/'}});
      if(result.status>=300&&result.status<400&&result.headers.get('location')){url=new URL(result.headers.get('location'),url);result=null;continue}
      break;
    }
    if(!result)return fail(404,'Demasiadas redirecciones');
    if(!result.ok)throw Error(`HTTP ${result.status}`);
    const contentType=String(result.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    if(!/^image\/(png|jpe?g|webp|gif|avif|svg\+xml)$/.test(contentType))return fail(415,'No es una imagen');
    const buffer=Buffer.from(await result.arrayBuffer());
    if(buffer.length>5*1024*1024)return fail(413,'Imagen demasiado grande');
    response.writeHead(200,{'content-type':contentType,'cache-control':'public, max-age=3600','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; sandbox"});
    response.end(buffer);
  }catch{
    fail(404,'No se pudo cargar el avatar');
  }
}

// =====================================
// SERVIDOR HTTP
// =====================================

const server =
  http.createServer(
    async (
      request,
      response
    ) => {
      try {
        // Anti DNS-rebinding y anti CSRF: Host local y, si hay Origin en peticiones que modifican, debe ser local.
        if(!hostAllowed(request.headers.host)){response.writeHead(403,{'content-type':'text/plain; charset=utf-8'});response.end('Forbidden');return;}
        if(request.method!=='GET'&&request.method!=='HEAD'&&request.method!=='OPTIONS'&&!originAllowed(request.headers.origin)){response.writeHead(403,{'content-type':'text/plain; charset=utf-8'});response.end('Forbidden');return;}
        if(request.method!=='GET'&&request.method!=='HEAD'&&request.method!=='OPTIONS'){const hasBody=Number(request.headers['content-length']||0)>0||!!request.headers['transfer-encoding'];const type=String(request.headers['content-type']||'').toLowerCase();if(hasBody&&!type.startsWith('application/json')){response.writeHead(415,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify({ok:false,error:'Content-Type debe ser application/json.'}));return;}}
        if(!/^\/(?![\/\\])/.test(request.url||'')){response.writeHead(400,{'content-type':'text/plain; charset=utf-8'});response.end('Solicitud no válida');return;}
        const url =
          new URL(
            request.url,
            `http://${HOST}:${PORT}`
          );


        if(url.pathname==='/api/live-messages' && request.method==='GET'){
          // First request shows the most recent messages; subsequent requests page
          // forward from a cursor, so temporary WS/proxy outages do not skip chats.
          const after=String(url.searchParams.get('after')||'').slice(0,100);
          const limit=Math.max(1,Math.min(300,Number(url.searchParams.get('limit')||300)||300));
          const found=after?recentChatHistory.findIndex(item=>item._historyCursor===after):-1;
          const gap=!!after&&found<0;
          const start=gap?Math.max(0,recentChatHistory.length-limit):!after?Math.max(0,recentChatHistory.length-limit):found>=0?found+1:0;
          const messages=recentChatHistory.slice(start,start+limit);
          const cursor=messages.length?messages[messages.length-1]._historyCursor:(gap?'':after);
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,messages,cursor,more:start+messages.length<recentChatHistory.length,gap}));
          return;
        }

        if (url.pathname === '/health') {
          response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true, app:'GREÑA Chat'}));
          return;
        }

        // Warm the CURRENT GREÑA ID's Fish credentials before the first spoken
        // comment. The browser never receives a key; account changes are isolated.
        if (url.pathname === '/api/fish-ready' && request.method === 'GET') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){
            response.writeHead(403,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,ready:false,error:'Acceso interno no autorizado.'}));
            return;
          }
          const context=await fishPoolForProfile(activeProfileId);
          response.writeHead(context.accounts.length?200:503,{
            'content-type':'application/json; charset=utf-8',
            'cache-control':'no-store',
            'x-content-type-options':'nosniff'
          });
          response.end(JSON.stringify({
            ok:context.accounts.length>0,
            ready:context.accounts.length>0,
            error:context.accounts.length?'':context.error||'No se pudo preparar Fish Audio.'
          }));
          return;
        }

        // Fish Audio TTS se ejecuta en Node para que las credenciales nunca se envíen
        // al navegador. El frontend solo proporciona texto + ID del modelo de voz.
        if (url.pathname === '/api/fish-tts' && request.method === 'POST') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){
            response.writeHead(403,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:'La síntesis de voz solo está disponible desde GREÑA Live autenticado.'}));
            return;
          }
          let body='';
          body=await readBody(request,64*1024);
          let incoming={};
          try{ incoming=JSON.parse(body||'{}'); }catch{
            response.writeHead(400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:'Solicitud de voz no válida.'}));
            return;
          }

          const text=String(incoming.text||'').trim();
          // New clients send per-profile speech options. Old clients are left unchanged.
          const naturalSpeech=prepareFishNaturalRequest(text,{model:incoming.model});
          const referenceId=String(incoming.reference_id||'').trim();
          if(!text || text.length>600){
            response.writeHead(400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:'El texto debe tener entre 1 y 600 caracteres.'}));
            return;
          }
          if(!naturalSpeech.text){
            // Do not make Fish Audio requests for emoji-only messages.
            response.writeHead(204,{'cache-control':'no-store'});
            response.end();
            return;
          }
          if(!/^[A-Za-z0-9_-]{8,160}$/.test(referenceId)){
            response.writeHead(400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:'El ID del modelo Fish Audio no es válido.'}));
            return;
          }
          const fishContext=await fishPoolForProfile(activeProfileId);
          if(!fishContext.accounts.length){
            response.writeHead(503,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:fishContext.error||'Configura tu API Fish Audio en GREÑA ID para usar el chat de voz.'}));
            return;
          }

          // Authenticate and resolve the active profile before consulting the cache.
          // Hash keys and text: never retain raw API credentials in cache keys.
          const fishCacheKey=createHash('sha256').update(JSON.stringify([
            activeProfileId,
            fishContext.accounts.map(a=>a.key).sort(),
            referenceId,naturalSpeech.model,naturalSpeech.text
          ])).digest('hex');
          const cachedFishAudio=fishAudioCacheGet(fishCacheKey);
          if(cachedFishAudio){
            response.writeHead(200,{
              'content-type':'audio/mpeg','content-length':cachedFishAudio.length,
              'cache-control':'no-store, max-age=0','x-content-type-options':'nosniff'
            });
            response.end(cachedFishAudio);
            return;
          }

          // If Fish already rejected the sole API, fail immediately with the REAL
          // provider error, not a false overload after nine seconds of waiting.
          const preexistingFailure=fishCooldownFailure(fishContext.accounts);
          if(preexistingFailure){
            response.writeHead(preexistingFailure.status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:preexistingFailure.error}));
            return;
          }
          let fishAccount=await acquireFishAccount(new Set(),FISH_LIVE_ACQUIRE_WAIT_MS,fishContext.accounts);
          if(!fishAccount){
            const failure=fishCooldownFailure(fishContext.accounts);
            response.writeHead(failure?.status||429,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:false,error:failure?.error||'Motor Fish Audio ocupado: hay demasiadas generaciones simultáneas. Vuelve a probar en unos segundos.'}));
            return;
          }

          let heldAccount=fishAccount;
          let upstreamController=null;
          let clientClosed=false;
          const abortUpstream=()=>{
            if(response.writableEnded)return;
            clientClosed=true;
            if(upstreamController && !upstreamController.signal.aborted){
              try{upstreamController.abort();}catch{}
            }
          };
          request.once('aborted',abortUpstream);
          response.once('close',abortUpstream);

          const attempted=new Set();
          let lastFailure=null;
          try{
            while(fishAccount && attempted.size<fishContext.accounts.length){
              attempted.add(fishAccount.id);
              upstreamController=new AbortController();
              const timer=setTimeout(()=>upstreamController.abort(),42000);
              try{
                const fish=await fetch('https://api.fish.audio/v1/tts',{
                  method:'POST',
                  headers:{
                    'Authorization':`Bearer ${fishAccount.key}`,
                    'Content-Type':'application/json',
                    'model':naturalSpeech.model==='pro'?'s2.1-pro':'s2.1-pro-free',
                    'Accept':'audio/mpeg,application/octet-stream'
                  },
                  body:JSON.stringify({text:naturalSpeech.text,reference_id:referenceId,format:'mp3'}),
                  signal:upstreamController.signal
                });

                if(fish.ok){
                  fishAccount.lastFailure=null;
                  // v5.1.13: send the first MP3 bytes to Chromium immediately.
                  // The same Fish request, credentials, model and 1x quality are used.
                  // Buffered requests (voice tests and prefetch) keep the old path.
                  if(incoming.stream===true && fish.body && !clientClosed && !response.destroyed){
                    response.writeHead(200,{
                      'content-type':'audio/mpeg',
                      'cache-control':'no-store, max-age=0',
                      'x-content-type-options':'nosniff',
                      'x-grena-fish-pool':String(fishContext.accounts.length)
                    });
                    const streamedParts=[];
                    let streamedBytes=0;
                    try{
                      for await(const part of fish.body){
                        if(clientClosed || response.destroyed)return;
                        const chunk=Buffer.from(part);
                        streamedBytes+=chunk.length;
                        if(streamedBytes>20*1024*1024)throw new Error('Fish Audio devolvió un audio demasiado grande.');
                        if(!chunk.length)continue;
                        streamedParts.push(chunk);
                        if(!response.write(chunk)){
                          await new Promise(resolve=>{
                            response.once('drain',resolve);
                            response.once('close',resolve);
                          });
                        }
                      }
                      if(!clientClosed && !response.destroyed && streamedBytes){
                        fishAudioCachePut(fishCacheKey,Buffer.concat(streamedParts,streamedBytes));
                        response.end();
                      }else if(!response.destroyed)response.destroy();
                    }catch{
                      // Once the stream starts an HTTP error status cannot be sent.
                      // Reject partial audio instead of letting it sound complete.
                      if(!response.destroyed)response.destroy();
                    }
                    return;
                  }
                  const audio=Buffer.from(await fish.arrayBuffer());
                  if(!audio.length || audio.length>20*1024*1024){
                    lastFailure={status:502,error:'Fish Audio devolvió un audio no válido.'};
                  }else{
                    if(!clientClosed && !response.destroyed)fishAudioCachePut(fishCacheKey,audio);
                    if(!response.writableEnded && !response.destroyed){
                      response.writeHead(200,{
                        'content-type':'audio/mpeg',
                        'content-length':audio.length,
                        'cache-control':'no-store, max-age=0',
                        'x-content-type-options':'nosniff',
                        'x-grena-fish-pool':String(fishContext.accounts.length)
                      });
                      response.end(audio);
                    }
                    return;
                  }
                }else{
                  const upstream=String(await fish.text().catch(()=>''));
                  let friendly=`Fish Audio respondió HTTP ${fish.status}.`;
                  if(fish.status===401) friendly='Fish Audio rechazó la credencial de esta cuenta (HTTP 401). Comprueba la API vinculada a este GREÑA ID.';
                  else if(fish.status===403) friendly='Fish Audio rechazó el acceso a esa voz o a ese modelo (HTTP 403). Comprueba en Fish Audio que esta cuenta tenga permiso para utilizarlo.';
                  else if(fish.status===404) friendly='Fish Audio no encontró ese ID de modelo (HTTP 404). Comprueba el ID de voz.';
                  else if(fish.status===402) friendly='Este modelo PRO requiere créditos o permisos de pago en Fish Audio. Selecciona el modelo gratuito para continuar.';
                  else if(fish.status===429) friendly='Fish Audio está limitando temporalmente una de las cuentas.';
                  else if(upstream && upstream.length<220) friendly += ` ${upstream}`;
                  const outgoingStatus = fish.status===429 ? 429 : (fish.status>=500 ? 502 : 400);
                  lastFailure={status:outgoingStatus,error:friendly};

                  if(fish.status===429)coolDownFishAccount(fishAccount,fishRetryDelayMs(fish));
                  // A 401/403 can reflect access to the selected voice, not
                  // just the account: never lock out another model for 5 minutes.
                  else if(fish.status===401||fish.status===403)coolDownFishAccount(fishAccount,2000);
                  else if(fish.status>=500)coolDownFishAccount(fishAccount,2500);
                  if(fish.status===401||fish.status===403||fish.status===429||fish.status>=500)
                    fishAccount.lastFailure={status:outgoingStatus,error:friendly};

                  const retryable=fish.status===401||fish.status===403||fish.status===429||fish.status>=500;
                  if(!retryable)break;
                }
              }catch(error){
                if(clientClosed || response.destroyed)return;
                const timedOut=error?.name==='AbortError';
                lastFailure={status:502,error:timedOut?'Fish Audio tardó demasiado en responder.':'No se pudo conectar con Fish Audio.'};
                coolDownFishAccount(fishAccount,timedOut?2500:1500);
                fishAccount.lastFailure=lastFailure;
              }finally{
                clearTimeout(timer);
                upstreamController=null;
                if(heldAccount){
                  releaseFishAccount(heldAccount);
                  heldAccount=null;
                }
              }

              if(clientClosed || response.destroyed)return;
              if(attempted.size>=fishContext.accounts.length)break;
              fishAccount=await acquireFishAccount(attempted,FISH_FAILOVER_WAIT_MS,fishContext.accounts);
              heldAccount=fishAccount;
            }

            if(!response.writableEnded && !response.destroyed){
              const status=lastFailure?.status||502;
              response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
              response.end(JSON.stringify({ok:false,error:lastFailure?.error||'No se pudo generar la voz con Fish Audio.'}));
            }
            return;
          }finally{
            request.off('aborted',abortUpstream);
            response.off('close',abortUpstream);
            if(upstreamController && !upstreamController.signal.aborted && clientClosed){
              try{upstreamController.abort();}catch{}
            }
            if(heldAccount){
              releaseFishAccount(heldAccount);
              heldAccount=null;
            }
          }
        }

        // Refresh only the Fish key; unlike a profile reload, do not restart
        // platforms or discard live chat when the user links their own API.
        if (url.pathname === '/api/fish-credentials-reload' && request.method === 'POST') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){
            response.writeHead(403,{'content-type':'application/json; charset=utf-8'});
            response.end(JSON.stringify({ok:false,error:'Forbidden'}));return;
          }
          let body='';body=await readBody(request,2048);
          let incoming={};try{incoming=JSON.parse(body||'{}')}catch{}
          const requested=String(incoming.profileId||'');
          if(!requested||requested!==activeProfileId){
            response.writeHead(409,{'content-type':'application/json; charset=utf-8'});
            response.end(JSON.stringify({ok:false,error:'GREÑA ID no activo'}));return;
          }
          fishProfileAccount=null;
          clearFishCredentialCache();
          // Audio cache is also per-user but old generated speech should not
          // survive an explicit key rotation or deletion.
          fishAudioCache.clear();fishAudioCacheBytes=0;
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,refreshed:true}));return;
        }
        if (url.pathname === '/api/profile-reload' && request.method === 'POST') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){response.writeHead(403);response.end('Forbidden');return;}
          let body='';body=await readBody(request);
          let incoming={};try{incoming=JSON.parse(body||'{}')}catch{}
          for(const client of [...clients])try{client.close(4001,'GRENA profile changed')}catch{}
          await disconnectAll();
          await loadChatProfile(String(incoming.userId||''));
          bridgeQueue.length=0; // jamás repetir alertas pendientes de un perfil anterior
          tiktokRetry.failures=0;tiktokRetry.nextAt=0;tiktokRetry.kind='';
          recentChatHistory.splice(0,recentChatHistory.length);
          broadcast({type:'multichat-settings',settings:multichatSettings});
          broadcast({type:'moderation-list',muted:publicLocalMutedUsers()});
          broadcast({type:'profile-changed',profileId:activeProfileId});
          if(connectionPrefs.autoConnect)setTimeout(()=>{autoConnectTwitch();autoConnectTikTok();autoConnectKick();autoConnectYouTube()},80);
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,profileId:activeProfileId,prefs:connectionPrefs}));
          return;
        }
        // Desconexión coordinada desde el Centro de Control. Evita que un canal
        // quede leyendo chat después de desvincular la cuenta.
        if (url.pathname === '/api/internal/disconnect-platform' && request.method === 'POST') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){response.writeHead(403);response.end('Forbidden');return;}
          let body='';body=await readBody(request);
          const platform=String((JSON.parse(body||'{}')).platform||'').toLowerCase();
          if(!['tiktok','twitch','kick','youtube'].includes(platform)){response.writeHead(400,{'content-type':'application/json'});response.end(JSON.stringify({ok:false,error:'Plataforma no válida'}));return;}
          connectionPrefs[platform+'Enabled']=false;connectionPrefs[platform+'Url']='';await saveConnectionPrefs();
          if(platform==='tiktok'){tiktokRetry.failures=0;tiktokRetry.nextAt=0;tiktokRetry.kind='';await disconnectTikTok();}
          if(platform==='twitch')await disconnectTwitch();
          if(platform==='kick')await disconnectKick();
          if(platform==='youtube')await disconnectYouTube();
          if(platform==='starvios')await disconnectStarvios();
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,platform,prefs:connectionPrefs}));return;
        }

        // ===============================
        // CONEXIONES GUARDADAS / AUTOCONEXIÓN
        // ===============================
        if (url.pathname === '/api/connection-prefs') {
          applyCors(request,response);
          response.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
          response.setHeader('Access-Control-Allow-Headers','Content-Type');
          if(request.method==='OPTIONS'){response.writeHead(204);response.end();return;}
          if(request.method==='GET'){
            response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({
              ok:true,
              prefs:connectionPrefs,
              runtime:{tiktok:tiktokConnectionReady&&!!tiktokConn,twitch:!!twitchClient,kick:!!kickConnected,youtube:youtubeActiveReaders().length>0},kickDiagnostics:{channel:currentKickChannel,enabled:connectionPrefs.kickEnabled,readerConnected:!!kickConnected,pusherSubscribed:!!kickPusherReady,browserSubscribed:!!kickBrowserChatReady,chatroomResolved:!!kickChatroomId,realtimeFrames:kickRealtimeFrames,lastChatAt:kickLastChatAt,provider:kickRealtimeProvider,lastError:kickRealtimeLastError},tiktokDiagnostics:tiktokConnectionDiagnostics()
            }));
            return;
          }
          if(request.method==='POST'){
            let body='';body=await readBody(request);
            const incoming=JSON.parse(body||'{}');
            const allowed=['autoConnect','tiktokUrl','twitchUrl','kickUrl','youtubeUrl','youtubeEnabled','tiktokEnabled','twitchEnabled','kickEnabled'];
            const next={...connectionPrefs};
            for(const key of allowed){
              if(!(key in incoming))continue;
              if(key==='autoConnect'||key.endsWith('Enabled')) next[key]=!!incoming[key];
              else next[key]=String(incoming[key]??'').trim();
            }
            // Plataforma retirada: no admitir ni reactivar preferencias heredadas.
            next.starviosEnabled=false;next.starviosUrl='';
            connectionPrefs=next;
            await saveConnectionPrefs();
            if(connectionPrefs.autoConnect){
              setTimeout(()=>{
                autoConnectTwitch();autoConnectTikTok();autoConnectKick();autoConnectYouTube();
              },50);
            }
            response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:true,prefs:connectionPrefs}));
            return;
          }
          response.writeHead(405);response.end('Método no permitido');return;
        }

        // ===============================
        // PUENTE INTERNO KICK -> MULTICHAT / VOZ / OBS
        // ===============================
        if (url.pathname === '/api/internal/kick-chat' && request.method === 'POST') {
          if(String(request.headers['x-grena-internal']||'')!==BRIDGE_TOKEN){response.writeHead(403,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify({ok:false,error:'Forbidden'}));return;}
          let body=''; body=await readBody(request);
          const d=JSON.parse(body||'{}');
          const sender=d.sender||{};
          const msg=normalizeKickChatPayload(d)||{
            user:String(sender.username||sender.channel_slug||''),
            nickname:String(sender.username||sender.channel_slug||''),
            text:String(d.content||d.message||'').trim(),
            avatar:String(sender.profile_picture||''),
            userId:String(sender.user_id||''),
            messageId:String(d.message_id||'')
          };
          // No emitir directamente: reutiliza exactamente la misma deduplicación
          // del lector realtime para que el webhook no produzca un segundo chat/voz.
          const delivered=await deliverKickChat(msg,'webhook');
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,delivered:!!delivered}));
          return;
        }

        // ===============================
        // MODERACIÓN DESDE GREÑA CHAT
        // ===============================
        if (url.pathname === '/api/moderation/muted' && request.method === 'GET') {
          response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
          response.end(JSON.stringify({ok:true,muted:publicLocalMutedUsers()}));
          return;
        }
        if (url.pathname === '/api/moderation/action' && request.method === 'POST') {
          let body='';body=await readBody(request);
          try{
            const d=JSON.parse(body||'{}');const platform=String(d.platform||'').toLowerCase(),action=String(d.action||''),user=String(d.username||d.user||'');
            if(!['tiktok','twitch','kick','youtube'].includes(platform))throw Error('Plataforma no válida.');
            if(platform==='starvios'&&!['mute_local','unmute_local'].includes(action))throw Error('Starvios solo permite silenciar dentro de GREÑA por ahora.');
            if(action==='mute_local'||action==='unmute_local'){
              const key=moderationKey(user);if(!key)throw Error('Falta el usuario.');
              if(action==='mute_local'){
                localMutedUsers[platform].add(key);
                removeMutedUserFromHistory(platform,key);
              }else{
                localMutedUsers[platform].delete(key);
              }
              await saveLocalMutedUsers();
              const muted=publicLocalMutedUsers();
              broadcast({type:'moderation-update',platform,action,user:key,muted});
              response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
              response.end(JSON.stringify({ok:true,muted,message:action==='mute_local'?`${user} quedó silenciado en GREÑA permanentemente, hasta que lo quites de la lista.`:`${user} salió de la lista de silenciados.`}));return;
            }
            const rr=await fetch(`${MAIN_ORIGIN}/api/moderation/action`,{method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},body:JSON.stringify(d)});
            const out=await rr.json().catch(()=>({ok:false,error:`Moderación HTTP ${rr.status}`}));
            response.writeHead(rr.ok?200:400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify(out));return;
          }catch(e){response.writeHead(400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify({ok:false,error:e?.message||String(e)}));return}
        }

        // ===============================
        // CONTROL REMOTO DEL CHAT DE VOZ DESDE PREVIEW LIVE
        // No crea otro motor TTS: envía la orden a las ventanas de GREÑA Chat ya abiertas.
        // ===============================
        if (url.pathname === '/api/voice-control') {
          applyCors(request,response);
          response.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
          response.setHeader('Access-Control-Allow-Headers','Content-Type');
          if(request.method==='OPTIONS'){response.writeHead(204);response.end();return;}
          if(request.method==='GET'){response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify({ok:true,enabled:voiceControlState}));return;}
          if(request.method==='POST'){let body='';body=await readBody(request);const d=JSON.parse(body||'{}');if(typeof d.enabled!=='boolean'){response.writeHead(400,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify({ok:false,error:'Falta enabled true/false'}));return;}voiceControlState=d.enabled;broadcast({type:'voice-control',enabled:voiceControlState,source:'preview-live'});response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify({ok:true,enabled:voiceControlState}));return;}
          response.writeHead(405);response.end('Método no permitido');return;
        }

        // ===============================
        // HISTORIAL RECIENTE DEL MULTICHAT PARA OBS
        // Permite que el overlay muestre inmediatamente los últimos mensajes
        // después de abrirse o recargarse.
        // ===============================
        if (url.pathname === '/api/multichat-history') {
          applyCors(request,response);
          response.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
          response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
          if (request.method === 'GET') {
            const n=Math.max(1,Math.min(30,Number(url.searchParams.get('limit')||multichatSettings.maxMessages||6)));
            response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            const visible=recentChatHistory.filter(m=>!isLocallyMuted(m?.platform,m?.user||m?.nickname));
            response.end(JSON.stringify({ok:true,messages:visible.slice(-n)}));
            return;
          }
          response.writeHead(405); response.end('Método no permitido'); return;
        }

        // ===============================
        // PRUEBA MULTICHAT PARA OBS
        // La prueba se transmite por el mismo WebSocket que usa el chat real,
        // de modo que también aparece en una Fuente de navegador de OBS.
        // ===============================
        if (url.pathname === '/api/multichat-test') {
          applyCors(request,response);
          response.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
          response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
          if (request.method === 'POST') {
            let body=''; body=await readBody(request);
            let incoming={};
            try { incoming=JSON.parse(body||'{}'); } catch {}
            const platform=['tiktok','twitch','kick','youtube','starvios'].includes(String(incoming.platform||'').toLowerCase())
              ? String(incoming.platform).toLowerCase()
              : 'tiktok';
            const demo={
              type:'chat',
              platform,
              nickname:String(incoming.nickname||'Usuario de prueba'),
              user:String(incoming.user||'prueba'),
              text:String(incoming.text||'¡Prueba de GREÑA Multichat en OBS! 🔥'),
              avatar:''
            };
            broadcast(demo);
            response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:true,message:demo}));
            return;
          }
          response.writeHead(405); response.end('Método no permitido'); return;
        }

        // ===============================
        // AJUSTES MULTICHAT (compartidos con OBS)
        // ===============================
        if (url.pathname === '/api/multichat-settings') {
          applyCors(request,response);
          response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
          response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
          if (request.method === 'GET') {
            response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:true,settings:multichatSettings}));
            return;
          }
          if (request.method === 'POST') {
            let body=''; body=await readBody(request);
            const incoming=JSON.parse(body||'{}');
            multichatSettings=sanitizeMultichatSettings(incoming,multichatDefaults);
            await safeWriteJson(MULTICHAT_SETTINGS_FILE,multichatSettings);
            broadcast({type:'multichat-settings',settings:multichatSettings});
            response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            response.end(JSON.stringify({ok:true,settings:multichatSettings}));
            return;
          }
          response.writeHead(405); response.end('Método no permitido'); return;
        }

        // ===============================
        // PÁGINA PRINCIPAL
        // ===============================

        if (
          url.pathname === '/' ||
          url.pathname ===
            '/index.html'
        ) {
          response.writeHead(
            200,
            {
              'content-type':
                'text/html; charset=utf-8',

              'cache-control':
                'no-store'
            }
          );

          let chatHtml=String(await readFile(new URL('./chat.html',import.meta.url),'utf8'));
          let migrateLegacy=false;
          if(activeProfileId){const flag=join(PROFILES_DIR,activeProfileId,'migrate-legacy-chat.flag');try{await readFile(flag);migrateLegacy=true;await unlink(flag).catch(()=>{})}catch{}}
          chatHtml=chatHtml.replace('</head>',`<script>window.__GRENA_ACTIVE_PROFILE__=${JSON.stringify(activeProfileId)};window.__GRENA_MIGRATE_LEGACY_CHAT__=${migrateLegacy?'true':'false'};</script></head>`);
          response.end(chatHtml);

          return;
        }

        // ===============================
        // OVERLAY MULTICHAT PARA OBS
        // ===============================

        if (url.pathname === '/multichat-overlay.html') {
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store'
          });
          response.end(await readFile(new URL('./multichat-overlay.html', import.meta.url)));
          return;
        }

        // ===============================
        // AVATAR
        // ===============================

        if (
          url.pathname ===
          '/avatar'
        ) {
          await proxyAvatar(
            url.searchParams.get(
              'url'
            ) || '',
            response
          );

          return;
        }

        response.writeHead(
          404
        );

        response.end(
          'Not found'
        );

      } catch (error) {
        if(response.headersSent){try{response.end()}catch{}return;}
        response.writeHead(
          error?.statusCode||500
        );

        response.end(
          getError(error)
        );
      }
    }
  );

// =====================================
// WEBSOCKET
// =====================================

const wss =
  new WebSocketServer({
    server,

    path:
      '/ws',

    maxPayload: 256*1024,

    verifyClient: ({origin,req},accept) => {
      if(!originAllowed(origin)||!hostAllowed(req.headers.host))return accept(false,403,'Origen no autorizado');
      if(process.env.GRENA_LICENSE_REQUIRE!=='1'||String(req.headers['x-grena-internal']||'')===BRIDGE_TOKEN)return accept(true);
      // Existing direct OBS sources at port 8788 remain supported, but only with
      // valid GREÑA cookies or the private OBS token and an active license.
      let obs='';try{obs=new URL(req.url,'http://localhost:8788').searchParams.get('obs')||''}catch{}
      const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),4000);
      fetch(MAIN_ORIGIN+'/api/internal/chat-ws-authorize',{
        method:'POST',headers:{'content-type':'application/json','x-grena-internal':BRIDGE_TOKEN},
        body:JSON.stringify({cookie:String(req.headers.cookie||'').slice(0,2800),obs}),signal:ac.signal
      }).then(async response=>response.ok?(await response.json()).allowed===true:false).catch(()=>false)
        .then(allowed=>accept(allowed,allowed?undefined:403,allowed?undefined:'GREÑA ID o licencia requerida'))
        .finally(()=>clearTimeout(timer));
    }
  });

wss.on(
  'connection',
  ws => {
    clients.add(ws);

    send(
      ws,
      {
        type:
          'hello'
      }
    );

    // Send a snapshot only for display (never replay it to text-to-speech).
    send(ws,{type:'chat-history',messages:recentChatHistory.slice(-300)});

    if(typeof voiceControlState==='boolean') send(ws,{type:'voice-control',enabled:voiceControlState,source:'preview-live'});

    ws.on(
      'message',
      async raw => {
        let message;

        try {
          message =
            JSON.parse(
              raw
            );
        } catch {
          return;
        }

        // =============================
        // CONECTAR
        // =============================

        if (
          message.type ===
          'connect'
        ) {
          const platform =
            String(
              message.platform ||
              ''
            ).toLowerCase();

          if (platform === 'tiktok') {
            connectionPrefs.tiktokUrl=String(message.url||'').trim();
            connectionPrefs.tiktokEnabled=true;
            connectionPrefs.autoConnect=true;
            await saveConnectionPrefs();
            try{await connectTikTok(message.url)}
            catch(error){broadcastPlatform('tiktok',{type:'error',message:getError(error)})}

          } else if (platform === 'twitch') {
            connectionPrefs.twitchUrl=String(message.url||'').trim();
            connectionPrefs.twitchEnabled=true;
            connectionPrefs.autoConnect=true;
            await saveConnectionPrefs();
            try{await connectTwitch(message.url)}
            catch(error){broadcastPlatform('twitch',{type:'error',message:getError(error)})}

          } else if (platform === 'youtube') {
            connectionPrefs.youtubeUrl=String(message.url||'').trim();
            connectionPrefs.youtubeEnabled=true;connectionPrefs.autoConnect=true;
            await saveConnectionPrefs();
            try{await connectYouTube(message.url)}catch(error){broadcastPlatform('youtube',{type:'error',message:getError(error)})}
          } else if (platform === 'kick') {
            connectionPrefs.kickUrl=String(message.url||'').trim();
            connectionPrefs.kickEnabled=true;
            connectionPrefs.autoConnect=true;
            await saveConnectionPrefs();
            try { await connectKick(message.url); }
            catch(error){
              kickConnected=false;
              broadcastPlatform('kick',{type:'error',message:getError(error)});
            }
          } else {
            broadcast({type:'error',message:'Plataforma no reconocida.'});
          }

          return;
        }

        // =============================
        // DESCONECTAR TODO
        // =============================

        if (
          message.type ===
          'disconnect'
        ) {
          connectionPrefs.tiktokEnabled=false;connectionPrefs.twitchEnabled=false;connectionPrefs.kickEnabled=false;connectionPrefs.youtubeEnabled=false;connectionPrefs.starviosEnabled=false;await saveConnectionPrefs();
          tiktokRetry.failures=0;tiktokRetry.nextAt=0;tiktokRetry.kind='';
          await disconnectAll();

          return;
        }

        // =============================
        // DESCONECTAR PLATAFORMA
        // =============================

        if (
          message.type ===
          'disconnect-platform'
        ) {
          const platform =
            String(
              message.platform ||
              ''
            ).toLowerCase();

          if (
            platform ===
            'tiktok'
          ) {
            connectionPrefs.tiktokEnabled=false;await saveConnectionPrefs();
            tiktokRetry.failures=0;tiktokRetry.nextAt=0;tiktokRetry.kind='';
            await disconnectTikTok();
          }

          if (
            platform ===
            'twitch'
          ) {
            connectionPrefs.twitchEnabled=false;await saveConnectionPrefs();
            await disconnectTwitch();
          }
          if (platform === 'kick') {
            connectionPrefs.kickEnabled=false;await saveConnectionPrefs();
            await disconnectKick();
          }
        }
      }
    );

    ws.on(
      'close',
      () => {
        clients.delete(ws);
      }
    );
  }
);

// =====================================
// INICIAR SERVIDOR
// =====================================

function bridgeHeartbeat(){
  const ready=tiktokConnectionReady&&!!tiktokConn,waiting=tiktokRetry.nextAt>Date.now();
  const label=ready?`@${currentTikTokUser||'tiktok'} · chat LIVE conectado`:
    tiktokConn?'TikTok · conectando al LIVE…':
    waiting?`TikTok · ${tiktokRetry.kind==='rate-limit'?'límite temporal':'reconexión'} · espera ${tiktokRetryLabel()}`:'TikTok chat desconectado';
  bridgeStatus('tiktok',ready,label,currentTikTokUser||'',{roomId:ready?String(tiktokConn?.roomId||''):'',heartbeat:true,retryAt:tiktokRetry.nextAt,retryReason:tiktokRetry.kind});
  bridgeStatus('twitch',!!twitchClient,!!twitchClient?`${currentTwitchChannel||'twitch'} · chat conectado`:'Twitch chat desconectado',currentTwitchChannel||'',{heartbeat:true});
  bridgeStatus('kick',!!kickConnected,!!kickConnected?`${currentKickChannel||'kick'} · chat conectado`:'Kick chat desconectado',currentKickChannel||'',{heartbeat:true});
  if(connectionPrefs.starviosEnabled&&starviosReader.running)bridgeStatus('starvios',!!starviosReader.connected,starviosReader.connected?'Starvios · chat conectado':'Starvios · esperando LIVE',starviosReader.channel,{heartbeat:true});
  flushBridgeQueue().catch(()=>{});
}
// Stop even an already connected direct 8788 chat when the account's license expires.
const chatLicenseTimer=setInterval(async()=>{
  if(process.env.GRENA_LICENSE_REQUIRE!=='1'||!activeProfileId||!clients.size)return;
  let allowed=false;
  try{
    const url=MAIN_ORIGIN+'/api/internal/chat-license-status?profileId='+encodeURIComponent(activeProfileId);
    const r=await fetch(url,{headers:{'x-grena-internal':BRIDGE_TOKEN},signal:AbortSignal.timeout(3500),cache:'no-store'});
    const state=await r.json().catch(()=>({}));
    allowed=r.ok&&state.ok===true&&state.allowed===true;
  }catch{}
  if(!allowed)for(const ws of clients)try{if(ws.readyState===WebSocket.OPEN)ws.close(4003,'GREÑA license expired')}catch{}
},15000);
chatLicenseTimer.unref?.();

const bridgeHeartbeatTimer=setInterval(bridgeHeartbeat,3000);bridgeHeartbeatTimer.unref?.();setTimeout(bridgeHeartbeat,350);

let autoTikTokBusy=false,autoKickBusy=false;
async function autoConnectTikTok(){
  if(!connectionPrefs.autoConnect||!connectionPrefs.tiktokEnabled||!connectionPrefs.tiktokUrl||tiktokConn||autoTikTokBusy)return;
  if(Date.now()<tiktokRateLimitUntil||Date.now()<tiktokRetry.nextAt)return;
  autoTikTokBusy=true;try{await connectTikTok(connectionPrefs.tiktokUrl,{automatic:true})}catch(e){tiktokScheduleRetry(tiktokFailureKind(e))}finally{autoTikTokBusy=false}
}
async function autoConnectTwitch(){
  if(!connectionPrefs.autoConnect||!connectionPrefs.twitchEnabled||!connectionPrefs.twitchUrl||twitchClient)return;
  try{await connectTwitch(connectionPrefs.twitchUrl)}catch(e){console.log('[AUTO Twitch] reintentará:',e?.message||e)}
}
async function autoConnectKick(){
  if(!connectionPrefs.autoConnect||kickConnected||autoKickBusy)return;
  autoKickBusy=true;
  try{
    // Si el usuario ya vinculó/configuró Kick en GREÑA principal, recuperamos el canal solos.
    if(!connectionPrefs.kickUrl){
      try{
        const r=await fetch(`${MAIN_ORIGIN}/api/kick/config`,{headers:{'x-grena-internal':BRIDGE_TOKEN}});
        const d=await r.json();
        if(d?.slug){connectionPrefs.kickUrl=`https://kick.com/${d.slug}`;connectionPrefs.kickEnabled=true;await saveConnectionPrefs()}
      }catch{}
    }
    if(!connectionPrefs.kickEnabled||!connectionPrefs.kickUrl)return;
    await connectKick(connectionPrefs.kickUrl);
  }catch(e){console.log('[AUTO Kick] reintentará:',e?.message||e)}
  finally{autoKickBusy=false}
}
server.listen(
  PORT,
  HOST,
  async () => {
    console.log(`GREÑA CHAT listo: http://${HOST}:${PORT}`);
    console.log('[TikTok] Eulerstream API key:',EULERSTREAM_API_KEY?'CONFIGURADA':'NO CONFIGURADA');
    console.log('TikTok + Twitch + Kick preparados. Autoconexión:',connectionPrefs.autoConnect?'ACTIVA':'DESACTIVADA');
    console.log('Chat de voz preparado desde el navegador.');
    await Promise.allSettled([autoConnectTwitch(),autoConnectTikTok(),autoConnectKick(),autoConnectYouTube()]);
    setInterval(()=>{autoConnectTwitch();autoConnectTikTok();autoConnectKick();autoConnectYouTube()},30000);
  }
);