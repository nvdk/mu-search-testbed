#!/bin/bash
# Write bursts through the full chain (sparql-parser, delta-notifier, dispatcher), see chain-bursts.js.
#
# usage: [SEARCH_RPS=100] [BURSTS=3] [WRITE_RPS=20] [DOCS_PER_WRITE=5] [CONNECTION_POOL_SIZE=n] load/run-chain.sh IMAGE LABEL UPDATE_THREADS
#
# Every run starts from the same state: seeded documents and no persisted update queue.
# Afterwards it measures how long the update queue takes to drain (a new document becoming searchable).
L=$(cd "$(dirname "$0")" && pwd); T=$(dirname "$L"); IMG=$1; LABEL=$2; THREADS=${3:-4}
R=$L/results; mkdir -p $R && chmod 777 $R
OVERRIDE=$R/$LABEL.override.yml
{ echo "services:"; echo "  search:"; echo "    environment:"; echo "      NUMBER_OF_THREADS: \"$THREADS\""
  [ -n "$CONNECTION_POOL_SIZE" ] && echo "      CONNECTION_POOL_SIZE: \"$CONNECTION_POOL_SIZE\""; } > $OVERRIDE
DC="docker compose -f docker-compose.yml -f $L/override-images.yml -f $L/override-load.yml -f $L/override-chain.yml -f $OVERRIDE"
N=mu-search-testbed-delta-notifier-1
K6="docker run --rm --network mu-search-testbed_default -v $L:/load grafana/k6:latest"
CURL="docker run --rm --network mu-search-testbed_default curlimages/curl:latest -s"
C=mu-search-testbed-search-1
GROUPS='mu-auth-allowed-groups: [{"name":"public","variables":[]}]'
log() { echo "[$LABEL] $*"; }
cd $T

$DC stop search >/dev/null 2>&1
docker run --rm -v $T/data/search:/d alpine rm -f /d/update-handler.store
$K6 run --quiet --iterations 1 /load/seed.js >/dev/null 2>&1 || { log "seeding failed"; exit 1; }

SEARCH_IMAGE=$IMG $DC up -d --force-recreate search delta-notifier dispatcher >/dev/null 2>&1
for i in $(seq 1 40); do
  sleep 2; st=$(docker inspect -f '{{.State.Status}}' $C)
  [ "$st" != running ] && { log "search exited during boot"; docker logs --tail 20 $C; exit 1; }
  curl -sf -m2 localhost:8888/health >/dev/null && { log "up after $((i*2))s"; break; }
done
curl -sf -m2 localhost:8888/health >/dev/null || { log "not healthy after 80s"; exit 1; }
log "$(docker logs $C 2>&1 | grep -oE 'Update handler configured with [0-9]+ threads'), $(docker logs $C 2>&1 | grep -oE 'SPARQL connection pool with [0-9]+ connections')"

: > $R/$LABEL.samples
( while true; do
    pids=$(docker exec $C cat /sys/fs/cgroup/pids.current 2>/dev/null || echo dead)
    heap=$(docker exec $C jcmd 1 GC.heap_info 2>/dev/null | grep -oE 'used [0-9]+K' | head -1 | cut -d' ' -f2)
    queue=$(docker logs --since 15s $C 2>&1 | grep -oE 'Large number of updates \([0-9]+\)' | tail -1 | grep -oE '[0-9]+')
    echo "$(date +%T) pids=$pids heap=$heap queue=${queue:--}" >> $R/$LABEL.samples
    sleep 10
  done ) &
SAMPLER=$!

$K6 run --quiet -e SEARCH_RPS=${SEARCH_RPS:-100} -e BURSTS=${BURSTS:-3} -e WRITE_RPS=${WRITE_RPS:-20} -e DOCS_PER_WRITE=${DOCS_PER_WRITE:-5} \
  --summary-export /load/results/$LABEL.summary.json /load/chain-bursts.js > $R/$LABEL.k6.txt 2>&1

# drain: how long until a document written now becomes searchable
token="drain$(tr -dc a-z </dev/urandom | head -c 12)"; s="http://example.org/loadtest/probe/$token"; start=$(date +%s)
$CURL -o /dev/null -X POST http://database:8890/sparql -H 'mu-auth-sudo: true' --data-urlencode "update=INSERT DATA { GRAPH <http://mu.semte.ch/graphs/public> { <$s> a <http://xmlns.com/foaf/0.1/Document> ; <http://purl.org/dc/elements/1.1/title> \"probe $token\" } }"
drain="not indexed after 10 min"
while [ $(( $(date +%s) - start )) -lt 600 ]; do
  n=$(curl -s -g -m 30 "localhost:8889/documents/search?filter[title]=$token" -H "$GROUPS" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("count",0))' 2>/dev/null)
  [ "${n:-0}" -gt 0 ] && { drain=$(( $(date +%s) - start ))s; break; }
  sleep 3
done
kill $SAMPLER

log "queue drained after load: $drain"
log "container: $(docker inspect -f '{{.State.Status}} restarts={{.RestartCount}}' $C), threads peak: $(grep -oE 'pids=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1), max logged queue: $(grep -oE 'queue=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1)"
log "errors in log: $(docker logs $C 2>&1 | grep -cE ' ERROR |Error - |Exception'), pool timeouts: $(docker logs $C 2>&1 | grep -cE 'ConnectionPool::TimeoutError|Waited [0-9.]+ sec')"
log "delta-notifier: $(docker logs $N 2>&1 | grep -ciE 'error|ECONN|timeout|socket hang up') error lines"; docker logs $N 2>&1 | grep -iE 'error|ECONN|timeout|socket hang up' | cut -c1-120 | sort | uniq -c | sort -rn | head -3
docker logs $C 2>&1 | grep -E ' ERROR |Error - ' | sed -E 's/^.*(ERROR|Error - )//' | cut -c1-120 | sort | uniq -c | sort -rn | head -3
python3 - $R/$LABEL.summary.json $R/$LABEL.k6.txt <<'PY'
import json,sys,re
m=json.load(open(sys.argv[1]))['metrics']
def t(name):
    d=m.get(name)
    return f"p50={d['med']:.0f}ms p95={d['p(95)']:.0f}ms max={d['max']:.0f}ms" if d else "n/a"
def r(name):
    d=m.get(name)
    return f"{d['value']*100:.1f}% of {d['passes']+d['fails']}" if d else "n/a"
print(f"search during bursts: {t('search_duration{phase:burst}')} failed={r('search_failed{phase:burst}')}")
print(f"search when quiet:    {t('search_duration{phase:quiet}')} failed={r('search_failed{phase:quiet}')}")
print(f"writes (sparql-parser): {t('write_duration')} failed={r('write_failed')}")
print(f"freshness:            {t('index_lag')} probe timeouts={m.get('probe_timeouts',{}).get('count',0)}")
lags=[(int(a), b) for a,b in re.findall(r'LAG (\d+) (\w+)', open(sys.argv[2]).read())]
print("freshness over time (s into run: lag s):", ' '.join(f"{a}:{'T/O' if b=='timeout' else round(int(b)/1000)}" for a,b in lags[::2]))
PY
