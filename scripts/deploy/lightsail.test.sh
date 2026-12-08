#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Deployment shell tests require root in an isolated Linux test container or sudo CI runner.' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
fixture_root=$(mktemp -d /tmp/lms-cd-test.XXXXXXXX)
cleanup() {
  local checked
  checked=$(realpath -e -- "$fixture_root")
  [[ "$checked" =~ ^/tmp/lms-cd-test\.[A-Za-z0-9]{8}$ ]] || return 1
  rm -rf -- "$checked"
}
trap cleanup EXIT
mkdir "$fixture_root/bin"
cp "$source_dir/fixtures/mock-docker.sh" "$fixture_root/bin/docker"
chmod +x "$fixture_root/bin/docker"
export PATH="$fixture_root/bin:$PATH"
[[ $(command -v docker) == "$fixture_root/bin/docker" ]]
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

run_case() {
  local name=$1 failure=$2 pending=$3 expected=$4
  local root="$fixture_root/$name" result=0 previous=''
  mkdir -p "$root/apps" "$root/services" "$root/releases/$sha/scripts/deploy"
  printf 'test=true\n' > "$root/.env"
  touch "$root/docker-compose.yml" "$root/docker-compose.lightsail.yml"
  touch "$root/releases/$sha/docker-compose.yml" "$root/releases/$sha/docker-compose.lightsail.yml" "$root/releases/$sha/docker-compose.registry.yml"
  touch "$root/releases/$sha/scripts/deploy/smoke.cjs"
  if [[ ${5:-} == previous ]]; then
    previous="$root/releases/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    mkdir -p "$previous"
    printf 'ghcr.io/example/lms\n' > "$previous/image-prefix"
    ln -s "$previous" "$root/current"
  elif [[ ${5:-} == same-sha ]]; then
    previous="$root/releases/$sha"
    ln -s "$previous" "$root/current"
  fi
  export TEST_DOCKER_CALLS="$root/calls" TEST_FAIL="$failure" TEST_PENDING="$pending"
  printf 'test-token-never-log\n' | bash "$source_dir/lightsail.sh" "$sha" ghcr.io/example/lms "$root" test-user > "$root/output" 2>&1 || result=$?
  if [[ $expected == pass ]]; then
    [[ $result == 0 && $(readlink -f "$root/current") == "$root/releases/$sha" ]]
  else
    [[ $result != 0 ]]
    if [[ -n "$previous" ]]; then
      [[ $(readlink -f "$root/current") == "$previous" ]]
    else
      [[ ! -L "$root/current" ]]
    fi
  fi
  if [[ $failure == up || $failure == smoke ]]; then
    grep -q -- '--pull never' "$root/calls"
  else
    ! grep -q -- '--pull never' "$root/calls"
  fi
  if [[ $failure == backup ]]; then ! grep -q -- 'database.cjs migrate' "$root/calls"; fi
  if [[ $failure == pull || $failure == backup || $failure == migrate ]]; then ! grep -q -- ' up ' "$root/calls"; fi
  if [[ $pending == 1 && $expected == pass ]]; then
    [[ $(grep -c -- ' pg_dump ' "$root/calls") == 5 ]]
    [[ $(grep -c -- 'database.cjs migrate' "$root/calls") == 5 ]]
    # The last backup must precede the first migration.
    local last_backup first_migrate
    last_backup=$(grep -n -- ' pg_dump ' "$root/calls" | tail -1 | cut -d: -f1)
    first_migrate=$(grep -n -- 'database.cjs migrate' "$root/calls" | head -1 | cut -d: -f1)
    (( last_backup < first_migrate ))
  fi
  ! grep -q 'test-token-never-log' "$root/output"
  ! find "$root" -path '*/.registry-auth.*/config.json' -print | grep -q .
  ! find "$root" -name '*.pg.env' -print | grep -q .
  echo "PASS deployment shell: $name"
}

run_case success '' 0 pass
run_case pending '' 1 pass
run_case failed-pull pull 0 fail
run_case failed-backup backup 1 fail
run_case failed-migration migrate 1 fail
run_case failed-up up 0 fail
run_case failed-smoke smoke 0 fail
run_case failed-existing-release smoke 0 fail previous
run_case failed-same-sha-rerun smoke 0 fail same-sha

# Invalid input must fail before Docker or filesystem mutation.
if bash "$source_dir/lightsail.sh" '../invalid' ghcr.io/example/lms "$fixture_root" test-user >/dev/null 2>&1; then exit 1; fi
echo 'PASS deployment shell: invalid input rejected'
