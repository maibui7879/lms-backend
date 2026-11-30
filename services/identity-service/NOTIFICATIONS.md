# Identity notifications

Before deploying this version, run all pending Identity migrations against its PostgreSQL database:

    npm run migration:run --workspace=@lms/identity-service

Set DATABASE_URL to the Identity database. The new migration, AddNotificationOutbox1796001000000, creates notification_outbox (UUID event ID, JSONB event, creation timestamp, nullable sent timestamp) and a partial pending-event index. No backfill or changes to existing user tables are required. Its down migration drops the table and any pending events; drain before rollback.

Build @lms/contracts before Identity. Install workspace dependencies normally to resolve Identity's declared amqplib and @types/amqplib dependencies; the shared lockfile must be refreshed by the coordinating agent (outside this change's permitted scope).

Set RABBITMQ_URL for dispatch. Without it, mutations still enqueue durably and dispatch resumes once configured. No SMTP dependency is used. The publisher polls every second, locks up to 25 pending rows with SKIP LOCKED, uses persistent messages and broker confirms, then marks rows sent in the same dispatch transaction. Failure or process termination leaves rows pending. A crash after publish can replay the same event ID; consumers must deduplicate it.

Exchange: lms.events (durable topic). Routing key: notification.requested.v1. The publisher binds the existing durable notification.course-review.v1 queue with its existing dead-letter configuration. Notification must support the generic contract before this publisher is enabled.

The global response envelope wraps GET /api/v1/internal/users/notification-administrators as data.userIds (plus request metadata). It selects only IDs of ACTIVE ADMIN users. Only notification-service tokens with the exact getNotificationAdministrators scope are authorized.
