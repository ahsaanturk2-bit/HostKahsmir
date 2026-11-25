#!/usr/bin/env bash
set -euo pipefail

cd /opt/hostkashmir

echo "========== 1. JAVASCRIPT SYNTAX =========="
node --check backend/api.js
node --check backend/website-service.js
node --check backend/verify-website-creation-api.js
node --check frontend/app.js
echo "PASS: All JavaScript syntax checks"

echo ""
echo "========== 2. WEBSITE CREATION API TESTS =========="
node backend/verify-website-creation-api.js

echo ""
echo "========== 3. EXISTING API REGRESSION TESTS =========="
node backend/verify-api.js

echo ""
echo "========== 4. FRONTEND HTTP CHECKS =========="
curl -fsS -o /dev/null -w "Dashboard: HTTP %{http_code}\n" http://127.0.0.1/
curl -fsS -o /dev/null -w "CSS: HTTP %{http_code}\n" http://127.0.0.1/style.css
curl -fsS -o /dev/null -w "JavaScript: HTTP %{http_code}\n" http://127.0.0.1/app.js

echo ""
echo "========== 5. BACKEND HEALTH =========="
curl -fsS http://127.0.0.1/api/health
echo ""

echo ""
echo "========== STAGE 1 VERIFICATION PASSED =========="
