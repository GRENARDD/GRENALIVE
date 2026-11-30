import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const [game, panel, server, engine] = await Promise.all([
  readFile(new URL('../chat-en-contexto.html', import.meta.url), 'utf8'),
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
  readFile(new URL('../server.mjs', import.meta.url), 'utf8'),
  readFile(new URL('../contexto-spanish-engine.mjs', import.meta.url), 'utf8')
]);

test('CHAT EN CONTEXTO se abre desde Juegos en una ventana independiente', () => {
  assert.ok(panel.includes('CHAT EN CONTEXTO'));
  assert.ok(panel.includes('id="launchContextGame"'));
  assert.ok(panel.includes('new URL("/chat-en-contexto.html",location.href)'));
  assert.ok(panel.includes('window.open(gameUrl,"grena-chat-en-contexto"'));
  assert.ok(panel.includes('if(!popup||popup.closed)'));
  assert.ok(panel.includes('Permite las ventanas emergentes para GREÑA Live'));
  assert.ok(!panel.includes('location.assign(gameUrl)'));
});

test('el juego recibe los mensajes reales del multichat y filtra las cuatro plataformas', () => {
  assert.ok(game.includes('/chat-ws'));
  for (const platform of ['tiktok', 'twitch', 'kick', 'youtube']) assert.ok(game.includes(platform));
  assert.ok(game.includes('if(!active||!platforms.includes'));
});

test('el juego solo acepta una palabra española y descarta frases, números y mensajes mixtos', () => {
  assert.ok(game.includes("if(!/^[a-záéíóúüñ]{1,40}$/u.test(word))return;"));
  assert.ok(game.includes("const raw=String(m.text||m.message||m.comment||m.content||'').trim(),word=normalize(raw)"));
});

test('la ronda bloquea duplicados, detecta la palabra exacta y conserva ranking de sesión', () => {
  assert.ok(game.includes('seen.has(word)'));
  assert.ok(server.includes('const winner=result.rank===1;'));
  assert.ok(game.includes('if(d.winner)endRound(\'win\',g.user,d.secret,d.attemptCounts)'));
  assert.ok(game.includes('wins=new Map()'));
  assert.ok(game.includes('Ranking del directo'));
});

test('la ronda incluye pista a 15 minutos y rendición', () => {
  assert.ok(game.includes('value="15" selected'));
  assert.ok(game.includes('id="surrender"'));
  assert.ok(game.includes('>RENDIRSE</button>'));
  assert.ok(game.includes("endRound('surrender','',d.secret,d.attemptCounts)"));
});

test('OBS utiliza token privado y la página está autorizada como fuente pública OBS', () => {
  assert.ok(game.includes('/api/obs-token'));
  assert.ok(game.includes('obsToken?'));
  assert.ok(game.includes('/chat-ws'));
  assert.ok(server.includes("'/chat-en-contexto.html'"));
});

test('TOP WINS es un overlay transparente con podio y animaciones de ascenso', async () => {
  const overlay = await readFile(new URL('../chat-en-contexto-ranking.html', import.meta.url), 'utf8');
  assert.ok(overlay.includes('TOP <span>WINS'));
  assert.ok(overlay.includes('background:transparent'));
  assert.ok(overlay.includes('class="podium"'));
  assert.ok(overlay.includes('.item.up{'));
  assert.ok(overlay.includes("up?'up':''"));
  assert.ok(overlay.includes('setInterval(poll,1400)'));
  assert.ok(overlay.includes('/api/contexto/ranking'));
});

test('el widget se configura desde Widgets con enlace OBS privado y vista previa', async () => {
  const widgets = await readFile(new URL('../widgets.html', import.meta.url), 'utf8');
  assert.ok(widgets.includes('data-widget-module="contexto-ranking"'));
  assert.ok(widgets.includes('contextoRankingUrl'));
  assert.ok(widgets.includes('COPIAR LINK OBS'));
  assert.ok(widgets.includes("contextoRanking=protect('/chat-en-contexto-ranking.html')"));
});

test('la API del ranking exige sesión para publicar y autoriza OBS con token', () => {
  assert.ok(server.includes("pathname==='/api/contexto/ranking'&&req.method==='POST'"));
  assert.ok(server.includes("pathname==='/api/contexto/ranking'&&req.method==='GET'"));
  assert.ok(server.includes("OBS_PUBLIC_API=new Set(['/api/contexto/ranking'"));
  assert.ok(server.includes('chat-en-contexto-ranking.html'));
});

test('cada partida escoge una palabra aleatoria del vocabulario completo en el servidor y no la revela al navegador', () => {
  assert.ok(engine.includes('return words[randomInt(words.length)]'));
  assert.ok(server.includes('const secret=engine.randomWord()'));
  assert.ok(server.includes('roundId:round.id,vocabularySize:engine.vocabularySize'));
  assert.ok(!server.includes('roundId:round.id,secret'));
  assert.ok(game.includes("secret='';active=true"));
  assert.ok(game.includes("$('secret').textContent='¿ ?'"));
});

test('el servidor reserva los duplicados antes de esperar el motor y evita carreras entre mensajes simultáneos', () => {
  const check=server.indexOf("if(body.dedupe!==false&&round.guesses.has(key))");
  const reserve=server.indexOf("if(body.dedupe!==false)round.guesses.add(key)",check);
  const wait=server.indexOf("const engine=await getContextoSpanishEngine()",check);
  assert.ok(check>=0&&reserve>check&&wait>reserve);
  assert.ok(server.includes("if(body.dedupe!==false)round.guesses.delete(key)"));
});

test('las palabras se ordenan por proximidad y el panel del juego se mantiene compacto', () => {
  assert.ok(game.includes('const ordered=roundHistory.slice().sort('));
  assert.ok(game.includes('ordered.slice(0,80)'));
  assert.ok(!game.includes('id="playersCount"'));
  assert.ok(!game.includes('id="guessCount"'));
});

test('la ventana permite volver a GREÑA Live y copiar/seleccionar el enlace de OBS', () => {
  assert.ok(game.includes('id="backToApp"'));
  assert.ok(game.includes("window.opener.focus();window.close()"));
  assert.ok(game.includes('id="obsUrl"'));
  assert.ok(game.includes("document.execCommand('copy')"));
});

test('el juego recupera mensajes por HTTP si el WebSocket pierde eventos y evita procesarlos dos veces', () => {
  assert.ok(game.includes("new URL('/api/chat/live-messages',location.href)"));
  assert.ok(game.includes('pollTimer=setInterval(pollChat,1200)'));
  assert.ok(game.includes('processedMessageIds.has(messageId)'));
  assert.ok(game.includes('if(pollTask)return pollTask'));
  assert.ok(game.includes('receivedAt<startedAt'));
  assert.ok(game.includes("if(socket?.readyState!==WebSocket.OPEN)status(true,'Multichat · respaldo HTTP activo')"));
});

test('el historial salta al tramo más reciente cuando caduca el cursor', async () => {
  const chatServer = await readFile(new URL('../chat-server.mjs', import.meta.url), 'utf8');
  assert.ok(chatServer.includes('const start=gap?Math.max(0,recentChatHistory.length-limit)'));
  assert.ok(chatServer.includes('receivedAt: Number(data.receivedAt)||Date.now()'));
});

test('el JavaScript del juego se puede compilar sin errores de sintaxis', () => {
  const start = game.indexOf('<script>') + '<script>'.length;
  const end = game.indexOf('</script>', start);
  assert.ok(start >= '<script>'.length && end > start, 'El juego debe contener su script');
  assert.doesNotThrow(() => new Script(game.slice(start, end)));
});


test('la ventana de juego muestra CONTEXTO, botones PISTA y RENDIRSE, y oculta controles secundarios', () => {
  assert.ok(game.includes('class="context-title">CONTEXTO</strong>'));
  assert.ok(game.includes('id="hintButton"'));
  assert.ok(game.includes('>PISTA</button>'));
  assert.ok(game.includes('>RENDIRSE</button>'));
  assert.ok(game.includes('.playing .top,.playing .side,.playing .foot{display:none}'));
});

test('las pistas se generan en el servidor, manualmente y por cada 10.000 likes de Tap Tap', () => {
  assert.ok(game.includes("async function revealHint(source='manual')"));
  assert.ok(game.includes("addEventListener('click',()=>revealHint('manual'))"));
  assert.ok(game.includes("fetch('/api/taptap/state'"));
  assert.ok(game.includes('Math.floor(lastTapTapLikes/10000)'));
  assert.ok(game.includes('Math.floor(total/10000)'));
  assert.ok(game.includes("fetch('/api/contexto/round/hint'"));
  assert.ok(engine.includes('hintWord(secretValue, level = 0)'));
  assert.ok(server.includes("pathname==='/api/contexto/round/hint'"));
  assert.ok(server.includes('engine.hintWord(round.secret,round.hintIndex||0)'));
});

test('las pistas automáticas por Tap Tap parten del total actual y no se disparan al iniciar una partida', () => {
  assert.ok(game.includes('async function primeTapTapBaseline()'));
  assert.ok(game.includes('await primeTapTapBaseline()'));
  assert.ok(game.includes('lastTapTapLikes=Math.max(0,Number(d.totalLikes)||0)'));
  assert.ok(game.includes('if(!tapTapBaselineReady){lastTapTapLikes=total;tapTapBaselineReady=true;return}'));
  assert.ok(game.includes('Math.floor(lastTapTapLikes/10000)'));
});

test('las rondas terminadas revelan la palabra y preparan automáticamente otra partida', () => {
  assert.ok(game.includes('Nueva ronda en 6 segundos'));
  assert.ok(game.includes('nextRoundTimer=setTimeout(()=>{if(!active)startRound()},6000)'));
  assert.ok(game.includes("fetch('/api/contexto/round/end'"));
  assert.ok(game.includes("endRound('surrender','',d.secret,d.attemptCounts)"));
});

test('el TOP WINS solo vive durante el directo y se reinicia al terminar o cerrar la sesión', () => {
  assert.ok(server.includes('let contextoRankingState={ownerId:\'\',streamId:\'\',entries:[],updatedAt:0}'));
  assert.ok(server.includes('resetContextoRankingForStream(activeUserId,next)'));
  assert.ok(server.includes('endTapTapSession(){tapTapSessionRoomId=\'\';if(activeUserId)resetContextoRankingForStream(activeUserId,\'\')'));
  assert.ok(!server.includes("profileFile('contexto-ranking.json'"));
  assert.ok(!server.includes('writeContextoRanking(contextoRankingState)'));
  assert.ok(game.includes('loadRanking()'));
});


test('Iniciar partida crea una ronda en servidor sin esperar al multichat', () => {
  const start = game.indexOf('async function startRound(){');
  const end = game.indexOf('function onChat(m)', start);
  const body = game.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(body.indexOf('startingRound=true') < body.indexOf('await fetch('));
  assert.ok(body.indexOf("$('start').disabled=true") < body.indexOf('await fetch('));
  assert.ok(body.includes("fetch('/api/contexto/round/start'"));
  assert.ok(!body.includes('await pollChat()'));
  assert.ok(body.includes("pollChat().catch(()=>{})"));
});

test('la palabra secreta se elige en el servidor desde todo el vocabulario y no existe campo manual', () => {
  assert.ok(!game.includes('SECRET_WORD_BANK'));
  assert.ok(!game.includes('id="wordQueue"'));
  assert.ok(!game.includes('formato palabra|pista'));
  assert.ok(game.includes("fetch('/api/contexto/round/start'"));
  assert.ok(game.includes("fetch('/api/contexto/round/guess'"));
  assert.ok(game.includes("fetch('/api/contexto/round/hint'"));
  assert.ok(game.includes("fetch('/api/contexto/round/end'"));
  assert.ok(game.includes("secret='';active=true"));
  assert.ok(game.includes("document.body.classList.add('playing')"));
});

test('el servidor selecciona una palabra aleatoria del índice completo y solo revela al ganar o rendirse', () => {
  assert.ok(engine.includes('return words[randomInt(words.length)]'));
  assert.ok(server.includes('const secret=engine.randomWord()'));
  assert.ok(server.includes('roundId:round.id,vocabularySize:engine.vocabularySize'));
  assert.ok(!server.includes('roundId:round.id,secret'));
  assert.ok(server.includes('if(winner){payload.secret=round.secret'));
  assert.ok(server.includes('secret:round.secret,attemptCounts:contextoAttemptCounts(round)'));
  assert.ok(server.includes('engine.hintWord(round.secret,round.hintIndex||0)'));
});

test('el juego atribuye el modelo FastText SBWC y conserva los avisos de licencia', async () => {
  const engine = await readFile(new URL('../contexto-spanish-engine.mjs', import.meta.url), 'utf8');
  assert.ok(game.includes('https://creativecommons.org/licenses/by/4.0/'));
  assert.ok(game.includes('https://github.com/dccuchile/spanish-word-embeddings'));
  assert.ok(game.includes('Jorge Pérez'));
  assert.ok(engine.includes('fasttext-sbwc.vec.gz'));
  assert.ok(engine.includes('DIMENSIONS = 300'));
  assert.ok(engine.includes('CC-BY-4.0'));
});
