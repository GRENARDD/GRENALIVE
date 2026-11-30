import { createWriteStream, createReadStream } from 'node:fs';
import { readFile, writeFile, stat, rename, unlink, mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { finished, pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';

const MODEL_URL = 'https://users.dcc.uchile.cl/~jperez/word-embeddings/fasttext-sbwc.vec.gz';
const DIMENSIONS = 300;
const MODEL_VERSION = 1;
const MODEL_NAME = 'contexto-es-fasttext-sbwc-v1';

function normalizeSpanishWord(value) {
  return String(value ?? '').normalize('NFC').toLocaleLowerCase('es').trim();
}

function validSpanishToken(word) {
  return /^[a-záéíóúüñ]{1,40}$/u.test(word);
}

async function downloadModel(file) {
  const response = await fetch(MODEL_URL, {
    signal: AbortSignal.timeout(30 * 60 * 1000),
    headers: { 'user-agent': 'GRENA-Live-ChatEnContexto/1.0' }
  });
  if (!response.ok || !response.body) {
    throw new Error('No se pudo descargar el modelo español FastText (HTTP ' + response.status + ').');
  }
  const temp = file + '.download';
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function buildCompactModel(gzipFile, wordsFile, vectorsFile, metaFile) {
  const words = [];
  const seen = new Set();
  const output = createWriteStream(vectorsFile + '.tmp', { highWaterMark: 1024 * 1024 });
  let headerRead = false;
  let sourceCount = 0;
  try {
    const input = createReadStream(gzipFile).pipe(createGunzip());
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!headerRead) {
        headerRead = true;
        const header = line.trim().split(/\s+/);
        if (Number(header[1]) !== DIMENSIONS) throw new Error('El modelo descargado no tiene vectores de 300 dimensiones.');
        sourceCount = Number(header[0]) || 0;
        continue;
      }
      const split = line.trim().split(/\s+/);
      if (split.length !== DIMENSIONS + 1) continue;
      const word = normalizeSpanishWord(split[0]);
      if (!validSpanishToken(word) || seen.has(word)) continue;
      const values = new Float32Array(DIMENSIONS);
      let norm = 0, valid = true;
      for (let i = 0; i < DIMENSIONS; i++) {
        const value = Number(split[i + 1]);
        if (!Number.isFinite(value)) { valid = false; break; }
        values[i] = value;
        norm += value * value;
      }
      if (!valid || norm <= 0) continue;
      const scale = 127 / Math.sqrt(norm);
      const packed = Buffer.allocUnsafe(DIMENSIONS);
      for (let i = 0; i < DIMENSIONS; i++) packed[i] = Math.max(-127, Math.min(127, Math.round(values[i] * scale))) & 255;
      if (!output.write(packed)) await once(output, 'drain');
      words.push(word);
      seen.add(word);
    }
    output.end();
    await finished(output);
    if (words.length < 50000) throw new Error('El vocabulario español generado está incompleto (' + words.length + ' palabras).');
    await writeFile(wordsFile + '.tmp', JSON.stringify(words), 'utf8');
    await rename(vectorsFile + '.tmp', vectorsFile);
    await rename(wordsFile + '.tmp', wordsFile);
    await writeFile(metaFile, JSON.stringify({
      version: MODEL_VERSION, source: 'FastText SBWC · Spanish Billion Word Corpus',
      sourceVectors: sourceCount, indexedWords: words.length, dimensions: DIMENSIONS,
      vectorEncoding: 'normalized-int8', license: 'CC-BY-4.0', createdAt: new Date().toISOString()
    }), 'utf8');
  } catch (error) {
    output.destroy();
    await unlink(vectorsFile + '.tmp').catch(() => {});
    await unlink(wordsFile + '.tmp').catch(() => {});
    throw error;
  }
}

export async function loadSpanishWordEngine(dataDir) {
  await mkdir(dataDir, { recursive: true });
  const wordsFile = join(dataDir, MODEL_NAME + '.words.json');
  const vectorsFile = join(dataDir, MODEL_NAME + '.vectors.i8');
  const metaFile = join(dataDir, MODEL_NAME + '.meta.json');
  const gzipFile = join(dataDir, MODEL_NAME + '.vec.gz');
  let meta = null;
  try {
    meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const wordsStat = await stat(wordsFile);
    const vectorsStat = await stat(vectorsFile);
    const savedWords = JSON.parse(await readFile(wordsFile, 'utf8'));
    if (meta.version !== MODEL_VERSION || meta.dimensions !== DIMENSIONS ||
        !Array.isArray(savedWords) || savedWords.length !== meta.indexedWords ||
        vectorsStat.size !== meta.indexedWords * DIMENSIONS || wordsStat.size < 1000) meta = null;
  } catch { meta = null; }
  if (!meta) {
    await downloadModel(gzipFile);
    await buildCompactModel(gzipFile, wordsFile, vectorsFile, metaFile);
    await unlink(gzipFile).catch(() => {});
    meta = JSON.parse(await readFile(metaFile, 'utf8'));
  }
  const words = JSON.parse(await readFile(wordsFile, 'utf8'));
  const vectors = await readFile(vectorsFile);
  if (vectors.length !== words.length * DIMENSIONS) throw new Error('El índice semántico español está dañado; vuelve a descargar el modelo.');
  const wordToIndex = new Map(words.map((word, index) => [word, index]));
  const rankCache = new Map();

  function rankingFor(secretValue) {
    const secret = normalizeSpanishWord(secretValue);
    const secretIndex = wordToIndex.get(secret);
    if (secretIndex === undefined) {
      const error = new Error('La palabra secreta no está en el vocabulario español del motor. Elige otra palabra reconocida.');
      error.code = 'CONTEXTO_WORD_UNKNOWN';
      throw error;
    }
    if (rankCache.has(secret)) {
      const cached = rankCache.get(secret);
      rankCache.delete(secret);
      rankCache.set(secret, cached);
      return cached;
    }
    const secretOffset = secretIndex * DIMENSIONS;
    const scores = new Int32Array(words.length);
    const order = new Array(words.length);
    for (let index = 0; index < words.length; index++) {
      const offset = index * DIMENSIONS;
      let dot = 0;
      for (let j = 0; j < DIMENSIONS; j++) {
        dot += (vectors[offset + j] > 127 ? vectors[offset + j] - 256 : vectors[offset + j]) *
               (vectors[secretOffset + j] > 127 ? vectors[secretOffset + j] - 256 : vectors[secretOffset + j]);
      }
      scores[index] = dot;
      order[index] = index;
    }
    order.sort((a, b) => a === b ? 0 : a === secretIndex ? -1 : b === secretIndex ? 1 : scores[b] - scores[a] || a - b);
    const ranks = new Uint32Array(words.length);
    for (let i = 0; i < order.length; i++) ranks[order[i]] = i + 1;
    const entry = { ranks, secretIndex };
    rankCache.set(secret, entry);
    while (rankCache.size > 3) rankCache.delete(rankCache.keys().next().value);
    return entry;
  }

  return {
    vocabularySize: words.length,
    source: meta.source,
    license: meta.license,
    rank(secretValue, guessValue) {
      const guess = normalizeSpanishWord(guessValue);
      if (!validSpanishToken(guess)) {
        const error = new Error('La palabra debe contener únicamente letras en español.');
        error.code = 'CONTEXTO_WORD_INVALID';
        throw error;
      }
      const guessIndex = wordToIndex.get(guess);
      if (guessIndex === undefined) {
        const error = new Error('La palabra no está reconocida en el vocabulario español.');
        error.code = 'CONTEXTO_WORD_UNKNOWN';
        throw error;
      }
      const { ranks } = rankingFor(secretValue);
      return { rank: ranks[guessIndex], vocabularySize: words.length, lemma: guess };
    },
    randomWord(excluded = []) {
      const blocked = new Set([...excluded].map(normalizeSpanishWord));
      if (blocked.size >= words.length) blocked.clear();
      // Uniforme sobre el vocabulario indexado; el servidor mantiene secreta la selección.
      for (let attempt = 0; attempt < 128; attempt++) {
        const candidate = words[randomInt(words.length)];
        if (!blocked.has(candidate)) return candidate;
      }
      const start = randomInt(words.length);
      for (let offset = 0; offset < words.length; offset++) {
        const candidate = words[(start + offset) % words.length];
        if (!blocked.has(candidate)) return candidate;
      }
      return words[start];
    },
    hintWord(secretValue, level = 0) {
      const { ranks } = rankingFor(secretValue);
      const targets = [100, 500, 2000, 5000, 10000];
      const target = Math.min(words.length, targets[Math.max(0, Math.min(targets.length - 1, Number(level) || 0))]);
      let bestIndex = 0, bestDistance = Number.POSITIVE_INFINITY;
      for (let index = 0; index < ranks.length; index++) {
        const distance = Math.abs(ranks[index] - target);
        if (distance < bestDistance && index !== wordToIndex.get(normalizeSpanishWord(secretValue))) {
          bestDistance = distance; bestIndex = index;
          if (distance === 0) break;
        }
      }
      return words[bestIndex];
    },
    hasWord(value) { return wordToIndex.has(normalizeSpanishWord(value)); }
  };
}
