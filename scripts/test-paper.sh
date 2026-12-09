#!/usr/bin/env bash
# Paper trackingin, krediittibudjetin ja analyysimoottorin testit yhdellä komennolla (sama kuin .github/workflows/testit.yml).
# Aja repon juuresta: bash scripts/test-paper.sh
# Tietokantatestit tarvitsevat PostgreSQL:n: PAPER_TEST_PG=<libpq-yhteys> tai paikallinen initdb (ks. python/pgtest.py) ja psycopg.
set -euo pipefail
cd "$(dirname "$0")/.."
run() { echo; echo "== $*"; "$@"; }
run node scripts/engine.test.js
run node scripts/paperstats.test.js
run node scripts/oddsapi.test.js
run python3 python/test_oa_budget.py
run node scripts/oa_usage.test.js
run python3 python/test_paper_db.py
run python3 python/test_paper_e2e.py
echo; echo "Kaikki testit ok"
