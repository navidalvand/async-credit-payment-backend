#!/usr/bin/env bash
# Fail the test if Compose silently changes the intended scaled topology.
set -euo pipefail

overlay="${1:?Pass the test Compose overlay}"
compose=(docker compose -f compose.yaml -f "$overlay")

assert_count() {
  local service="$1" expected="$2" ids actual
  ids=$("${compose[@]}" ps --status running -q "$service")
  actual=$(printf '%s\n' "$ids" | awk 'NF { n++ } END { print n+0 }')

  printf '%s: %s running replicas (expected %s)\n' "$service" "$actual" "$expected"
  if [[ "$actual" -ne "$expected" ]]; then
    "${compose[@]}" ps
    return 1
  fi
}

assert_count api 2
assert_count worker 3
