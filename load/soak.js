import http from 'k6/http';
import { check } from 'k6';

const GROUPS = JSON.stringify([{ name: 'public', variables: [] }]);
const TERMS = ['giraffe', 'report', 'migration', 'zephyr', 'nebula', 'data', 'open', 'x'];

export const options = {
  scenarios: {
    search: { executor: 'constant-arrival-rate', rate: 100, timeUnit: '1s', duration: '10m',
              preAllocatedVUs: 50, maxVUs: 300, exec: 'default' },
    update: { executor: 'constant-arrival-rate', rate: 5, timeUnit: '1s', duration: '10m',
              preAllocatedVUs: 5, maxVUs: 50, exec: 'delta' },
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
