#!/usr/bin/env bash
set -euo pipefail

cd /opt/hostkashmir/backend

echo "=========================================="
echo "HOSTKASHMIR STORAGE VERIFICATION"
echo "=========================================="

node --check storage.js
node --check verify-storage.js

echo "PASS: JavaScript syntax checks"

echo ""
node verify-storage.js

echo ""
echo "=========================================="
echo "STORAGE VERIFICATION COMPLETED"
echo "=========================================="
