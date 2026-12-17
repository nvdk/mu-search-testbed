#!/bin/bash
# High delta load + search load against the search service, see delta-mix.js.
#
# usage: [SEARCH_RPS=100] [DELTA_RPS=200] [BULK_DOCS=1000] [DOCS=20000] [MINUTES=6] load/run-mix.sh IMAGE LABEL
#
# Every run starts from the same state: seeded documents, no persisted update queue, fresh index.
# Afterwards it measures how long the update queue takes to drain (a new document becoming searchable).
L=$(cd "$(dirname "$0")" && pwd); T=$(dirname "$L"); IMG=$1; LABEL=$2
R=$L/results; mkdir -p $R && chmod 777 $R
DC="docker compose -f docker-compose.yml -f $L/override-images.yml -f $L/override-load.yml"
K6="docker run --rm --network mu-search-testbed_default -v $L:/load grafana/k6:latest"
CURL="docker run --rm --network mu-search-testbed_default curlimages/curl:latest -s"
C=mu-search-testbed-search-1
GROUPS='mu-auth-allowed-groups: [{"name":"public","variables":[]}]'
log() { echo "[$LABEL] $*"; }
cd $T

$DC stop search >/dev/null 2>&1
docker run --rm -v $T/data/search:/d alpine rm -f /d/update-handler.store
$K6 run --quiet --iterations 1 -e DOCS=${DOCS:-20000} /load/seed.js >/dev/null 2>&1 || { log "seeding failed"; exit 1; }
log "seeded ${DOCS:-20000} documents"

SEARCH_IMAGE=$IMG $DC up -d --force-recreate search >/dev/null 2>&1
for i in $(seq 1 40); do
  sleep 2; st=$(docker inspect -f '{{.State.Status}}' $C)
  [ "$st" != running ] && { log "search exited during boot"; docker logs --tail 20 $C; exit 1; }
  curl -sf -m2 localhost:8888/health >/dev/null && { log "up after $((i*2))s"; break; }
done
curl -sf -m2 localhost:8888/health >/dev/null || { log "not healthy after 80s"; exit 1; }

start=$(date +%s)
curl -s -o /dev/null -m 900 -d "" -X POST localhost:8888/document/index -H "$GROUPS"
log "reindex took $(( $(date +%s) - start ))s"

: > $R/$LABEL.samples
( while true; do
    pids=$(docker exec $C cat /sys/fs/cgroup/pids.current 2>/dev/null || echo dead)
    rss=$(docker stats --no-stream --format '{{.MemUsage}}' $C | cut -d/ -f1 | tr -d ' ')
    heap=$(docker exec $C jcmd 1 GC.heap_info 2>/dev/null | grep -oE 'used [0-9]+K' | head -1 | cut -d' ' -f2)
    queue=$(docker logs --since 20s $C 2>&1 | grep -oE 'Large number of updates \([0-9]+\)' | tail -1 | grep -oE '[0-9]+')
    echo "$(date +%T) pids=$pids rss=$rss heap=$heap queue=${queue:--}" >> $R/$LABEL.samples
    sleep 15
  done ) &
SAMPLER=$!

$K6 run --quiet -e SEARCH_RPS=${SEARCH_RPS:-100} -e DELTA_RPS=${DELTA_RPS:-200} -e BULK_DOCS=${BULK_DOCS:-1000} \
  -e DOCS=${DOCS:-20000} -e MINUTES=${MINUTES:-6} --summary-export /load/results/$LABEL.summary.json /load/delta-mix.js > $R/$LABEL.k6.txt 2>&1

# drain: how long until a document written now becomes searchable
token="drain$(tr -dc a-z </dev/urandom | head -c 12)"; s="http://example.org/loadtest/probe/$token"; start=$(date +%s)
$CURL -o /dev/null -X POST http://triplestore:8890/sparql --data-urlencode "update=INSERT DATA { GRAPH <http://mu.semte.ch/graphs/public> { <$s> a <http://xmlns.com/foaf/0.1/Document> ; <http://purl.org/dc/elements/1.1/title> \"probe $token\" } }"
curl -s -o /dev/null -X POST localhost:8888/update -H 'content-type: application/json' -d "[{\"inserts\":[{\"subject\":{\"type\":\"uri\",\"value\":\"$s\"},\"predicate\":{\"type\":\"uri\",\"value\":\"http://www.w3.org/1999/02/22-rdf-syntax-ns#type\"},\"object\":{\"type\":\"uri\",\"value\":\"http://xmlns.com/foaf/0.1/Document\"}},{\"subject\":{\"type\":\"uri\",\"value\":\"$s\"},\"predicate\":{\"type\":\"uri\",\"value\":\"http://purl.org/dc/elements/1.1/title\"},\"object\":{\"type\":\"literal\",\"value\":\"probe $token\"}}],\"deletes\":[]}]"
drain="not indexed after 15 min"
while [ $(( $(date +%s) - start )) -lt 900 ]; do
  n=$(curl -s -g -m 30 "localhost:8888/documents/search?filter[title]=$token" -H "$GROUPS" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("count",0))' 2>/dev/null)
  [ "${n:-0}" -gt 0 ] && { drain=$(( $(date +%s) - start ))s; break; }
  sleep 5
done
kill $SAMPLER

log "queue drained after load: $drain"
log "container: $(docker inspect -f '{{.State.Status}} restarts={{.RestartCount}}' $C)"
log "errors in log: $(docker logs $C 2>&1 | grep -cE ' ERROR |Error - |Exception') (native thread: $(docker logs $C 2>&1 | grep -c 'unable to create new native thread'))"
log "threads peak: $(grep -oE 'pids=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1), max logged queue: $(grep -oE 'queue=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1)"
python3 - $R/$LABEL.summary.json <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))['metrics']
def t(name):
    d=m.get(name)
    return f"p50={d['med']:.0f}ms p95={d['p(95)']:.0f}ms max={d['max']:.0f}ms" if d else "n/a"
r=lambda n: f"{m[n]['value']*100:.1f}%" if n in m else "n/a"
c=lambda n: m[n]['count'] if n in m else 0
n=lambda k: m[k]['passes']+m[k]['fails'] if k in m else 0
print(f"search:  {n('search_failed')} requests {t('search_duration')} failed={r('search_failed')}")
print(f"deltas:  {n('delta_post_failed')} posts {t('delta_post_duration')} failed={r('delta_post_failed')}")
print(f"freshness (index lag): {t('index_lag')} probe timeouts={c('probe_timeouts')}")
PY
