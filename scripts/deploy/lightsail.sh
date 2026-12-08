#!/usr/bin/env bash
# Run via sudo on Lightsail. Registry token is read only from stdin.
set -Eeuo pipefail
umask 077

sha=${1:-}
prefix=${2:-}
root=${3:-/opt/lms-backend}
registry_user=${4:-}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || { echo 'Invalid release SHA' >&2; exit 2; }
[[ "$prefix" =~ ^ghcr\.io/[a-z0-9][a-z0-9._/-]+$ && "$prefix" != *..* ]] || { echo 'Invalid image prefix' >&2; exit 2; }
[[ "$registry_user" =~ ^[A-Za-z0-9_-]+(\[bot\])?$ ]] || { echo 'Invalid registry user' >&2; exit 2; }
root=$(realpath -e -- "$root")
[[ "$root" != / && -f "$root/.env" && -d "$root/services" && -d "$root/apps" ]] || { echo 'Existing deployment/env files required' >&2; exit 2; }
[[ $EUID -eq 0 ]] || { echo 'Run deployment with sudo' >&2; exit 2; }
release="$root/releases/$sha"
[[ -d "$release" && ! -L "$release" && "$(realpath -e -- "$release")" == "$release" ]] || { echo 'Invalid release directory' >&2; exit 2; }

exec 9>"$root/.deploy.lock"
flock -w 30 9 || { echo 'Another deployment holds the server lock' >&2; exit 3; }
attempt=$(mktemp -d "$release/attempt.XXXXXXXX")
logs="$attempt/logs"
backups="$attempt/backups"
mkdir -m 700 "$logs" "$backups"
authdir=$(mktemp -d "$root/.registry-auth.XXXXXXXX")
export DOCKER_CONFIG="$authdir"
export LMS_IMAGE_PREFIX="$prefix" LMS_IMAGE_TAG="$sha"
services=(gateway identity course quiz learning notification)
database_services=(identity course quiz learning notification)
switched=0
previous=''
if [[ -L "$root/current" ]]; then
  previous=$(readlink -f "$root/current")
  [[ "$previous" =~ ^"$root"/releases/[a-f0-9]{40}$ ]] || { echo 'Invalid current release pointer' >&2; exit 2; }
fi

compose() {
  docker compose -p lms-backend --project-directory "$release" --env-file "$root/.env" \
    -f "$release/docker-compose.yml" -f "$release/docker-compose.lightsail.yml" -f "$release/docker-compose.registry.yml" "$@"
}
old_compose() {
  if [[ -n "$previous" ]]; then
    LMS_IMAGE_PREFIX=$(cat "$previous/image-prefix") LMS_IMAGE_TAG=$(basename "$previous") \
      docker compose -p lms-backend --project-directory "$previous" --env-file "$root/.env" \
      -f "$previous/docker-compose.yml" -f "$previous/docker-compose.lightsail.yml" -f "$previous/docker-compose.registry.yml" -f "$attempt/rollback.json" "$@"
  else
    docker compose -p lms-backend --project-directory "$root" --env-file "$root/.env" \
      -f "$root/docker-compose.yml" -f "$root/docker-compose.lightsail.yml" -f "$attempt/rollback.json" "$@"
  fi
}
logged() {
  local label=$1
  shift
  "$@" >"$logs/$label.log" 2>&1 || { echo "Failed: $label (private server log: $logs/$label.log)" >&2; return 1; }
}
cleanup() {
  # docker login uses a temporary config. Remove only its exact credential file.
  rm -f -- "$authdir/config.json"
  rmdir -- "$authdir" 2>/dev/null || true
  for service in "${database_services[@]}"; do
    rm -f -- "$backups/$service.pg.env"
  done
}
failed() {
  local code=$?
  trap - ERR INT TERM HUP
  if [[ $code == 0 ]]; then code=1; fi
  echo "Deployment $sha failed. Database migrations are NOT automatically reversed." >&2
  if [[ $switched == 1 ]]; then
    echo 'Restoring previous Compose configuration and image IDs...' >&2
    if old_compose up -d --no-build --pull never --wait --wait-timeout 180 >"$logs/rollback.log" 2>&1; then
      echo 'Previous application images restored; verify DB backward compatibility.' >&2
    else
      echo "ROLLBACK FAILED. Inspect $logs/rollback.log on the server immediately." >&2
    fi
  fi
  exit "${code:-1}"
}
trap cleanup EXIT
trap failed ERR INT TERM HUP

# Link to persistent secrets, never copy/upload them with release source.
for directory in apps services; do
  [[ ! -e "$release/$directory" ]] || [[ -L "$release/$directory" ]] || { echo 'Unexpected release directory' >&2; exit 2; }
  ln -sfn "$root/$directory" "$release/$directory"
done
printf '%s\n' "$prefix" > "$release/image-prefix"

# Snapshot exact live image IDs even on reruns of the same SHA; no secrets in snapshot.
snapshot_images() {
  printf '{"services":{' > "$attempt/rollback.json"
  separator=''
  for service in "${services[@]}"; do
    container=$(docker compose -p lms-backend --project-directory "$root" --env-file "$root/.env" -f "$root/docker-compose.yml" -f "$root/docker-compose.lightsail.yml" ps -q "$service")
    [[ -n "$container" ]] || { echo "No live rollback container: $service" >&2; exit 2; }
    image=$(docker inspect --format '{{.Image}}' "$container")
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Invalid rollback image ID' >&2; exit 2; }
    printf '%s"%s":{"image":"%s"}' "$separator" "$service" "$image" >> "$attempt/rollback.json"
    docker tag "$image" "lms-rollback/$service:$sha-${attempt##*.}"
    separator=','
  done
  printf '}}\n' >> "$attempt/rollback.json"
}
snapshot_images

IFS= read -r registry_token
[[ -n "$registry_token" ]] || { echo 'Registry token required on stdin' >&2; exit 2; }
printf '%s' "$registry_token" | docker login ghcr.io --username "$registry_user" --password-stdin >"$logs/registry-login.log" 2>&1
unset registry_token
logged compose-config compose config --quiet
echo 'Pulling exact release images...'
logged pull compose pull "${services[@]}"

pending=()
for service in "${database_services[@]}"; do
  # Plan exits 10 for pending migrations; every other nonzero result is a failure.
  if compose run --rm --no-deps -T --workdir /app --entrypoint node \
    -v "$release/scripts/deploy:/deploy-tools:ro" "$service" /deploy-tools/database.cjs plan "$service" >"$logs/plan-$service.log" 2>&1; then
    echo "$service: no pending migrations"
  else
    result=$?
    [[ $result == 10 ]] || { echo "Migration preflight failed for $service (private server logs)" >&2; false; }
    pending+=("$service")
  fi
done

# Finish all required backups before executing any service's migrations.
if (( ${#pending[@]} )); then
  backup_image=${LMS_PG_BACKUP_IMAGE:-postgres:18-alpine}
  logged backup-client-pull docker pull "$backup_image"
  for service in "${pending[@]}"; do
    logged "backup-env-$service" compose run --rm --no-deps -T --user 0:0 --workdir /app --entrypoint node \
      -v "$release/scripts/deploy:/deploy-tools:ro" -v "$backups:/backup" "$service" /deploy-tools/database.cjs backup-env "$service"
    echo "$service: backing up database before migration"
    docker run --rm --network lms-backend_lms --add-host host.docker.internal:host-gateway --env-file "$backups/$service.pg.env" \
      "$backup_image" pg_dump --format=custom --no-owner --no-acl >"$backups/$service.dump" 2>"$logs/backup-$service.log"
    [[ -s "$backups/$service.dump" ]]
    docker run --rm --network none -i "$backup_image" pg_restore --file=/dev/null <"$backups/$service.dump" >"$logs/backup-check-$service.log" 2>&1
    rm -f -- "$backups/$service.pg.env"
  done
  for service in "${pending[@]}"; do
    echo "$service: applying migrations (backward-compatible changes only)"
    logged "migrate-$service" compose run --rm --no-deps -T --workdir /app --entrypoint node \
      -v "$release/scripts/deploy:/deploy-tools:ro" "$service" /deploy-tools/database.cjs migrate "$service"
  done
fi

echo 'Updating containers and checking readiness...'
switched=1
logged up compose up -d --no-build --wait --wait-timeout 180
logged smoke bash -c '"$@" < "$0"' "$release/scripts/deploy/smoke.cjs" \
  docker compose -p lms-backend --project-directory "$release" --env-file "$root/.env" \
  -f "$release/docker-compose.yml" -f "$release/docker-compose.lightsail.yml" -f "$release/docker-compose.registry.yml" exec -T gateway node -
[[ ! -e "$root/current.next" || -L "$root/current.next" ]]
ln -sfn "$release" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
echo "Deployed $sha successfully. Release state: $release"
echo "Backups/private logs retained at $attempt. No DB rollback or volume deletion performed."
