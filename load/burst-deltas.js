// Delta bursts as the delta-notifier sends them, under steady search load.
//
//   search  constant SEARCH_RPS searches/s, tagged by phase (burst/quiet)
//   burstN  BURSTS bursts of BURST_SECONDS, QUIET_SECONDS apart: one delta message every 2s
//           (the notifier's grace period), re-asserting the title of BURST_SUBJECTS / (BURST_SECONDS / 2)
//           seeded documents per message, so every subject queues a real index update
//   probe   every 5s a new document in the store + its delta; logs "LAG <seconds into run> <ms>"
//
// needs the seeded documents from seed.js
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { Trend, Rate, Counter } from 'k6/metrics';

const SEARCH_RPS = Number(__ENV.SEARCH_RPS || 100);
const BURSTS = Number(__ENV.BURSTS || 3);
const BURST_SECONDS = Number(__ENV.BURST_SECONDS || 60);
const QUIET_SECONDS = Number(__ENV.QUIET_SECONDS || 120);
const BURST_SUBJECTS = Number(__ENV.BURST_SUBJECTS || 5000);
const DOCS = Number(__ENV.DOCS || 20000);
const TOTAL_SECONDS = BURSTS * (BURST_SECONDS + QUIET_SECONDS);
const PER_MESSAGE = Math.ceil(BURST_SUBJECTS / (BURST_SECONDS / 2));

const GROUPS = { 'mu-auth-allowed-groups': JSON.stringify([{ name: 'public', variables: [] }]) };
const GRAPH = 'http://mu.semte.ch/graphs/public';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const DOCUMENT = 'http://xmlns.com/foaf/0.1/Document';
const TITLE = 'http://purl.org/dc/elements/1.1/title';
const TERMS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive', 'budget'];
// titles as written by seed.js
const SEED_WORDS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive',
  'budget', 'council', 'decision', 'meeting', 'policy', 'river', 'school', 'street', 'tender'];
const seedWord = (i) => SEED_WORDS[i % SEED_WORDS.length];
const seedTitle = (i) => `${seedWord(i)} ${seedWord(i * 3 + 1)} document ${i}`;

const searchDuration = new Trend('search_duration', true);
const searchFailed = new Rate('search_failed');
const deltaDuration = new Trend('delta_post_duration', true);
const deltaFailed = new Rate('delta_post_failed');
const indexLag = new Trend('index_lag', true);
const probeTimeouts = new Counter('probe_timeouts');

const scenarios = {
  search: { executor: 'constant-arrival-rate', rate: SEARCH_RPS, timeUnit: '1s', duration: `${TOTAL_SECONDS}s`,
            preAllocatedVUs: 100, maxVUs: 600, exec: 'search' },
  probe: { executor: 'constant-vus', vus: 1, duration: `${TOTAL_SECONDS}s`, gracefulStop: '5m', exec: 'probe' },
};
for (let b = 0; b < BURSTS; b++) {
  scenarios[`burst${b + 1}`] = { executor: 'constant-arrival-rate', rate: 1, timeUnit: '2s',
    duration: `${BURST_SECONDS}s`, startTime: `${b * (BURST_SECONDS + QUIET_SECONDS)}s`,
    preAllocatedVUs: 5, maxVUs: 50, exec: 'burst' };
}

export const options = {
  scenarios,
  // thresholds only to get per-phase numbers in the summary
  thresholds: {
    'search_duration{phase:burst}': ['p(95)>=0'],
    'search_duration{phase:quiet}': ['p(95)>=0'],
    'search_failed{phase:burst}': ['rate>=0'],
    'search_failed{phase:quiet}': ['rate>=0'],
  },
};

const literal = (value) => ({ type: 'literal', value });
const uri = (value) => ({ type: 'uri', value });
const triple = (s, p, o) => ({ subject: uri(s), predicate: uri(p), object: o });
const randomWord = (n) => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const secondsIntoRun = () => (Date.now() - exec.scenario.startTime) / 1000;
const phase = () => (secondsIntoRun() % (BURST_SECONDS + QUIET_SECONDS) < BURST_SECONDS ? 'burst' : 'quiet');

function postDelta(changesets, name) {
  const res = http.post('http://search/update', JSON.stringify(changesets),
    { headers: { 'content-type': 'application/json' }, timeout: '60s', tags: { name } });
  deltaDuration.add(res.timings.duration, { kind: name });
  deltaFailed.add(res.status !== 200 && res.status !== 204, { kind: name });
}

export function search() {
  const term = TERMS[Math.floor(Math.random() * TERMS.length)];
  const res = http.get(`http://search/documents/search?filter[title]=${term}&page[size]=10`,
    { headers: GROUPS, timeout: '60s', tags: { name: 'search' } });
  const tags = { phase: phase() };
  searchDuration.add(res.timings.duration, tags);
  searchFailed.add(res.status !== 200, tags);
}

export function burst() {
  const inserts = [];
  for (let i = 0; i < PER_MESSAGE; i++) {
    const n = Math.floor(Math.random() * DOCS);
    inserts.push(triple(`http://example.org/loadtest/doc/${n}`, TITLE, literal(seedTitle(n))));
  }
  postDelta([{ inserts, deletes: [] }], 'burst');
}

export function probe() {
  const token = randomWord(14);
  const s = `http://example.org/loadtest/probe/${token}`;
  http.post('http://triplestore:8890/sparql',
    { update: `INSERT DATA { GRAPH <${GRAPH}> { <${s}> a <${DOCUMENT}> ; <${TITLE}> "probe ${token}" } }` },
    { timeout: '120s', tags: { name: 'store' } });
  const start = Date.now();
  const at = secondsIntoRun();
  postDelta([{ inserts: [triple(s, RDF_TYPE, uri(DOCUMENT)), triple(s, TITLE, literal(`probe ${token}`))], deletes: [] }], 'probe');
  while (Date.now() - start < 240000) {
    const res = http.get(`http://search/documents/search?filter[title]=${token}`,
      { headers: GROUPS, timeout: '60s', tags: { name: 'probe-search' } });
    if (res.status === 200 && res.json('count') > 0) {
      indexLag.add(Date.now() - start);
      console.log(`LAG ${at.toFixed(0)} ${Date.now() - start}`);
      sleep(5);
      return;
    }
    sleep(0.5);
  }
  console.log(`LAG ${at.toFixed(0)} timeout`);
  probeTimeouts.add(1);
}
