// Seed the public graph with load test documents, straight into the triplestore (no deltas).
// usage: k6 run --iterations 1 -e DOCS=20000 seed.js
import http from 'k6/http';
import exec from 'k6/execution';

const DOCS = Number(__ENV.DOCS || 20000);
const CHUNK = 50; // Virtuoso rejects much larger INSERT DATA blocks
const GRAPH = 'http://mu.semte.ch/graphs/public';
const STORE = 'http://triplestore:8890/sparql';
const WORDS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive',
  'budget', 'council', 'decision', 'meeting', 'policy', 'river', 'school', 'street', 'tender'];

const word = (i) => WORDS[i % WORDS.length];

function update(query) {
  const res = http.post(STORE, { update: query }, { timeout: '300s' });
  if (res.status !== 200) exec.test.abort(`store update failed: ${res.status} ${res.body}`);
}

export default function () {
  // remove earlier load test data in batches: Virtuoso can't delete it in one query
  for (let removed = 1; removed > 0;) {
    const res = http.post(STORE, { query: `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${GRAPH}> { ?s ?p ?o
      FILTER(STRSTARTS(STR(?s), "http://example.org/loadtest/")) } }` },
      { headers: { accept: 'application/sparql-results+json' }, timeout: '300s' });
    removed = Number(res.json('results.bindings.0.n.value'));
    if (removed > 0) update(`DELETE { GRAPH <${GRAPH}> { ?s ?p ?o } } WHERE { SELECT ?s ?p ?o WHERE {
      GRAPH <${GRAPH}> { ?s ?p ?o FILTER(STRSTARTS(STR(?s), "http://example.org/loadtest/")) } } LIMIT 2000 }`);
  }
  for (let start = 0; start < DOCS; start += CHUNK) {
    let triples = '';
    for (let i = start; i < Math.min(start + CHUNK, DOCS); i++) {
      const description = Array.from({ length: 30 }, (_, j) => word(i * 7 + j * 3)).join(' ');
      triples += `<http://example.org/loadtest/doc/${i}> a <http://xmlns.com/foaf/0.1/Document> ;
        <http://purl.org/dc/elements/1.1/title> "${word(i)} ${word(i * 3 + 1)} document ${i}" ;
        <http://purl.org/dc/elements/1.1/description> "${description}" ;
        <http://mu.semte.ch/vocabularies/ext/status> "${['draft', 'final', 'archived'][i % 3]}" ;
        <http://mu.semte.ch/vocabularies/ext/priority> ${i % 5} .\n`;
    }
    update(`INSERT DATA { GRAPH <${GRAPH}> { ${triples} } }`);
  }
  console.log(`seeded ${DOCS} documents`);
}
