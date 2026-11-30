#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$TEST_DOCKER_CALLS"
args=" $* "
if [[ ${1:-} == login ]]; then
  cat >/dev/null
  printf '{}\n' > "$DOCKER_CONFIG/config.json"
elif [[ ${1:-} == inspect ]]; then
  printf 'sha256:%064d\n' 1
elif [[ ${1:-} == compose ]]; then
  if [[ "$args" == *' ps -q '* ]]; then
    echo "test-container-${*: -1}"
  elif [[ "$args" == *' run '* ]]; then
    if [[ "$args" == *' plan '* && ${TEST_PENDING:-0} == 1 ]]; then exit 10; fi
    if [[ "$args" == *' backup-env '* ]]; then
      for item in "$@"; do
        if [[ "$item" == *:/backup ]]; then
          printf 'PGDATABASE=test\n' > "${item%:/backup}/${*: -1}.pg.env"
        fi
      done
    fi
    if [[ "$args" == *' migrate '* && ${TEST_FAIL:-} == migrate ]]; then exit 1; fi
  elif [[ "$args" == *' pull '* && ${TEST_FAIL:-} == pull ]]; then
    exit 1
  elif [[ "$args" == *' up '* && "$args" != *' --pull never '* && ${TEST_FAIL:-} == up ]]; then
    exit 1
  elif [[ "$args" == *' exec '* ]]; then
    cat >/dev/null
    if [[ ${TEST_FAIL:-} == smoke ]]; then exit 1; fi
  fi
elif [[ ${1:-} == run && "$args" == *' pg_dump '* ]]; then
  if [[ ${TEST_FAIL:-} == backup ]]; then exit 1; fi
  printf 'PGDMP-test-fixture'
elif [[ ${1:-} == run && "$args" == *' pg_restore '* ]]; then
  cat >/dev/null
fi
