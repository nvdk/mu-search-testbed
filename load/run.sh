#!/bin/bash
# Load test the search service of the testbed and track its thread count.
#
# usage: [SCRIPT=burst.js] load/run.sh IMAGE LABEL
#   IMAGE   the mu-search image to test, e.g. semtech/mu-search:0.12.0
#   LABEL   name for the result files in load/results/
#
# override-images.yml sets the search image (and uses the published delta-notifier),
# override-load.yml limits the search container to 1000 OS threads (pids_limit),
# so a thread leak shows up as "unable to create new native thread" within minutes.
L=$(cd "$(dirname "$0")" && pwd); T=$(dirname "$L"); IMG=$1; LABEL=$2
mkdir -p $L/results && chmod 777 $L/results
cd $T
DC="docker compose -f docker-compose.yml -f $L/override-images.yml -f $L/override-load.yml"
SEARCH_IMAGE=$IMG $DC up -d --force-recreate search >/dev/null 2>&1
for i in $(seq 1 40); do
  sleep 2; st=$(docker inspect -f '{{.State.Status}}' mu-search-testbed-search-1)
  [ "$st" != running ] && { echo "[$LABEL] search exited during boot"; docker logs --tail 20 mu-search-testbed-search-1; exit 1; }
  curl -sf -m2 localhost:8888/health >/dev/null && { echo "[$LABEL] up after $((i*2))s"; break; }
done
curl -sf -m2 localhost:8888/health >/dev/null || { echo "[$LABEL] not healthy after 80s"; exit 1; }
R=$L/results; : > $R/$LABEL.threads
( while true; do t=$(docker exec mu-search-testbed-search-1 cat /sys/fs/cgroup/pids.current 2>/dev/null || echo dead); echo "$(date +%s) $t" >> $R/$LABEL.threads; sleep 2; done ) &
SAMPLER=$!
docker run --rm --network mu-search-testbed_default -v $L:/load grafana/k6:latest run --quiet \
  --summary-export /load/results/$LABEL.summary.json /load/${SCRIPT:-search.js} > $R/$LABEL.k6.txt 2>&1
sleep 10   # threads after the load stops
kill $SAMPLER
echo "[$LABEL] container: $(docker inspect -f '{{.State.Status}} restarts={{.RestartCount}}' mu-search-testbed-search-1)"
echo "[$LABEL] 'unable to create new native thread' in log: $(docker logs mu-search-testbed-search-1 2>&1 | grep -c 'unable to create new native thread')"
echo "[$LABEL] threads (pids) start/peak/end: $(head -1 $R/$LABEL.threads | cut -d' ' -f2) / $(cut -d' ' -f2 $R/$LABEL.threads | grep -v dead | sort -n | tail -1) / $(tail -1 $R/$LABEL.threads | cut -d' ' -f2)"
python3 - $R/$LABEL.summary.json <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))['metrics']
d=m['http_req_duration']
print(f"requests={m['http_reqs']['count']} failed={m['http_req_failed']['value']*100:.1f}% rps={m['http_reqs']['rate']:.0f} p50={d['med']:.0f}ms p95={d['p(95)']:.0f}ms max={d['max']:.0f}ms")
PY
