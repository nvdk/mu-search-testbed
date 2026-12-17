import http from 'k6/http';
import { check } from 'k6';
const GROUPS = JSON.stringify([{ name: 'public', variables: [] }]);
export const options = { discardResponseBodies: true, scenarios: { burst: { executor: 'constant-vus', vus: 950, duration: '40s' } } };
export default function () {
  const res = http.get('http://search/documents/search?filter[title]=report',
    { headers: { 'mu-auth-allowed-groups': GROUPS }, timeout: '30s' });
  check(res, { 'search 200': (r) => r.status === 200 });
}
