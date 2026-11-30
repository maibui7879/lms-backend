# Course reports

Any active user except the course owner may report a PUBLISHED course, including one with SUSPENDED moderation. Enrollment is not required. Reports never change course moderation, publication or enrollment access.

All endpoints require authentication and return `{ data, meta: { requestId } }`. Admin routes additionally require an active ADMIN. Response fields are exactly `id`, `courseId`, `reporterId`, `reason`, `description`, `status`, `resolution`, `reviewedBy`, `createdAt`, `updatedAt`, `resolvedAt`, `version`. Timestamps are ISO UTC strings; resolution, reviewedBy and resolvedAt are initially null. Omitted description becomes an empty string. No other users can list a reporter's submissions through the personal endpoint.

| Method and path | Request / response |
| --- | --- |
| POST `/api/v1/courses/:id/reports` | `{ reason: string, description?: string }`, 201 with report |
| GET `/api/v1/reports/me` | `page`, `limit`; own reports as `{items,total,page,limit}` |
| GET `/api/v1/admin/course-reports` | `page`, `limit`, optional `status`, `courseId`; paginated reports |
| GET `/api/v1/admin/course-reports/:id` | Single report |
| PATCH `/api/v1/admin/course-reports/:id` | `{status, expectedVersion, resolution?}`, 200 with updated report |

Reason must be nonblank and at most 200 characters; optional description allows at most 5000 characters. Status for PATCH is exactly `IN_REVIEW`, `RESOLVED`, or `DISMISSED`. Expected version must be a positive integer. Resolution is at most 2000 characters and must be supplied and nonblank for either terminal status. Unknown fields, array/object statuses, malformed UUIDs and invalid pagination return 400. Page defaults to 1, limit to 20 (maximum 100); ordering is createdAt descending then id descending.

Allowed transitions are PENDING -> IN_REVIEW/RESOLVED/DISMISSED and IN_REVIEW -> RESOLVED/DISMISSED. Terminal reports are immutable. Each update locks the report row, checks the expected version (409 VERSION_CONFLICT on mismatch), increments version, sets reviewedBy, and appends a `course_report_actions` record with actor, from/to status, resolution, version and timestamp. Terminal decisions also set resolvedAt. Action records have no mutation API; a database trigger rejects UPDATE and DELETE, preserving status history. History remains internal and is not included in the report DTO.

The partial unique index permits one unresolved report per reporter/course, including concurrent submissions; duplicate attempts return 409 REPORT_ALREADY_PENDING. After resolution/dismissal a user may submit a new report. Creation locks the course for a consistent published-course check. The report FK restricts course deletion to preserve evidence.

Creation and the generic notification outbox entry commit in one transaction. Status updates commit report, action history and any terminal notification together; outbox failure rolls the whole mutation back. `REPORT_SUBMITTED` targets ADMINS. Both RESOLVED and DISMISSED send `REPORT_RESOLVED` to the reporter USER. Events always contain the actual non-null courseId, report ID as resourceId, and null revisionId. Titles/messages are fixed generic text and contain no report reason, description, resolution, or course title. IN_REVIEW emits no notification.

Migration `1796102000000-course-reports` adds the report/action tables, constraints, unique unresolved index and append-only trigger. It is registered but was not run during implementation. Unit and HTTP tests use transaction/repository doubles and do not access a live database. Contracts, gateway routes and notification consumers are owned by the parent task.
