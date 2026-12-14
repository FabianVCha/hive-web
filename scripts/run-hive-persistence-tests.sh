#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOGS="$(mktemp -d "${TMPDIR:-/tmp}/hive-persistence.XXXXXXXX")"
password="$(node -p "require('node:crypto').randomBytes(18).toString('hex')")"
DB="$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_USER=test \
  -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=hive_persistence_test postgres:16-alpine)"
trap 'docker rm -f "$DB" >/dev/null' EXIT
echo "Test logs: $LOGS"
for _ in $(seq 1 30); do
  docker exec "$DB" pg_isready -h 127.0.0.1 -U test -d hive_persistence_test >/dev/null && break
  sleep 1
done
port="$(docker port "$DB" 5432/tcp | cut -d: -f2)"
export DATABASE_URL="postgres://test:$password@127.0.0.1:$port/hive_persistence_test"
export NODE_ENV=development MEDUSA_DISABLE_TELEMETRY=true
unset REDIS_URL HIVE_TEST_RESTART
cd "$ROOT/apps/backend"
run() {
  local name="$1"; shift
  timeout 120 ./node_modules/.bin/medusa "$@" >"$LOGS/$name.log" 2>&1 || {
    echo "Failed: $name (see $LOGS/$name.log)"
    exit 1
  }
}
run migrate db:migrate
run concurrent exec ./src/scripts/test-hive-persistence.ts
HIVE_TEST_RESTART=1 run restart exec ./src/scripts/test-hive-persistence.ts
echo "Hive persistence checks passed (PostgreSQL, concurrent sessions and fresh Medusa process)."
