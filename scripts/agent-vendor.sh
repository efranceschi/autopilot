#!/bin/sh
# Vendors the agent's Go dependencies. gotreesitter ships a table for every
# language it knows; only the ones the code index reads are kept. A new language
# means keeping its table here and adding its tag to AGENT_TAGS (agent-install.ts).
set -eu
cd "$(dirname "$0")/../apps/agent"
go mod vendor
find vendor/github.com/odvcencio/gotreesitter/grammars/grammar_blobs -type f ! -name python.bin -delete
