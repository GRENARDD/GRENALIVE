// Motor matemático independiente para CHAT EN CONTEXTO.
// No inventa posiciones: solo calcula rankings cuando recibe embeddings reales.
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    throw new TypeError('Los vectores deben ser arrays no vacíos de la misma dimensión.');
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]), y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError('El vector contiene valores no válidos.');
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) throw new TypeError('No se puede comparar un vector vacío.');
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function cleanWord(value) {
  return String(value ?? '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .toLocaleLowerCase('es').replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim().replace(/\\s+/g, ' ');
}

/**
 * Construye posiciones ordinales respecto al vocabulario que sí tiene embeddings.
 * vocabulary: [{ word, embedding }]. No equivale al ranking oficial de Contexto:
 * la posición depende de la cobertura y calidad del diccionario suministrado.
 */
export function rankAgainstVocabulary(secretEmbedding, guesses, vocabulary) {
  if (!Array.isArray(guesses) || !Array.isArray(vocabulary) || vocabulary.length === 0) {
    throw new TypeError('Se necesitan intentos y un vocabulario con embeddings.');
  }
  const catalog = vocabulary.map(item => {
    const word = cleanWord(item?.word);
    if (!word || !Array.isArray(item?.embedding)) return null;
    return { word, score: cosineSimilarity(secretEmbedding, item.embedding) };
  }).filter(Boolean);
  if (!catalog.length) throw new TypeError('El vocabulario no contiene embeddings válidos.');

  catalog.sort((a, b) => b.score - a.score || a.word.localeCompare(b.word, 'es'));
  const positions = new Map();
  let previousScore = null, currentRank = 0;
  catalog.forEach((item, index) => {
    if (previousScore === null || Math.abs(item.score - previousScore) > 1e-10) currentRank = index + 1;
    if (!positions.has(item.word)) positions.set(item.word, { rank: currentRank, score: item.score });
    previousScore = item.score;
  });

  return guesses.map(guess => {
    const word = cleanWord(guess?.word ?? guess);
    const known = positions.get(word);
    if (!known) return { ...((typeof guess === 'object' && guess) ? guess : { word }), rank: null, score: null, status: 'not-in-vocabulary' };
    return { ...((typeof guess === 'object' && guess) ? guess : { word }), rank: known.rank, score: known.score, status: 'ranked' };
  });
}

/** Cliente pequeño de Jina; la clave solo se lee del servidor, nunca del navegador. */
export async function requestJinaEmbeddings(inputs, {
  apiKey = process.env.JINA_API_KEY,
  model = process.env.JINA_EMBEDDING_MODEL || 'jina-embeddings-v5-text-small',
  fetchImpl = fetch,
  task = 'text-matching'
} = {}) {
  if (!apiKey) {
    const error = new Error('Falta configurar JINA_API_KEY en el servidor.');
    error.code = 'JINA_NOT_CONFIGURED';
    throw error;
  }
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.some(x => !String(x ?? '').trim())) {
    throw new TypeError('La solicitud debe contener palabras no vacías.');
  }
  const response = await fetchImpl('https://api.jina.ai/v1/embeddings', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, task, input: inputs.map(text => String(text).trim()), normalized: true })
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    const error = new Error('Jina API respondió HTTP ' + response.status + (detail ? ': ' + detail : ''));
    error.statusCode = response.status;
    throw error;
  }
  const payload = await response.json();
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  if (rows.length !== inputs.length || rows.some(row => !Array.isArray(row?.embedding))) {
    throw new Error('Jina devolvió una respuesta de embeddings incompleta o inválida.');
  }
  return rows.sort((a, b) => Number(a.index) - Number(b.index)).map(row => row.embedding);
}
