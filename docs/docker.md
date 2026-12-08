# Run the backend with Docker Compose

Run commands from the repository root. [docker-compose.yml](../docker-compose.yml)
starts Gateway, Identity, Course, Quiz, Learning, Notification, and RabbitMQ.
PostgreSQL remains external; there is no database container or automatic migration
job. Back up the target databases and complete migration preflight before applying
schema changes.

## Runtime configuration

Prepare each application's existing runtime environment file on the host:

| Compose service | Runtime environment file                                                    | Default loopback port | Health route |
| --------------- | --------------------------------------------------------------------------- | --------------------- | ------------ |
| gateway         | [apps/api-gateway/.env](../apps/api-gateway/.env)                           | 3000                  | `/health`    |
| identity        | [services/identity-service/.env](../services/identity-service/.env)         | 3001                  | `/health`    |
| course          | [services/course-service/.env](../services/course-service/.env)             | 3002                  | `/health`    |
| quiz            | [services/quiz-service/.env](../services/quiz-service/.env)                 | 3003                  | `/health`    |
| learning        | [services/learning-service/.env](../services/learning-service/.env)         | 3004                  | `/`          |
| notification    | [services/notification-service/.env](../services/notification-service/.env) | 3005                  | `/health`    |

Compose injects these files as environment variables at container creation. They
are not copied or mounted into the images. Use Compose-compatible quoted values
for multiline PEM keys. The root [ignore rules](../.dockerignore) and Learning's
[context rules](../services/learning-service/Dockerfile.dockerignore) exclude
environment files, key files, key/secret directories, and database dump files.
Do not place credentials in application source files or build arguments.

Set each database service's `DATABASE_URL` to its intended external PostgreSQL
database, preserving the provider's TLS parameters. `localhost` inside a container
refers to that container. For a database on the Docker host, use
`host.docker.internal` (mapped through `host-gateway`); remote databases retain
their provider hostname. Identity and Quiz migration data sources have their own
existing TLS selection logic; verify it against the target provider during
preflight.

Supply Identity's signing keys, JWT issuer/TTLs, and the corresponding public keys
to the other apps. Supply the existing service-specific internal signing and
verification keys required by cross-service APIs. Use matching keys and audiences
across the relevant services; Compose does not generate credentials. Configure
SMTP, OAuth callback URLs, allowed browser origins, and Learning's public
certificate URL for the intended environment. Public callback and certificate
URLs should be reachable by the browser, not Docker DNS names.

Compose overrides runtime-file values for `NODE_ENV=production`, `MOCK_AUTH=false`,
`DB_SYNC=false`, fixed container ports, RabbitMQ, and service URLs. Internal traffic
uses `identity:3001`, `course:3002`, `quiz:3003`, `learning:3004`, and
`notification:3005`. All published ports bind only to `127.0.0.1`.
Root Compose variables `GATEWAY_HOST_PORT`, `IDENTITY_HOST_PORT`,
`COURSE_HOST_PORT`, `QUIZ_HOST_PORT`, `LEARNING_HOST_PORT`, and
`NOTIFICATION_HOST_PORT` can change host ports without changing internal URLs.

RabbitMQ uses a persistent named volume. Its local defaults are user `lms` and
password `dev-local-rabbitmq`; supply `LMS_RABBITMQ_USER` and
`LMS_RABBITMQ_PASSWORD` together through the shell or the root Compose environment
file to override them. These values are interpolated into an AMQP URL, so use
URL-safe credentials. Existing RabbitMQ volumes retain their original accounts;
changing initialization variables does not rotate existing credentials.
The default loopback ports are 5673 (AMQP) and 15673 (management), overridden by
`LMS_RABBITMQ_PORT` and `LMS_RABBITMQ_MANAGEMENT_PORT`.

## Validate and build

```sh
docker compose config --no-interpolate --no-env-resolution --quiet
docker compose config --no-interpolate --no-env-resolution --services
docker compose build gateway identity course quiz learning notification
```

Use a current Docker Compose v2 supporting `--no-env-resolution`. The validation
commands avoid expanding runtime environment files or printing their contents.
Avoid sharing full output from plain `docker compose config`, which can include
credentials. Container builds use the root context and the checked-in npm lockfile.

Each runtime image uses Node.js 24 Bookworm slim, production dependencies, compiled
JavaScript, and the nonroot `node` user. Shared contract/auth packages and synthetic
fixture IDs are included where needed. Gateway's build installs all workspace
dependencies and reads service controllers to regenerate its route manifest; only
compiled Gateway output, that manifest, and contract/OpenAPI assets enter its runtime.
Quiz includes its imported OpenAPI JSON. Learning retains its existing build/prune
approach, including production certificate font dependencies; its current entrypoint
does not load an external Swagger document.

## Apply migrations explicitly

After backup and preflight, use the compiled data sources in the built images.
These commands write to the configured databases; they are a separate operator
step and are never run by Dockerfile builds, entrypoints, or Compose startup.

```sh
docker compose run --rm --no-deps --workdir /app identity node /app/node_modules/typeorm/cli.js migration:run -d /app/services/identity-service/dist/database/data-source.js
docker compose run --rm --no-deps --workdir /app course node /app/node_modules/typeorm/cli.js migration:run -d /app/services/course-service/dist/database/data-source.js
docker compose run --rm --no-deps --workdir /app quiz node /app/node_modules/typeorm/cli.js migration:run -d /app/services/quiz-service/dist/database/data-source.js
docker compose run --rm --no-deps --workdir /app learning node /app/node_modules/typeorm/cli.js migration:run -d /app/services/learning-service/dist/database/data-source.js
docker compose run --rm --no-deps --workdir /app notification node /app/services/notification-service/dist/database/migrate.js
```

TypeORM is a production dependency of the five database services, so its compiled
CLI remains available without `ts-node`, Nest CLI, or source files. The Identity
command explicitly uses `/app` as its working directory because its data source
resolves environment paths relative to `process.cwd()`. Do not use Identity's npm
migration script inside the runtime image; it requires development dependencies.
Quiz's npm migration script also rebuilds, so use the compiled CLI command above.
Notification uses its own runner to create its schema before TypeORM creates the
migration ledger. Gateway has no database migrations.

## Start and inspect

Once migrations are complete:

```sh
docker compose up -d --wait
docker compose ps
docker compose logs --tail=100 gateway identity course quiz learning notification
docker compose down
```

The apps wait for RabbitMQ health; Gateway waits for the five upstream app health
checks. Identity and Quiz health checks ping PostgreSQL, Course checks its course
table, and Notification checks its table and broker connection. Gateway's health
route is process liveness. Learning's root route is also liveness only and does
not prove database connectivity or migration readiness. Inspect Learning through
an authenticated workflow after startup.

Gateway Swagger is available at `http://127.0.0.1:3000/docs` with JSON at
`/docs-json`. Identity, Course, Quiz, and Notification also expose `/docs` on their
own ports. `docker compose down` preserves the RabbitMQ volume. Stop any host-run
service using the same ports before starting Compose, or select different host
ports using the variables above.

## Lightsail deployment

The Lightsail override is `docker-compose.lightsail.yml`. It removes all upstream
and RabbitMQ host ports, adds restart policies and RAM/log limits, and exposes
only Gateway. Database URLs remain in the six private runtime environment files.
The deployed directory is `/opt/lms-backend` on Ubuntu at `3.104.48.121`.

Production internal authentication needs a Course-specific RSA key pair:
Course's `INTERNAL_JWT_PUBLIC_KEY` must match `COURSE_INTERNAL_JWT_PRIVATE_KEY`
in both Quiz and Learning. These callers sign short-lived, scoped service JWTs.
Do not substitute the user-login key or a development `COURSE_SERVICE_TOKEN`.
These settings are deployment secrets, not image build arguments. Restart/recreate
all three containers after changing them. Liveness checks alone do not verify
cross-service authentication; test enrolled quiz access and Learning progress too.

```sh
cd /opt/lms-backend
sudo docker compose -f docker-compose.yml -f docker-compose.lightsail.yml ps
sudo docker compose -f docker-compose.yml -f docker-compose.lightsail.yml up -d --no-build --wait
sudo docker compose -f docker-compose.yml -f docker-compose.lightsail.yml logs --tail=100 gateway
```

Root `.env` contains private broker credentials and deployment settings. Keep it
and service environment files mode `600`, with the deployment directory mode `700`.
Never commit or bake them into images. Only prebuilt images, Compose files and
private runtime environment files are required on the server; source is not copied.

The override defaults to a loopback bind. The current server explicitly sets
`LMS_BIND_ADDRESS=0.0.0.0` and `LMS_HTTP_PORT=80` in its private root environment.
`LMS_PUBLIC_URL` controls certificate verification links; `LMS_ALLOWED_ORIGINS`
must list the actual browser frontend origins. When adding HTTPS, update those
settings and Identity OAuth callback URLs/provider registrations together.

Current IP-based access is HTTP only. Do not send real passwords or access tokens
over the public HTTP connection. Configure a domain and HTTPS before real use;
an SSH tunnel can protect temporary local testing instead:

```sh
ssh -i /path/to/private-key.pem -N -L 3000:127.0.0.1:80 ubuntu@3.104.48.121
```

Then access `http://localhost:3000/docs` locally through the encrypted tunnel.
The former wed-snap containers were stopped with restart disabled. Their volumes,
images and `/opt/wed-snap` were retained for recovery; they were not deleted.
Avoid `docker system prune --volumes` or starting the old proxy while LMS owns port 80.

For automatic main-branch builds and deployments, see [CD setup](./cd.md).
The workflow is not activated by local edits alone: configure its GitHub
Environment secrets/variables and push the complete Docker/CD files to `main`.
