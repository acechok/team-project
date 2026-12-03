#!/bin/bash
set -e
cd /c/Users/wa/AppData/Local/Temp/dsh-bcp-src
export DSH_BUILD_FACE=client
./node_modules/.bin/tsdown --config-loader native --env.DSH_BUILD_FACE client 2>&1 | tail -8
echo "TSDONE"
