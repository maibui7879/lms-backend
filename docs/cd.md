# Automatic deployment to Lightsail

## Pipeline

The existing [CI workflow](../.github/workflows/ci.yml) now has three stages:

1. `verify`: build, lint, formatting, types, workspace tests/E2E and deployment-tool tests.
2. `images`: only a push to `main` that passed verification publishes six Linux AMD64 images to `ghcr.io/<owner>/<repository>/<service>:<full-commit-sha>`.
3. `deploy`: after all six images publish, upload the public release configuration and deploy it over SSH. PRs and feature branches never deploy.

GitHub builds the images. The 4 GB Lightsail host only pulls them and starts containers. It does not need a Git checkout, Node compiler, permanent GHCR password, or a public registry package. The workflow uses a short-lived GitHub token for GHCR and transmits it through SSH stdin. The server uses a temporary Docker credential directory and removes it afterward.

The deployment job uses the `production` GitHub Environment. Deployments are serialized with GitHub concurrency and a host `flock`. A commit that is no longer the tip of `main` when its deployment job starts is skipped. Do not configure required environment reviewers if fully automatic deployment is desired; use reviewers if human approval is required instead.

## One-time GitHub configuration

In repository **Settings → Environments**, create `production` and restrict deployment branches to `main`.

Add these environment **secrets** (repository Actions secrets also work):

| Secret | Value |
| --- | --- |
| `LIGHTSAIL_SSH_KEY` | An unencrypted, dedicated deployment SSH private key, including the BEGIN/END lines. Do not use the Lightsail administrator default key. |
| `LIGHTSAIL_KNOWN_HOSTS` | The verified OpenSSH known_hosts line for the host, obtained/verified through a trusted administrator connection. For nondefault ports use `[host]:port`. |

Add these environment **variables**:

| Variable | Value |
| --- | --- |
| `LIGHTSAIL_HOST` | `3.104.48.121` for the current deployment. Required. |
| `LIGHTSAIL_USER` | `ubuntu` by default; may be a dedicated deployment account configured as described below. |
| `LIGHTSAIL_PORT` | `22` by default. |

No PAT is needed for the normal GHCR setup. Images must be linked to this repository and allow its Actions access (the image source label links newly published packages). If reusing existing private GHCR packages, check their **Manage Actions access** settings. Workflow jobs request only `contents:read`, `packages:write` for publishing, and `packages:read` for deployment.

Generate a new deployment key on a trusted machine, for example:

```sh
ssh-keygen -t ed25519 -C lms-github-deploy -f lms-github-deploy
```

Use an empty passphrase for this CI-only key. Store the private key directly in `LIGHTSAIL_SSH_KEY`, never in the repository or a chat. Install only the matching public key in the deploy user's `authorized_keys`. Prefix that authorized-key entry with `restrict` to disable forwarding/PTY and unrelated SSH features. Keep `.ssh` mode `700` and `authorized_keys` mode `600`.

Verify/pin the host key from the trusted SSH connection or Lightsail browser console; do not fetch and blindly trust a new host key on every CI run. Host-key changes should stop deployment until independently verified.

**Security boundary:** this implementation runs trusted `main` deployment code with sudo. The deployment SSH identity therefore has root-equivalent deployment authority. Protect `main`, Environment secrets, and workflow changes. A dedicated account needs permission to upload beneath `/opt/lms-backend` and noninteractive sudo for the deployment entrypoint; an administrator must provision that policy deliberately. Do not grant these secrets to pull-request jobs or use a self-hosted runner that runs untrusted PRs on this host.

## Existing server prerequisites

- Ubuntu with Bash, `flock`, `tar`, `realpath`, Docker and Compose v2.24.4+ (`!override` support), or Compose v5.
- Deploy root `/opt/lms-backend`, writable by the deployment account for uploading releases.
- Existing private `.env`, `apps/api-gateway/.env`, and five `services/*-service/.env` files. These are never uploaded or replaced by CD. Root and secret directories must not be publicly readable; env files should remain mode `600`.
- The existing six LMS containers and RabbitMQ must already be running for the first CD handoff, so the script can capture exact rollback image IDs.
- Reachable external PostgreSQL databases and correctly configured production JWT/internal service keys. DB backup requires credentials with `pg_dump` permission. `postgres:18-alpine` is a temporary backup client, not a deployed DB container.
- Enough free disk for pulled images, retained rollback images, and full database dumps. There is intentionally no automatic destructive prune or backup deletion.
- GitHub runners can reach the SSH port; only Gateway needs a public HTTP/HTTPS port.

The existing manual deployment remains active until these settings are added, this code is committed/pushed to `main`, and the first CD run succeeds. Adding files locally does not activate Actions. No SSH key, GitHub secret or production server setting is automatically created by adding this workflow.

## Deployment behavior

Each release is uploaded beneath `/opt/lms-backend/releases/<sha>`. Its `apps` and `services` symlinks point to existing private runtime environment directories. Compose uses the base, Lightsail and [registry overlay](../docker-compose.registry.yml) with project name `lms-backend`.

The [deployment script](../scripts/deploy/lightsail.sh):

1. Validates inputs, obtains a host lock, and snapshots/tag-protects exact live image IDs for rollback.
2. Pulls all six SHA-tagged images before changing running containers.
3. Checks migration state on new images without starting app workers.
4. If migrations are pending, backs up every affected DB and verifies each archive before running any migrations. Credentials are in private temporary files, never command arguments or CI logs.
5. Runs pending migrations sequentially, transactionally per database. Cross-service databases do not share a transaction.
6. Updates containers, waits for health, then runs read-only Gateway API/auth-boundary/Swagger/socket transport smoke checks.
7. Only after success updates the `current` symlink atomically. Private logs/dumps stay in a mode-restricted `attempt.*` subdirectory of that release.

It never runs `docker compose down`, deletes volumes, overwrites `.env`, synchronizes schemas, or exposes internal service ports. On failure before container updates, the old app remains running. On update/smoke failure it restores the old Compose configuration and captured image IDs without pulling or building.

**Migrations must be backward compatible (expand/contract).** DB migrations are NOT reverted automatically. If one DB migration fails after another DB committed, inspect private logs and fix forward, or explicitly plan a restore. Restoring backups without coordinating app writes can lose data. Image rollback cannot guarantee compatibility after a destructive schema change.

Health and read-only smoke checks are not the 90-step authenticated workflow regression. Signup/email OTP/OAuth, authenticated grading and certificate flows should also be tested in staging or manually as appropriate. Smoke checks do not use user passwords and do not create courses/accounts. TLS is still a separate requirement; this CD setup does not add HTTPS.

## Inspect and rerun

Use the repository **Actions → CI** run to view verification, per-service image builds and deploy status. Missing Secrets fail clearly; a failed matrix never starts deployment. Re-running a failed workflow reruns the same commit; a newer main tip causes an old deployment job to skip.

On the host:

```sh
sudo readlink -f /opt/lms-backend/current
cd /opt/lms-backend/current
sudo docker compose -p lms-backend --env-file /opt/lms-backend/.env \
  -f docker-compose.yml -f docker-compose.lightsail.yml ps
```

Private failure logs are named in the CI output but their contents are not printed there. Inspect them through the trusted administrator SSH connection. Do not share raw DB dumps, env files, or full resolved Compose output. Retain and move backups off-host according to the team's recovery policy; clean old releases/images only after verifying exact targets and retention needs.

## Tooling tests

```sh
node --test scripts/check-project.test.cjs scripts/deploy/*.test.cjs
bash -n scripts/deploy/lightsail.sh
sudo bash scripts/deploy/lightsail.test.sh
```

Shell tests use a fake Docker executable and a validated temporary directory. They never connect to Docker, Lightsail or a real DB. They test success, pending migrations/backup ordering, pull failure, backup failure, migration failure, container failure, smoke failure and invalid arguments.
