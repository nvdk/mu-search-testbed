#!/bin/bash
# Spike of concurrent searches through the dispatcher, see chain-spike.js.
# usage: [SEARCH_RPS=100] [SPIKE_VUS=300] load/run-spike.sh IMAGE LABEL
L=$(cd "$(dirname "$0")" && pwd); T=$(dirname "$L"); IMG=$1; LABEL=$2
R=$L/results; mkdir -p $R && chmod 777 $R
DC="docker compose -f docker-compose.yml -f $L/override-images.yml -f $L/override-load.yml -f $L/override-chain.yml"
C=mu-search-testbed-search-1
log() { echo "[$LABEL] $*"; }
cd $T
SEARCH_IMAGE=$IMG $DC up -d --force-recreate search dispatcher >/dev/null 2>&1
for i in $(seq 1 40); do sleep 2; curl -sf -m2 localhost:8888/health >/dev/null && { log "up after $((i*2))s"; break; }; done
( for i in $(seq 1 16); do
    conns=$(docker exec $C sh -c 'cat /proc/net/tcp /proc/net/tcp6 | awk "NR>1 && \$2 ~ /:0050\$/ && \$4==\"01\"" | wc -l')
    echo "$(date +%T) pids=$(docker exec $C cat /sys/fs/cgroup/pids.current) connections=$conns"; sleep 10
  done ) > $R/$LABEL.samples &
docker run --rm --network mu-search-testbed_default -v $L:/load grafana/k6:latest run --quiet \
  -e SEARCH_RPS=${SEARCH_RPS:-100} -e SPIKE_VUS=${SPIKE_VUS:-300} \
  --summary-export /load/results/$LABEL.summary.json /load/chain-spike.js > $R/$LABEL.k6.txt 2>&1
wait
log "peak threads $(grep -oE 'pids=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1), peak connections from dispatcher $(grep -oE 'connections=[0-9]+' $R/$LABEL.samples | cut -d= -f2 | sort -n | tail -1), errors in log: $(docker logs $C 2>&1 | grep -cE ' ERROR |Error - ')"
python3 - $R/$LABEL.summary.json <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))['metrics']
for p in ['before','spike','after']:
    d=m[f'search_duration{{phase:{p}}}']; f=m[f'search_failed{{phase:{p}}}']
    print(f"{p:7s} p50={d['med']:.0f}ms p95={d['p(95)']:.0f}ms max={d['max']:.0f}ms failed={f['value']*100:.1f}% of {f['passes']+f['fails']}")
PY
