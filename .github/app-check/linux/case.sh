#!/bin/bash
S=$(dirname "$(realpath "$0")"); R=$OUT/names; mkdir -p $R; export WT; P=9500; rc=0; export APP_HOME=$R/home
PRESET=a2-unsaved bash $S/up.sh $R $P > $R/up.log 2>&1 & U=$!
for i in $(seq 160); do [ -f $R/up ] && break; kill -0 $U 2>/dev/null || break; sleep .5; done
[ -f $R/up ] || { cat $R/up.log; tail -30 $R/app*.log; exit 1; }
{ echo "commit $APP_COMMIT"; echo "Claude $($CLAUDE_BIN --version), Codex $($CODEX_BIN --version)"; } | tee $R/result.txt
timeout 900 node $S/../names.mjs $R $P $CASES || rc=1
touch $R/stop; wait $U; cat $R/seal.txt >> $R/result.txt; exit $rc
