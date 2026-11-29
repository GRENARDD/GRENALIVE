# GREÑA Live — motor de Chat en Contexto

El motor semántico local utiliza los embeddings FastText del Spanish Billion Word Corpus (SBWC), preparados por Jorge Pérez a partir de un corpus en español.

- Recurso: https://github.com/dccuchile/spanish-word-embeddings
- Descarga utilizada: https://users.dcc.uchile.cl/~jperez/word-embeddings/fasttext-sbwc.vec.gz
- Cobertura publicada del modelo: 855.380 vectores de 300 dimensiones.
- Licencia de los embeddings FastText SBWC: Creative Commons Attribution 4.0 International (CC BY 4.0).
- Atribución: Jorge Pérez, FastText embeddings from the Spanish Billion Word Corpus; Spanish Billion Word Corpus, Cristian Cardellino.
- Enlace de licencia: https://creativecommons.org/licenses/by/4.0/

GREÑA Live transforma los vectores descargados a vectores normalizados cuantizados a int8 para reducir el uso de disco y memoria. El índice local descarta entradas que no sean tokens alfabéticos. El corpus es español, pero, como cualquier corpus web, puede contener préstamos lingüísticos, nombres propios o ruido residual; no constituye un diccionario normativo exhaustivo del idioma.
