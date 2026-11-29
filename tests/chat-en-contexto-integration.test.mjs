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
  assert.match(panel, /window\.open\("\/chat-en-contexto\.html"/);
});

test('el juego recibe los mensajes reales del multichat y filtra las cuatro plataformas', () => {
  assert.match(game, /\/chat-ws/);
  for (const platform of ['tiktok', 'twitch', 'kick', 'youtube']) {
    assert.match(game, new RegExp(platform));
  }
  assert.match(game, /if\(!active\|\|!platforms\.includes/);
});

test('la ronda bloquea duplicados, detecta la palabra exacta y conserva ranking de sesión', () => {
  assert.match(game, /seen\.has\(key\)/);
  assert.match(game, /normalize\(secret\)===key/);
  assert.match(game, /const wins=new Map\(\)/);
  assert.match(game, /Ranking del directo/);
});

test('la ronda incluye pista a 15 minutos, siguiente ronda automática y rendición', () => {
  assert.match(game, /value="15" selected/);
  assert.match(game, /id="autoNext" checked/);
  assert.match(game, /id="surrender"/);\n  assert.match(game, />Rendirse<\\/button>/);\n  assert.match(game, /normalize\\(x\\.hint\\)/);
  assert.match(game, /endRound\('surrender'\)/);
});

test('OBS utiliza token privado y la página está autorizada como fuente pública OBS', () => {
  assert.match(game, /\/api\/obs-token/);
  assert.match(game, /obsToken.*\/chat-ws/);
  assert.match(server, /'\/chat-en-contexto\.html'/);
});
