#!/usr/bin/env bash
set -euo pipefail

cd /opt/hostkashmir/backend

echo "========== HOSTKASHMIR API VERIFICATION =========="

node --check api.js
node --check server.js
node --check verify-api.js

echo "PASS: JavaScript syntax checks"

node verify-api.js
