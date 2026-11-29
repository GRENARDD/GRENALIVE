import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [game, panel, server] = await Promise.all([
  readFile(new URL('../chat-en-contexto.html', import.meta.url), 'utf8'),
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
  readFile(new URL('../server.mjs', import.meta.url), 'utf8')
]);

test('CHAT EN CONTEXTO se abre desde Juegos en una ventana independiente', () => {
  assert.match(panel, /CHAT EN CONTEXTO/);
  assert.match(panel, /window\\.open\\("\\/chat-en-contexto\\.html"/);
});

test('el juego recibe los mensajes reales del multichat y filtra las cuatro plataformas', () => {
  assert.match(game, /\\/chat-ws/);
  for (const platform of ['tiktok', 'twitch', 'kick', 'youtube']) assert.ok(game.includes(platform));
  assert.ok(game.includes('if(!active||!platforms.includes'));
});

test('el juego solo acepta una palabra española y descarta frases, números y mensajes mixtos', () => {
  assert.ok(game.includes("if(!/^[a-záéíóúüñ]{1,40}$/u.test(word))return;"));
  assert.ok(game.includes("const raw=String(m.text||'').trim(),word=normalize(raw)"));
});

test('la ronda bloquea duplicados, detecta la palabra exacta y conserva ranking de sesión', () => {
  assert.ok(game.includes('seen.has(word)'));
  assert.ok(game.includes('normalize(secret)===word'));
  assert.ok(game.includes('const wins=new Map()'));
  assert.ok(game.includes('Ranking del directo'));
});

test('la ronda incluye pista a 15 minutos y rendición', () => {
  assert.ok(game.includes('value="15" selected'));
  assert.ok(game.includes('id="surrender"'));
  assert.ok(game.includes('>Rendirse</button>'));
  assert.ok(game.includes("endRound('surrender')"));
});

test('OBS utiliza token privado y la página está autorizada como fuente pública OBS', () => {
  assert.match(game, /\\/api\\/obs-token/);
  assert.match(game, /obsToken.*\\/chat-ws/);
  assert.match(server, /'\\/chat-en-contexto\\.html'/);
});

test('TOP WINS es un overlay transparente con podio y animaciones de ascenso', async () => {
  const overlay = await readFile(new URL('../chat-en-contexto-ranking.html', import.meta.url), 'utf8');
  assert.ok(overlay.includes('TOP <span>WINS'));
  assert.ok(overlay.includes('background:transparent'));
  assert.ok(overlay.includes('class="podium"'));
  assert.ok(overlay.includes('.item.up{'));
  assert.ok(overlay.includes("up?'up':''"));
  assert.match(overlay, /setInterval\\(poll,1400\\)/);
  assert.match(overlay, /\\/api\\/contexto\\/ranking/);
});

test('el widget se configura desde Widgets con enlace OBS privado y vista previa', async () => {
  const widgets = await readFile(new URL('../widgets.html', import.meta.url), 'utf8');
  assert.ok(widgets.includes('data-widget-module="contexto-ranking"'));
  assert.ok(widgets.includes('contextoRankingUrl'));
  assert.ok(widgets.includes('COPIAR LINK OBS'));
  assert.ok(widgets.includes("contextoRanking=protect('/chat-en-contexto-ranking.html')"));
});

test('la API del ranking exige sesión para publicar y autoriza OBS con token', () => {
  assert.match(server, /pathname==='\\/api\\/contexto\\/ranking'&&req\\.method==='POST'/);
  assert.match(server, /pathname==='\\/api\\/contexto\\/ranking'&&req\\.method==='GET'/);
  assert.ok(server.includes("OBS_PUBLIC_API=new Set(['/api/contexto/ranking'"));
  assert.match(server, /OBS_PUBLIC_PAGES=new Set\\([^\\n]*chat-en-contexto-ranking\\.html/);
});
