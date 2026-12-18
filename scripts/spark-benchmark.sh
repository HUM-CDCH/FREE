#!/usr/bin/env bash
# Switch only Qwen4 on a drained, dedicated Spark deployment. The operator
# holds the deployment lock and blocks new admissions until this script exits.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: scripts/spark-benchmark.sh [--] <command> [args...]
Requires the ordinary Spark overlay with NuExtract already disabled.
FREE_REPO_ROOT, FREE_COMPOSE_BASE_FILES (space separated), SPARK_ORDINARY_OVERLAY,
SPARK_BENCHMARK_OVERLAY and SPARK_HEALTH_TIMEOUT_SEC override the defaults.
EOF
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  --) shift ;;
esac
if (( !$# )); then usage; exit 2; fi

root="${FREE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$root"
read -r -a base <<< "${FREE_COMPOSE_BASE_FILES:-compose.yaml compose.prod.yaml compose.gpu.yaml compose.qwen4.yaml}"
ordinary="${SPARK_ORDINARY_OVERLAY:-compose.spark-ordinary.yaml}"
benchmark="${SPARK_BENCHMARK_OVERLAY:-compose.spark-benchmark.yaml}"
timeout="${SPARK_HEALTH_TIMEOUT_SEC:-600}"
compose=(docker compose)
for file in "${base[@]}"; do compose+=(-f "$file"); done

dc() {
  local overlay=$1
  shift
  "${compose[@]}" -f "$overlay" "$@"
}

# Match the live project before switching. Never reconfigure an operator's
# custom model image, mounts or application services by accident.
check_profile() {
  local overlay=$1 service id expected actual state nu
  nu=$(dc "$overlay" ps -q --status running nuextract_model) || return 1
  if [[ -n "$nu" ]]; then
    echo "NuExtract is running. Refusing to switch profiles." >&2
    return 1
  fi
  for service in db ocr_model extraction_model parsing_service studio parsing_worker; do
    id=$(dc "$overlay" ps -q "$service") || return 1
    expected=$(dc "$overlay" config --hash "$service") || return 1
    actual=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$id") || return 1
    state=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id") || return 1
    if [[ -z "$actual" || "$expected" != "$service $actual" || ! "$state" =~ ^(healthy|running)$ ]]; then
      echo "Check $service configuration and health before proceeding." >&2
      return 1
    fi
  done
}

check_drain() {
  local active
  active=$(dc "$ordinary" exec -T db psql -X -U postgres -d free -v ON_ERROR_STOP=1 -Atc "
    SELECT count(*) FROM (
      SELECT status FROM dbos.workflow_status UNION ALL
      SELECT status FROM kei_dbos.workflow_status
    ) AS workflows WHERE status IN ('ENQUEUED','DELAYED','PENDING')")
  if [[ "$active" != 0 ]]; then
    echo "Drain both DBOS queues before switching profiles." >&2
    return 1
  fi
}

switch_model() {
  dc "$1" up -d --no-deps --no-build --wait --wait-timeout "$timeout" extraction_model || return 1
  check_profile "$1"
}

restore() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM
  if ! switch_model "$ordinary"; then
    echo "Ordinary Spark profile restore failed. Check Qwen4 and application health." >&2
    exit 1
  fi
  echo "Ordinary Spark profile restored." >&2
  exit "$rc"
}

dc "$benchmark" config --quiet
check_profile "$ordinary"
check_drain
trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
switch_model "$benchmark"
"$@"
