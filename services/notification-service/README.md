# Notification service

## Integrated events

The existing inbox and Socket.IO API also supports:

- Identity: instructor request submitted (active administrators), approved/rejected,
  and direct role changes (affected user).
- Course: course/revision submitted (active administrators), discussion roots
  (instructor) and replies (root author), excluding the actor themselves.
- Learning: course completion and certificate issuance/revocation (learner).
- Quiz: graded attempts, using the existing `quiz.attempt.graded.v2` event; no
  additional result event or answer-key content is emitted.

Generic events use `notification.requested.v1`, with producer/audience validation.
User-directed events deduplicate by event ID and recipient; admin fan-out uses the
same per-recipient key so a partial delivery can be replayed safely. Notification
resolves active admin IDs through Identity's scoped internal endpoint. Failures
retry rather than silently dropping the audience. This endpoint stays private at
the Gateway. Broker publishing permissions must remain limited to trusted services.

Run the new `GeneralNotifications1796100000000` migration before enabling these
consumers. `courseId` is now nullable for account notifications; optional
`resourceId` identifies the related application, discussion, attempt or certificate.
Clients should choose navigation by `type` and context rather than assuming every
notification links to a course. Legacy course notifications remain valid.

Identity and Learning have their own transactional outbox migrations. All producers
and Notification must use the same broker virtual host. SMTP/OTP stays in Identity.

For legacy Quiz databases, also apply `AddSentOutboxStatus1796101000000` and
`ReconcileOutboxPublishedConstraint1796101000001`. They preserve old `PUBLISHED`
records while allowing the publisher's `SENT` status with a publication timestamp.
Without both fixes, PostgreSQL can roll back the batch after broker confirmation,
repeating its first event and starving later events. No outbox rows are deleted.

## Existing course notifications

Course reports use `REPORT_SUBMITTED` for the active administrator audience and
`REPORT_RESOLVED` for the reporter when an administrator resolves or dismisses the
report. Both require a `courseId` and a report ID in `resourceId`. Submission
messages must not expose the reporter's identity or sensitive report text;
administrators read details using the protected reports API. Delivery uses the
existing idempotent inbox and Socket.IO path and needs no new notification table.

Course moderation emits `COURSE_SUSPENDED` and `COURSE_UNSUSPENDED` through
the same transactional outbox. These events target only the course owner and
include the administrator's reason in `message`. Both `courseId` and the owner
recipient are required; admin broadcast or course-less moderation events are
rejected. Inbox and Socket.IO use the same existing delivery path. No new
Notification database migration is needed for these two types.

Supports Course/revision review decisions and successful enrollments. Enrollment
events use course.enrollment.created.v2 and notify the student, deduplicated by
enrollmentId. Course optionally supplies courseTitle without changing the snapshot
payload. Notification uses its own durable queue, not Learning's enrollment queue.

Standalone Nest service on port 3005. Uses the monorepo's existing dependency versions and shared contracts/auth packages. Authentication always verifies an Identity RS256 access token and current account access; mock headers are never accepted.

From the repository root run `npm run build -w @lms/notification-service`, `npm test -w @lms/notification-service`, or `npm run test:e2e -w @lms/notification-service`. Dependencies resolve from the root installation. Build shared contracts/auth first if their outputs are missing.

Provision the service environment from [.env.example](./.env.example). Keep real credentials in the local environment. Use the same DATABASE_URL as the other services. Synchronization is always disabled. After building, run `npm run migration:run -w @lms/notification-service`; the runner creates the notification schema before TypeORM initializes its migration ledger, then applies transactional migrations. All inbox data lives in notification.notifications.

`GET /health/live` reports liveness. `GET /health` executes SELECT 1 and checks broker connectivity when RABBITMQ_URL is configured. Swagger uses the notification OpenAPI contract at `/docs` and `/docs-json`.

Inbox HTTP endpoints are under `/api/v1/notifications`; Socket.IO uses `/notifications`, with a bare signed JWT in handshake auth.accessToken. Allowed browser origins come from NOTIFICATION_ALLOWED_ORIGINS. Socket connections expire with the JWT and recheck Identity before each delivery.

The consumer and inbox service persist broker events idempotently before acknowledging: review notifications use eventId; enrollment notifications use enrollmentId so redelivery with a different eventId cannot create a duplicate. Invalid messages go to notification.course-review.v1.dead; transient storage failures are retried through a five-second delayed queue, up to five retries, then sent to the dead-letter queue. Broker recovery reconnects automatically. The dispatcher polls committed rows every two seconds. Socket delivery and dispatch are single-instance; multi-instance deployment requires shared delivery coordination. Inbox reads remain the durable source of notifications.

Course publishes via its transactional outbox. Both services must use the same RabbitMQ virtual host and exchange lms.events. Course declares durable notification routing before publishing so events remain queued even before the first Notification startup. Broker publishers must be restricted to trusted services; schema validation is not cryptographic proof of the producer.

Docker uses the root Compose definition and this service's Dockerfile. No database container is required. If RabbitMQ runs on the host, set its URL to host.docker.internal rather than localhost inside containers. Migrations are explicit, not run at service startup. Gateway forwards the HTTP inbox endpoints and Socket.IO transport to this service.

## Tổ chức mã nguồn

- [auth/](src/auth/): xác thực HTTP/Socket và tạo service JWT gọi Identity.
- [common/](src/common/): request context và chuẩn hóa lỗi HTTP.
- [health/](src/health/): kiểm tra tình trạng service.
- [controllers/](src/modules/notifications/controllers/): tiếp nhận request hộp thư.
- [services/](src/modules/notifications/services/): đọc/đánh dấu thông báo, ghi inbox chống trùng và dispatcher gửi realtime; mỗi service có trách nhiệm riêng.
- [mappers/](src/modules/notifications/mappers/): kiểm tra event, tạo nội dung và chuyển entity thành response.
- [consumers/](src/modules/notifications/consumers/): kết nối RabbitMQ, ACK, retry và DLQ.
- [gateways/](src/modules/notifications/gateways/): kết nối Socket.IO và gửi tới đúng người nhận.
- [entities/](src/modules/notifications/entities/) và [database/](src/database/): persistence và migration.

Luồng nhận: Consumer → kiểm tra/chuyển event → ghi inbox chống trùng → ACK. Luồng gửi: Dispatcher → Socket Gateway; API đọc hộp thư vẫn dùng dữ liệu đã lưu nếu client bỏ lỡ realtime.
