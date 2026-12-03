#!/bin/bash
cd /c/Users/wa/AppData/Local/Temp/dsh-bcp-src
export DSH_HOME="$HOME/.dsh"
exec node --import tsx/esm apps/cli/src/bin.ts --profile bcp --patch "D:/ds111/bcp-llm.patch.yml" --port 3080 --no-open
