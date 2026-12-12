import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPhasmoVoteBridge } from './phasmo-vote-multichat.mjs';

const MAX_STATE_BYTES = 1024 * 1024;
const USER_RE = /^[a-z0-9_]{1,25}$/i;

function send(res, status, body, type='application/json; charset=utf-8', extra={}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': data.length,
    'x-content-type-options': 'nosniff',
    ...extra
  });
  res.end(data);
}

function readRequestBody(req, limit=MAX_STATE_BYTES) {
  return new Promise((resolve,reject)=>{
    const chunks=[]; let size=0,tooLarge=false;
    req.on('data',chunk=>{
      size+=chunk.length;
      if(size>limit){ tooLarge=true; chunks.length=0; return; }
      if(!tooLarge) chunks.push(chunk);
    });
    req.on('end',()=>tooLarge?reject(Object.assign(new Error('Estado demasiado grande'),{statusCode:413})):resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error',reject);
  });
}

export async function startPhasmoVoteServer({root, basePort=8765, host='127.0.0.1'}={}) {
  if (!root) throw new Error('Falta la carpeta raíz de GREÑA Live.');
  const htmlPath=join(root,'votacion-chat.html');
  const html=await readFile(htmlPath);
  const voteLogic=await readFile(join(root,'phasmo-vote-multichat.mjs'));
  let state='null';
  const avatarCache=new Map();
  const chatBridge=createPhasmoVoteBridge();
  let server=null, port=basePort;
  const handler=async(req,res)=>{
    let url;
    try { url=new URL(req.url||'/',`http://${host}`); }
    catch { return send(res,400,'Solicitud no válida','text/plain; charset=utf-8'); }

    if(req.method==='GET' && url.pathname==='/') {
      return send(res,200,html,'text/html; charset=utf-8');
    }
    if(req.method==='GET' && url.pathname==='/phasmo-vote-multichat.mjs') {
      return send(res,200,voteLogic,'text/javascript; charset=utf-8');
    }
    if(req.method==='GET' && url.pathname==='/estado') {
      return send(res,200,state,'application/json; charset=utf-8');
    }
    if(req.method==='GET' && url.pathname==='/mensajes') {
      const after=Math.max(0,Math.trunc(Number(url.searchParams.get('after'))||0));
      return send(res,200,JSON.stringify(chatBridge.read(after)),'application/json; charset=utf-8');
    }
    if(req.method==='POST' && url.pathname==='/estado') {
      const contentType=String(req.headers['content-type']||'').toLowerCase();
      if(!contentType.startsWith('application/json')) return send(res,415,'Content-Type debe ser application/json','text/plain; charset=utf-8');
      try {
        const raw=await readRequestBody(req);
        const parsed=JSON.parse(raw);
        if(!parsed || !Array.isArray(parsed.palabras) || !['listo','activo','final'].includes(parsed.estado) || !Array.isArray(parsed.votos)) {
          return send(res,400,JSON.stringify({ok:false,error:'Estado de votación no válido'}));
        }
        state=JSON.stringify(parsed);
        return send(res,200,'{}');
      } catch(e) {
        return send(res,e.statusCode||400,JSON.stringify({ok:false,error:e.statusCode===413?'Estado demasiado grande':'JSON no válido'}));
      }
    }
    if(req.method==='GET' && url.pathname==='/avatar') {
      const user=String(url.searchParams.get('u')||'').toLowerCase();
      if(!USER_RE.test(user)) return send(res,404,'No encontrado','text/plain; charset=utf-8');
      let avatar=avatarCache.get(user);
      if(!avatar) {
        try {
          const response=await fetch('https://decapi.me/twitch/avatar/'+encodeURIComponent(user),{
            headers:{'user-agent':'votacion-chat'},
            signal:AbortSignal.timeout(4000)
          });
          const candidate=(await response.text()).trim();
          if(!response.ok || !candidate.startsWith('https://')) throw new Error('Avatar no disponible');
          avatar=candidate;
        } catch {
          avatar='https://unavatar.io/twitch/'+encodeURIComponent(user)+'?fallback=false';
        }
        avatarCache.set(user,avatar);
      }
      res.writeHead(302,{location:avatar,'cache-control':'public, max-age=1800'});
      return res.end();
    }
    if(req.method==='OPTIONS') return send(res,204,'','text/plain; charset=utf-8');
    return send(res,404,'No encontrado','text/plain; charset=utf-8');
  };

  for(let candidate=basePort;candidate<basePort+32;candidate++) {
    const attempt=http.createServer(handler);
    try {
      await new Promise((resolve,reject)=>{
        const onError=e=>{attempt.off('listening',onListening);reject(e)};
        const onListening=()=>{attempt.off('error',onError);resolve()};
        attempt.once('error',onError);
        attempt.once('listening',onListening);
        attempt.listen(candidate,host);
      });
      server=attempt; port=candidate; break;
    } catch(e) {
      if(e.code!=='EADDRINUSE' && e.code!=='EACCES') throw e;
      attempt.close();
    }
  }
  if(!server) throw new Error(`No hay puertos libres para el widget de votación (${basePort}–${basePort+31}).`);

  const address=server.address();
  const actualPort=typeof address==='object'&&address?address.port:port;
  const baseUrl=`http://127.0.0.1:${actualPort}`;
  console.log(`[Phasmophobia Votación] Panel: ${baseUrl}/ · OBS: ${baseUrl}/?obs`);

  return {
    host,port:actualPort,baseUrl,
    panelUrl:baseUrl+'/',
    obsUrl:baseUrl+'/?obs',
    pushChatMessage:message=>chatBridge.push(message),
    close:()=>new Promise(resolve=>{
      if(!server?.listening) return resolve();
      server.close(()=>resolve());
      server.closeAllConnections?.();
    })
  };
}
