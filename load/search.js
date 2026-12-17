import http from 'k6/http';
import { check } from 'k6';

const GROUPS = JSON.stringify([{ name: 'public', variables: [] }]);
const TERMS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'x'];

export const options = {
  discardResponseBodies: true,
  scenarios: {
    search: {
      executor: 'ramping-arrival-rate',
      startRate: 10, timeUnit: '1s', preAllocatedVUs: 50, maxVUs: 200,
      stages: [
        { target: 50, duration: '20s' },
        { target: 100, duration: '20s' },
        { target: 100, duration: '50s' },
      ],
    },
    deltas: {
      executor: 'constant-arrival-rate',
      rate: 5, timeUnit: '1s', duration: '90s', preAllocatedVUs: 5, maxVUs: 20,
      exec: 'delta',
    },
  },
};

export default function () {
  const term = TERMS[Math.floor(Math.random() * TERMS.length)];
  const res = http.get(`http://search/documents/search?filter[title]=${term}`,
    { headers: { 'mu-auth-allowed-groups': GROUPS }, timeout: '30s', tags: { name: 'search' } });
  check(res, { 'search 200': (r) => r.status === 200 });
}

export function delta() {
  const res = http.post('http://search/update', '[]',
    { headers: { 'content-type': 'application/json' }, timeout: '30s', tags: { name: 'update' } });
  check(res, { 'update 200': (r) => r.status === 200 });
}
