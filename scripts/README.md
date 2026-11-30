# Project workflow checker

Run from the repository root with Node 22+. Start the system separately. All live
requests use the Gateway, not direct service ports. No dependencies are added.

```powershell
npm run check:project
```

Without credentials, this performs non-mutating authentication boundary probes.
Write scenarios are explicitly reported as SKIP, not PASS.

## Full local test run

Use three **dedicated test accounts**: an active admin, approved instructor and
verified student. Do not use a production environment. Obtain credentials through
your local secret manager/environment; never commit them or put passwords in this
script. Set these variables before running:

| Variable                                        | Meaning                                         |
| ----------------------------------------------- | ----------------------------------------------- |
| `CHECK_GATEWAY_URL`                             | Gateway origin; default `http://127.0.0.1:3000` |
| `CHECK_ADMIN_EMAIL`, `CHECK_ADMIN_PASSWORD`     | Test admin credentials                          |
| `CHECK_TEACHER_EMAIL`, `CHECK_TEACHER_PASSWORD` | Test instructor credentials                     |
| `CHECK_STUDENT_EMAIL`, `CHECK_STUDENT_PASSWORD` | Test student credentials                        |
| `CHECK_ALLOW_WRITES`                            | Must equal `1` to allow fixture creation        |

```powershell
$env:CHECK_ALLOW_WRITES = '1'
npm run check:project -- --suites
```

`--suites` runs build, workspace unit/contract tests and workspace E2E tests before
the live scenarios. `--suites-only` runs those commands without live requests.
Existing DB E2E opt-ins remain governed by their own configuration. Suite logs are
printed to the terminal; tests are trusted project code and retain their existing
logging behavior. The checker itself does not log credentials, tokens or bodies.

The live workflow checks teacher authoring, course review/approval, learner
enrollment, snapshot versions, quiz access, answer-key isolation, save/resume,
optimistic locking, server-side grading, idempotent submission, results/review,
teacher statistics, learning progress and notification delivery. It polls Learning
for `SYNCED` and the teacher inbox for the **new course ID**. A missing broker or
consumer is a FAIL, not a simulated successful projection. Calls have timeouts;
mutating requests without idempotency keys are never automatically retried. Keyed
start/submit/certificate calls retry once on transport/5xx failure using the exact
same key and body; retries are printed and recorded separately in the report.

The script creates a uniquely titled course and quiz under the supplied instructor
and enrolls the supplied test student. It **retains fixtures**, records their IDs,
does not reset accounts, and never writes directly to the database. Failed scenarios
can leave partial fixtures. Inspect them manually after a run; there is no automatic
cleanup of published content. No email, OTP or account registration is triggered.

Reports are written to `.cache/project-check/<timestamp>.json` with per-check
duration/status and fixture IDs. Treat these reports as local test data. Exit codes:
`0` = requested checks passed with no SKIP; `1` = failure; `2` = incomplete/SKIP.
A failed scenario skips its dependent remainder while independent scenarios continue.

## Local broker and internal Quiz authentication

### Expanded notification regression

The standard live workflow now connects admin/instructor/student Socket.IO clients,
checks the admin submission notice and learner enrollment/graded notices, verifies
recipient isolation and mark-read ownership, and closes clients after the run.

Opt into the additional notification lifecycles with
`CHECK_EXTENDED_NOTIFICATIONS=1`. This also tests discussion replies, course
completion, certificate issue/replay/revocation, instructor request rejection and
approval, and a direct role change. **Only use a disposable student account:** the
last scenario temporarily upgrades it to instructor and restores it to student;
failure between those steps may leave the upgraded role for manual cleanup.
Certificates are test fixtures and are deliberately revoked. The script does not
test real signup/email delivery. New schema migrations must be applied first.

Start only the LMS broker with `docker compose up -d rabbitmq`. Host-run services
use `amqp://lms:dev-local-rabbitmq@127.0.0.1:5673`; Compose-run services use host
`rabbitmq` and port `5672`. The management UI is bound to loopback port `15673`.
The credentials in Compose are development-only; use deployment secrets for any
shared/production environment. The named broker volume preserves queues across
restarts. This does not start or configure a database container.

Learning signs a fresh four-minute RS256 service JWT for each internal Quiz request
using `QUIZ_INTERNAL_JWT_PRIVATE_KEY`. Quiz must trust its public counterpart in
`INTERNAL_JWT_PUBLIC_KEY`. These are internal service keys, not user-login keys.
The token audience is `quiz-service`, caller is `learning-service`, and scope is
the requested operation only. `QUIZ_SERVICE_TOKEN` remains a deprecated explicit
migration fallback when no signing key is configured; an invalid signing key never
falls back to it. Prefer signing configuration and leave the legacy variable empty.

## Coverage limits

This is a regression harness, not proof that the entire project has no bugs.
Real email/OTP, OAuth, refresh-token reuse, other-user
ownership with a second instructor/student, rich-text uploads, revision lifecycle,
certificate PDF/verification variants and broker outage/recovery fault injection require additional
scenarios/manual verification. Workspace suites may cover portions of these; the
live report does not claim they ran. Do not interpret passing authentication probes
as full service availability: a Gateway can reject requests while its upstream is down.

Test the checker itself:

```powershell
node --test scripts/check-project.test.cjs
```
