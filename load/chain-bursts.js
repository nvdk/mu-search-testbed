// Write bursts through the full chain, under steady search load:
//   writes   sparql-parser (sudo) -> deltas -> delta-notifier (2s batches) -> search /update
//   searches dispatcher -> search
//
//   search  constant SEARCH_RPS searches/s through the dispatcher, tagged by phase (burst/quiet)
//   burstN  BURSTS bursts of BURST_SECONDS, QUIET_SECONDS apart: WRITE_RPS updates/s,
//           each changing the title of DOCS_PER_WRITE seeded documents
//   probe   every 5s a new document written through sparql-parser; logs "LAG <seconds into run> <ms>"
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
const WRITE_RPS = Number(__ENV.WRITE_RPS || 20);
const DOCS_PER_WRITE = Number(__ENV.DOCS_PER_WRITE || 5);
const DOCS = Number(__ENV.DOCS || 20000);
const TOTAL_SECONDS = BURSTS * (BURST_SECONDS + QUIET_SECONDS);

const SPARQL = 'http://database:8890/sparql';
const SEARCH = 'http://dispatcher/documents/search';
const GROUPS = { 'mu-auth-allowed-groups': JSON.stringify([{ name: 'public', variables: [] }]) };
const GRAPH = 'http://mu.semte.ch/graphs/public';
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
const writeDuration = new Trend('write_duration', true);
const writeFailed = new Rate('write_failed');
const indexLag = new Trend('index_lag', true);
const probeTimeouts = new Counter('probe_timeouts');

const scenarios = {
  search: { executor: 'constant-arrival-rate', rate: SEARCH_RPS, timeUnit: '1s', duration: `${TOTAL_SECONDS}s`,
            preAllocatedVUs: 100, maxVUs: 600, exec: 'search' },
  probe: { executor: 'constant-vus', vus: 1, duration: `${TOTAL_SECONDS}s`, gracefulStop: '5m', exec: 'probe' },
};
for (let b = 0; b < BURSTS; b++) {
  scenarios[`burst${b + 1}`] = { executor: 'constant-arrival-rate', rate: WRITE_RPS, timeUnit: '1s',
    duration: `${BURST_SECONDS}s`, startTime: `${b * (BURST_SECONDS + QUIET_SECONDS)}s`,
    preAllocatedVUs: 20, maxVUs: 200, exec: 'burst' };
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

const randomWord = (n) => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const secondsIntoRun = () => (Date.now() - exec.scenario.startTime) / 1000;
const phase = () => (secondsIntoRun() % (BURST_SECONDS + QUIET_SECONDS) < BURST_SECONDS ? 'burst' : 'quiet');

function update(query, name) {
  const res = http.post(SPARQL, { update: query },
    { headers: { 'mu-auth-sudo': 'true' }, timeout: '60s', tags: { name } });
  writeDuration.add(res.timings.duration, { kind: name });
  writeFailed.add(res.status !== 200, { kind: name });
  return res;
}

export function search() {
  const term = TERMS[Math.floor(Math.random() * TERMS.length)];
  const res = http.get(`${SEARCH}?filter[title]=${term}&page[size]=10`,
    { headers: GROUPS, timeout: '60s', tags: { name: 'search' } });
  const tags = { phase: phase() };
  searchDuration.add(res.timings.duration, tags);
  searchFailed.add(res.status !== 200, tags);
}

// change the title of a few seeded documents, keeping their seed words searchable
export function burst() {
  const ops = [];
  for (let i = 0; i < DOCS_PER_WRITE; i++) {
    const n = Math.floor(Math.random() * DOCS);
    const s = `<http://example.org/loadtest/doc/${n}>`;
    ops.push(`DELETE { GRAPH <${GRAPH}> { ${s} <${TITLE}> ?o } } WHERE { GRAPH <${GRAPH}> { ${s} <${TITLE}> ?o } }`);
    ops.push(`INSERT DATA { GRAPH <${GRAPH}> { ${s} <${TITLE}> "${seedTitle(n)} rev ${randomWord(6)}" } }`);
  }
  update(ops.join(' ;\n'), 'burst');
}

export function probe() {
  const token = randomWord(14);
  const s = `http://example.org/loadtest/probe/${token}`;
  const start = Date.now();
  const at = secondsIntoRun();
  update(`INSERT DATA { GRAPH <${GRAPH}> { <${s}> a <${DOCUMENT}> ; <${TITLE}> "probe ${token}" } }`, 'probe');
  while (Date.now() - start < 240000) {
    const res = http.get(`${SEARCH}?filter[title]=${token}`,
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
