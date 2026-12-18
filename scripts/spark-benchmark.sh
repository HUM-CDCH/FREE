#!/usr/bin/env bash
set -euo pipefail

# DGX Spark Article-Only Benchmark Wrapper
# Transitions a running Ordinary Co-Resident stack into the Benchmark Article-Only
# profile (NuExtract stopped, Qwen4 util=0.66 / max-num-seqs=8), runs the given
# command, and guarantees Ordered Co-Resident Restore on EXIT/INT/TERM.

usage() {
  cat >&2 <<'EOF'
Usage: scripts/spark-benchmark.sh [--] <command> [args...]

Environment overrides:
  FREE_REPO_ROOT            Repository root (default: parent of scripts/)
  FREE_COMPOSE_BASE_FILES   Space-separated base Compose files
                            (default: "compose.yaml compose.prod.yaml compose.gpu.yaml compose.qwen4.yaml")
  SPARK_ORDINARY_OVERLAY    Ordinary co-resident overlay (default: "compose.spark-ordinary.yaml")
  SPARK_BENCHMARK_OVERLAY   Benchmark article-only overlay (default: "compose.spark-benchmark.yaml")
  SPARK_HEALTH_TIMEOUT_SEC  Per-service health poll timeout in seconds (default: 600)
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

if [ "${1:-}" = "--" ]; then
  shift
fi

if [ "$#" -lt 1 ]; then
  usage
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${FREE_REPO_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
BASE_FILES_STR="${FREE_COMPOSE_BASE_FILES:-compose.yaml compose.prod.yaml compose.gpu.yaml compose.qwen4.yaml}"
ORDINARY_OVERLAY="${SPARK_ORDINARY_OVERLAY:-compose.spark-ordinary.yaml}"
BENCHMARK_OVERLAY="${SPARK_BENCHMARK_OVERLAY:-compose.spark-benchmark.yaml}"
HEALTH_TIMEOUT_SEC="${SPARK_HEALTH_TIMEOUT_SEC:-600}"

read -r -a BASE_FILES <<< "${BASE_FILES_STR}"

build_compose_args() {
  local overlay="$1"
  local args=()
  local file
  for file in "${BASE_FILES[@]}"; do
    args+=(-f "${REPO_ROOT}/${file}")
  done
  args+=(-f "${REPO_ROOT}/${overlay}")
  printf '%s\n' "${args[@]}"
}

dc_ordinary() {
  local args=()
  local line
  while IFS= read -r line; do
    args+=("${line}")
  done < <(build_compose_args "${ORDINARY_OVERLAY}")
  docker compose "${args[@]}" "$@"
}

dc_benchmark() {
  local args=()
  local line
  while IFS= read -r line; do
    args+=("${line}")
  done < <(build_compose_args "${BENCHMARK_OVERLAY}")
  docker compose "${args[@]}" "$@"
}

wait_service_http_health() {
  local mode="$1"
  local service="$2"
  local url="$3"
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  while true; do
    if [ "${mode}" = "ordinary" ]; then
      if dc_ordinary exec -T "${service}" python3 -c "import urllib.request; urllib.request.urlopen('${url}', timeout=5)" >/dev/null 2>&1; then
        return 0
      fi
    else
      if dc_benchmark exec -T "${service}" python3 -c "import urllib.request; urllib.request.urlopen('${url}', timeout=5)" >/dev/null 2>&1; then
        return 0
      fi
    fi
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "ERROR: ${service} failed /health poll (${url}) within ${HEALTH_TIMEOUT_SEC}s" >&2
      return 1
    fi
    sleep 2
  done
}

wait_service_healthy() {
  local mode="$1"
  local service="$2"
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  local cid=""
  local status=""
  while true; do
    if [ "${mode}" = "ordinary" ]; then
      cid="$(dc_ordinary ps -q "${service}" 2>/dev/null || true)"
    else
      cid="$(dc_benchmark ps -q "${service}" 2>/dev/null || true)"
    fi
    if [ -n "${cid}" ]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${cid}" 2>/dev/null || true)"
      if [ "${status}" = "healthy" ] || [ "${status}" = "running" ]; then
        if [ "${status}" = "healthy" ] || [ -z "$(docker inspect --format '{{if .State.Health}}1{{end}}' "${cid}" 2>/dev/null || true)" ]; then
          return 0
        fi
      fi
    fi
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "ERROR: ${service} did not become healthy within ${HEALTH_TIMEOUT_SEC}s (last status: ${status:-missing})" >&2
      return 1
    fi
    sleep 2
  done
}

check_drain() {
  local studio_active
  local parsing_active
  studio_active="$(dc_ordinary exec -T db psql -U postgres -d free -tAc "SELECT count(*) FROM dbos.workflow_status WHERE status IN ('ENQUEUED','DELAYED','PENDING')" | tr -d '[:space:]')"
  parsing_active="$(dc_ordinary exec -T db psql -U postgres -d free -tAc "SELECT count(*) FROM kei_dbos.workflow_status WHERE status IN ('ENQUEUED','DELAYED','PENDING')" | tr -d '[:space:]')"
  if ! [[ "${studio_active}" =~ ^[0-9]+$ ]] || ! [[ "${parsing_active}" =~ ^[0-9]+$ ]]; then
    echo "ERROR: drain check failed to query workflow counts (studio_active=${studio_active:-empty}, parsing_active=${parsing_active:-empty})" >&2
    return 1
  fi
  if [ "${studio_active}" -ne 0 ] || [ "${parsing_active}" -ne 0 ]; then
    echo "ERROR: active DBOS work present (studio_active=${studio_active}, parsing_active=${parsing_active}); drain before benchmarking." >&2
    return 1
  fi
  echo "Drain check passed: studio_active=${studio_active}, parsing_active=${parsing_active}"
}

RESTORE_NEEDED=0

restore_coresident() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  if [ "${RESTORE_NEEDED}" -eq 1 ]; then
    echo "Ordered Co-Resident Restore: stopping extraction_model..." >&2
    dc_ordinary stop extraction_model || true

    echo "Ordered Co-Resident Restore: starting nuextract_model and polling /health..." >&2
    dc_ordinary start nuextract_model || dc_ordinary up -d --no-deps nuextract_model || true
    wait_service_http_health ordinary nuextract_model "http://127.0.0.1:8000/health" || true
    wait_service_healthy ordinary nuextract_model || true

    echo "Ordered Co-Resident Restore: starting extraction_model (--no-deps) under Ordinary Co-Resident profile..." >&2
    dc_ordinary up -d --no-deps extraction_model || true
    wait_service_healthy ordinary extraction_model || true
    wait_service_healthy ordinary ocr_model || true

    echo "Ordered Co-Resident Restore: restoring parsing_service, parsing_worker, studio (--no-deps)..." >&2
    dc_ordinary up -d --no-deps parsing_service parsing_worker studio || true
    wait_service_healthy ordinary parsing_service || true
    wait_service_healthy ordinary parsing_worker || true
    wait_service_healthy ordinary studio || true
    echo "Ordered Co-Resident Restore complete." >&2
  fi
  exit "${rc}"
}

trap restore_coresident EXIT INT TERM

check_drain

RESTORE_NEEDED=1

echo "Entering Benchmark Article-Only profile: stopping extraction_model and nuextract_model..."
dc_benchmark stop extraction_model nuextract_model

echo "Starting extraction_model (--no-deps, util=0.66, max-num-seqs=8)..."
dc_benchmark up -d --no-deps extraction_model
wait_service_healthy benchmark extraction_model
wait_service_healthy benchmark ocr_model

echo "Updating parsing_service, parsing_worker, studio (--no-deps)..."
dc_benchmark up -d --no-deps parsing_service parsing_worker studio
wait_service_healthy benchmark parsing_service
wait_service_healthy benchmark parsing_worker
wait_service_healthy benchmark studio

echo "Running benchmark command: $*"
"$@"
