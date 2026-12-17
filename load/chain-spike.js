// A spike of concurrent searches through the dispatcher, between periods of normal load.
//   before  SEARCH_RPS searches/s for 30s
//   spike   SPIKE_VUS searches in flight at once for 20s
//   after   SEARCH_RPS searches/s for 90s: does search recover once the dispatcher holds many connections?
import http from 'k6/http';
import { Trend, Rate } from 'k6/metrics';

const SEARCH_RPS = Number(__ENV.SEARCH_RPS || 100);
const SPIKE_VUS = Number(__ENV.SPIKE_VUS || 300);
const GROUPS = { 'mu-auth-allowed-groups': JSON.stringify([{ name: 'public', variables: [] }]) };
const TERMS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'archive', 'budget'];
const duration = new Trend('search_duration', true);
const failed = new Rate('search_failed');

export const options = {
  scenarios: {
    before: { executor: 'constant-arrival-rate', rate: SEARCH_RPS, timeUnit: '1s', duration: '30s',
              preAllocatedVUs: 50, maxVUs: 600, tags: { phase: 'before' } },
    spike: { executor: 'constant-vus', vus: SPIKE_VUS, duration: '20s', startTime: '30s', tags: { phase: 'spike' } },
    after: { executor: 'constant-arrival-rate', rate: SEARCH_RPS, timeUnit: '1s', duration: '90s', startTime: '50s',
             preAllocatedVUs: 50, maxVUs: 600, tags: { phase: 'after' } },
  },
  thresholds: Object.fromEntries(['before', 'spike', 'after'].flatMap((p) =>
    [[`search_duration{phase:${p}}`, ['p(95)>=0']], [`search_failed{phase:${p}}`, ['rate>=0']]])),
};

export default function () {
  const term = TERMS[Math.floor(Math.random() * TERMS.length)];
  const res = http.get(`http://dispatcher/documents/search?filter[title]=${term}&page[size]=10`,
    { headers: GROUPS, timeout: '60s' });
  duration.add(res.timings.duration);
  failed.add(res.status !== 200);
}
