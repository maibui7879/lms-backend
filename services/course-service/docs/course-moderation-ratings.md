# Course moderation and learner ratings

Course moderation is independent of publication: `moderationStatus` is `ACTIVE` or `SUSPENDED`. Existing rows default to `ACTIVE`. Suspension does not change publication status, content version, or enrollment pins.

All responses use `{ data, meta: { requestId } }`, except DELETE (204). IDs are UUIDs; review/audit timestamps are ISO UTC strings. Unknown mutation fields are rejected.

| Method and path | Access | Request / response |
| --- | --- | --- |
| POST `/api/v1/admin/courses/:id/suspend` | Active admin | `{ expectedVersion: positive integer, reason: nonblank string <= 2000 }` -> course |
| POST `/api/v1/admin/courses/:id/unsuspend` | Active admin | Same request -> course |
| GET `/api/v1/admin/courses/:id` | Active admin | Course including moderationStatus and `audit` array |
| GET `/api/v1/courses/:id/learner-reviews` | Public, published active course | `page` >= 1, `limit` 1..100; returns `{items,total,page,limit}` |
| GET `/api/v1/courses/:id/rating` | Public, published active course | `{averageRating: number or null, reviewCount: integer}` |
| POST `/api/v1/courses/:id/learner-reviews` | Active enrolled user | `{rating: integer 1..5, comment?: string <= 5000}` -> review (201) |
| PATCH `/api/v1/courses/:id/learner-reviews/me` | Active enrolled author | Same request; replaces rating/comment (omitted comment becomes empty) |
| GET `/api/v1/courses/:id/learner-reviews/me` | Active author | Own review |
| DELETE `/api/v1/courses/:id/learner-reviews/me` | Active author | 204; missing review returns 404 |

A review contains only `id`, `courseId`, `userId`, `rating`, `comment`, `createdAt`, and `updatedAt`. One review per user/course is enforced by a database unique constraint, including concurrent requests. Owners cannot self-review. Create/update require an ACTIVE or COMPLETED enrollment and a PUBLISHED course. Enrolled learners may create/update their review while the published course is suspended; public reviews and aggregates remain hidden until unsuspension. Authors can read/delete their own review after enrollment cancellation. Aggregates compute directly from current reviews, so edits and deletions are reflected immediately; empty courses return null average and zero count.

Suspended courses return 404 from public detail, review list and rating endpoints and are excluded from public listing/search. New enrollment returns 409. Existing enrolled learners retain their pinned learning outline and internal learning access. Owners retain their instructor detail/list views; admins use the admin detail endpoint.

Moderation locks the course row, checks expectedVersion (409 VERSION_CONFLICT on stale writes), increments the course version, and commits status, immutable audit entry, and generic notification outbox row together. Repeating the current status returns 409. Audit fields: `id,targetId,actorId,action,reason,previousStatus,status,createdAt`. Owner notifications use `COURSE_SUSPENDED` / `COURSE_UNSUSPENDED`. Enrollment takes a shared course row lock, so enrollment and suspension serialize.

The migration is registered but must be applied through the normal deployment process; it was not executed during implementation. Gateway routes, contracts/OpenAPI and Notification consumption are updated alongside Course. Course reports are documented separately in [course-reports.md](./course-reports.md). No instructor-rating or Identity changes are included. The existing `/courses/:id/reviews` endpoint remains authoring approval history.
