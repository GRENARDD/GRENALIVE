import test from 'node:test';
import assert from 'node:assert/strict';
import { cosineSimilarity, rankAgainstVocabulary, requestJinaEmbeddings } from '../contexto-semantic.mjs';

test('cosineSimilarity compara vectores y rechaza dimensiones incompatibles', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]), /misma dimensión/);
});

test('rankAgainstVocabulary asigna posiciones reales según similitud y conserva intentos desconocidos', () => {
  const vocabulary = [
    { word: 'queso', embedding: [1, 0] },
    { word: 'leche', embedding: [0.8, 0.2] },
    { word: 'perro', embedding: [0, 1] }
  ];
  const result = rankAgainstVocabulary([1, 0], [{ word: 'LECHE' }, { word: 'queso' }, { word: 'mascarpone' }], vocabulary);
  assert.equal(result[0].rank, 2);
  assert.equal(result[1].rank, 1);
  assert.equal(result[2].rank, null);
  assert.equal(result[2].status, 'not-in-vocabulary');
});

test('requestJinaEmbeddings nunca llama a la API si no hay clave', async () => {
  await assert.rejects(
    requestJinaEmbeddings(['queso'], { apiKey: '', fetchImpl: async () => { throw new Error('No debe ejecutarse'); } }),
    /JINA_API_KEY/
  );
});

test('requestJinaEmbeddings ordena los vectores por índice de respuesta', async () => {
  const vectors = await requestJinaEmbeddings(['queso', 'leche'], {
    apiKey: 'test-key',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] }
      ] })
    })
  });
  assert.deepEqual(vectors, [[1, 0], [0, 1]]);
});
