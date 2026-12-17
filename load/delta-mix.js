// High delta load combined with search load, plus an index freshness probe.
//
// scenarios:
//   search  constant SEARCH_RPS searches/s
//   deltas  delta messages ramping 20 -> DELTA_RPS/s; each re-asserts the title of 5 seeded documents
//           (triples that exist in the store, so each one queues a real index update)
//   bulk    every 15s an import: BULK_DOCS new documents written to the store + their delta
//   probe   every 5s a new document in the store + its delta, then time until it is searchable
//
// needs the seeded documents from seed.js
import http from 'k6/http';
import { sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const SEARCH_RPS = Number(__ENV.SEARCH_RPS || 100);
const DELTA_RPS = Number(__ENV.DELTA_RPS || 200);
const BULK_DOCS = Number(__ENV.BULK_DOCS || 1000);
const DOCS = Number(__ENV.DOCS || 20000);
const MINUTES = Number(__ENV.MINUTES || 6);
const D = `${MINUTES * 60}s`;

const GROUPS = { 'mu-auth-allowed-groups': JSON.stringify([{ name: 'public', variables: [] }]) };
const JSON_HEADERS = { 'content-type': 'application/json' };
const GRAPH = 'http://mu.semte.ch/graphs/public';
const STORE = 'http://triplestore:8890/sparql';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const DOCUMENT = 'http://xmlns.com/foaf/0.1/Document';
const TITLE = 'http://purl.org/dc/elements/1.1/title';
const TERMS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive', 'budget'];

const searchDuration = new Trend('search_duration', true);
const searchFailed = new Rate('search_failed');
const deltaDuration = new Trend('delta_post_duration', true);
const deltaFailed = new Rate('delta_post_failed');
const indexLag = new Trend('index_lag', true);
const probeTimeouts = new Counter('probe_timeouts');

export const options = {
  scenarios: {
    search: { executor: 'constant-arrival-rate', rate: SEARCH_RPS, timeUnit: '1s', duration: D,
              preAllocatedVUs: 100, maxVUs: 600, exec: 'search' },
    deltas: { executor: 'ramping-arrival-rate', startRate: 20, timeUnit: '1s',
              stages: [{ target: DELTA_RPS, duration: `${MINUTES * 40}s` }, { target: DELTA_RPS, duration: `${MINUTES * 20}s` }],
              preAllocatedVUs: 50, maxVUs: 600, exec: 'delta' },
    bulk: { executor: 'constant-arrival-rate', rate: 1, timeUnit: '15s', duration: D,
            preAllocatedVUs: 2, maxVUs: 10, exec: 'bulk' },
    probe: { executor: 'constant-vus', vus: 1, duration: D, gracefulStop: '5m', exec: 'probe' },
  },
};

const literal = (value) => ({ type: 'literal', value });
const uri = (value) => ({ type: 'uri', value });
const triple = (s, p, o) => ({ subject: uri(s), predicate: uri(p), object: o });
const randomWord = (n) => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');

function postDelta(changesets, name) {
  const res = http.post('http://search/update', JSON.stringify(changesets),
    { headers: JSON_HEADERS, timeout: '60s', tags: { name } });
  deltaDuration.add(res.timings.duration, { kind: name });
  deltaFailed.add(res.status !== 200 && res.status !== 204, { kind: name });
}

function storeUpdate(query) {
  return http.post(STORE, { update: query }, { timeout: '120s', tags: { name: 'store' } });
}

export function search() {
  const term = TERMS[Math.floor(Math.random() * TERMS.length)];
  const res = http.get(`http://search/documents/search?filter[title]=${term}&page[size]=10`,
    { headers: GROUPS, timeout: '60s', tags: { name: 'search' } });
  searchDuration.add(res.timings.duration);
  searchFailed.add(res.status !== 200);
}

// titles as written by seed.js, so the delta handler finds the inserted triples in the store
const SEED_WORDS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive',
  'budget', 'council', 'decision', 'meeting', 'policy', 'river', 'school', 'street', 'tender'];
const seedWord = (i) => SEED_WORDS[i % SEED_WORDS.length];
const seedTitle = (i) => `${seedWord(i)} ${seedWord(i * 3 + 1)} document ${i}`;

export function delta() {
  const inserts = [];
  for (let i = 0; i < 5; i++) {
    const n = Math.floor(Math.random() * DOCS);
    inserts.push(triple(`http://example.org/loadtest/doc/${n}`, TITLE, literal(seedTitle(n))));
  }
  postDelta([{ inserts, deletes: [] }], 'delta');
}

export function bulk() {
  const batch = `${Date.now()}${randomWord(4)}`;
  const chunks = [];
  let data = '';
  const inserts = [];
  for (let i = 0; i < BULK_DOCS; i++) {
    const s = `http://example.org/loadtest/bulk/${batch}/${i}`;
    const title = `imported ${TERMS[i % TERMS.length]} ${batch} ${i}`;
    data += `<${s}> a <${DOCUMENT}> ; <${TITLE}> "${title}" .\n`;
    if ((i + 1) % 100 === 0) { chunks.push(data); data = ''; }
    inserts.push(triple(s, RDF_TYPE, uri(DOCUMENT)), triple(s, TITLE, literal(title)));
  }
  if (data) chunks.push(data);
  for (const chunk of chunks) storeUpdate(`INSERT DATA { GRAPH <${GRAPH}> { ${chunk} } }`);
  postDelta([{ inserts, deletes: [] }], 'bulk');
}

export function probe() {
  const token = randomWord(14);
  const s = `http://example.org/loadtest/probe/${token}`;
  storeUpdate(`INSERT DATA { GRAPH <${GRAPH}> { <${s}> a <${DOCUMENT}> ; <${TITLE}> "probe ${token}" } }`);
  const start = Date.now();
  postDelta([{ inserts: [triple(s, RDF_TYPE, uri(DOCUMENT)), triple(s, TITLE, literal(`probe ${token}`))], deletes: [] }], 'probe');
  while (Date.now() - start < 240000) {
    const res = http.get(`http://search/documents/search?filter[title]=${token}`,
      { headers: GROUPS, timeout: '60s', tags: { name: 'probe-search' } });
    if (res.status === 200 && res.json('count') > 0) {
      indexLag.add(Date.now() - start);
      sleep(5);
      return;
    }
    sleep(0.5);
  }
  probeTimeouts.add(1);
}
