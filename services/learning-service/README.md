# Learning Service — Hướng dẫn TV4 nhận việc

Owner: chưa chốt tên. Workspace `@lms/learning-service`, port mặc định 3004, branch hiện có `feat/learning/progress`. Theo [README nhận việc](../../README.md) và đọc [AGENTS.md](AGENTS.md) trước khi sửa.

## Trạng thái và phạm vi

Learning có các nhóm Progress, Mastery, Recommendations, Certificates và Instructor Reports với PostgreSQL. Các API cần đăng nhập xác thực access token RS256 do Identity cấp và đọc trạng thái tài khoản hiện tại qua API nội bộ của Identity. Consumer nhận kết quả chấm quiz để áp dụng policy của chương và khóa. MongoDB Atlas dự kiến phục vụ activity và read model.

Course sở hữu cấu trúc/requirements/enrollment; Quiz sở hữu câu hỏi và kết quả chấm. Learning không tự tạo danh sách required lessons hoặc chấm lại quiz.

PRG-01 đến PRG-08 đã qua rà soát và kiểm thử bởi hai agent: bộ đầy đủ 56/56 E2E với PostgreSQL/RabbitMQ và 10/10 mock API; vòng độc lập 32/32 E2E thuộc ba suite và 10/10 mock. Course/Quiz vẫn là provider giả. Khóa chỉ báo `COMPLETED` khi đủ policy và các bài bắt buộc đã được xác nhận qua PRG-01; thời điểm hoàn thành bao gồm lần xác nhận bài cuối. Quiz bị sửa dùng đúng phiên bản và ngưỡng mới, không loại kết quả hợp lệ do migration đến muộn. Chi tiết và ví dụ nằm trong [WORK.md](../../WORK.md) và [báo cáo kiểm thử](test/TEST_REPORT.md).

## Contracts phải đọc

| Nguồn                                                                                                                                                | Mục đích                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [Learning DTO](../../packages/contracts/src/http/learning.ts)                                                                                        | Progress/resume/dashboard, receipt, mastery/certificate        |
| [Course policy](../../packages/contracts/src/http/course.ts)                                                                                         | Immutable requirements theo contentVersion                     |
| [Internal DTO](../../packages/contracts/src/internal/integration.ts)                                                                                 | Structure, access, graded summary và attempt access            |
| [Enrollment v2](../../packages/contracts/src/events/enrollment-created.v2.ts), [graded v2](../../packages/contracts/src/events/attempt-graded.v2.ts) | Khởi tạo/cập nhật theo version                                 |
| [Domain events](../../packages/contracts/src/events/domain-events.ts)                                                                                | Completion/certificate events tùy consumer                     |
| [Learning OpenAPI](../../packages/contracts/openapi/learning.json)                                                                                   | HTTP catalog đầy đủ                                            |
| [Baseline](../../packages/contracts/README.md)                                                                                                       | Completion, receipt, retry/DLQ/replay và thuật toán cần review |

API: item/lesson completion; lesson/course progress; resume; dashboard/mastery/recommendations; certificates; owner statistics/learner summaries; sync receipt và internal learner progress. Không thay percent progress bằng kết luận course completed.

## Mục tiêu và cách thực hiện

Xây dựng backend theo dõi học tập, tiếp tục bài đang học, xác định hoàn thành và cấp chứng chỉ theo policy. Thực hiện sáu giai đoạn, kiểm thử từng bước trước khi chuyển tiếp. Khi provider chưa sẵn sàng, dùng fake adapter đúng contracts trong test và ghi rõ phần chưa tích hợp thật.

### Giai đoạn 1 — Chuẩn bị hệ thống và dữ liệu tiến độ

**Mục tiêu:** Có nơi lưu trạng thái học tập chính thức và cơ chế xử lý event an toàn.

**Công việc cụ thể:**

1. Triển khai config validation, PostgreSQL connection/migrations, health và kiểm tra user/service credentials.
2. Thiết kế progress theo `enrollmentId` và `contentVersion`, checkpoint có revision. Khóa chống cấp trùng chứng chỉ là `(userId, courseId, contentVersion)`.
3. Tạo processed_events và receipts; chuẩn bị transaction cập nhật cùng progress.
4. Chuẩn bị kết nối Atlas bằng MongoDB Native Driver, collections/indexes và projection outbox theo mục kiến trúc bên dưới. Thiết kế cả hai DB ngay từ đầu, chưa cần triển khai toàn bộ truy vấn dashboard.

**Giải thích thuật ngữ:** Migration thay đổi bảng; checkpoint là vị trí học gần nhất; revision phát hiện cập nhật cũ; processed_events lưu event đã xử lý; receipt ghi trạng thái đồng bộ; transaction làm các thay đổi cùng thành công hoặc cùng hủy.

**Kết quả cần đạt:** PostgreSQL schema có ràng buộc chống trùng; có Atlas connection lifecycle, index setup và thiết kế đồng bộ. Health phân biệt PostgreSQL không sẵn sàng với MongoDB degraded; PostgreSQL là nguồn progress chính thức.

**Cách kiểm thử:** DB test mới chạy được migrations; config thiếu/DB lỗi được phát hiện; DB từ chối processed_event/certificate trùng. Thử rollback transaction để xác nhận không ghi receipt thành công khi progress chưa commit.

Kiểm tra Atlas ping/index setup khi kết nối được; khi Atlas mất mạng, service báo degraded và các API dùng PostgreSQL vẫn hoạt động. Cấu hình MongoDB sai/thiếu phải được phát hiện, không âm thầm bỏ integration.

### Giai đoạn 2 — Kết nối Course và Quiz

**Mục tiêu:** Learning sử dụng đúng cấu trúc, điều kiện học và kết quả đánh giá từ service sở hữu dữ liệu.

**Công việc cụ thể:**

1. Viết Course adapters đọc enrollment/access và learning structure/completion policy theo contentVersion.
2. Viết Quiz adapters đọc graded summary và attempt access để xác minh user/version/event identity.
3. Kiểm tra dữ liệu trả về qua contracts, đặt timeout và phân biệt not-found, denied, unavailable.
4. Thống nhất luồng kiểm tra học tuần tự với Course, tránh hai API gọi vòng nhau.
5. Chốt nguồn activity: chỉ ghi hành động đã được Learning xác thực và commit, hoặc kết quả Quiz đã xử lý thành công; không coi request đến/client telemetry là bằng chứng hoàn thành. Liệt kê payload projection tối thiểu cùng version.

**Giải thích thuật ngữ:** Adapter kết nối provider; immutable snapshot là cấu trúc đã chốt không bị sửa; timeout giới hạn thời gian chờ; service credential xác thực service gọi nội bộ.

**Kết quả cần đạt:** Có thể lấy metadata cần thiết mà không join DB hoặc đoán version từ fixture IDs; có fake adapter trong test nếu provider chưa xong.

**Cách kiểm thử:** Course/policy khác version, attempt của user khác, token sai scope, provider 404/timeout/unavailable và payload sai schema. Không biến dependency lỗi thành cho phép học hoặc course completed.

### Giai đoạn 3 — Nhận đăng ký và khởi tạo tiến độ

**Mục tiêu:** Mỗi enrollment được khởi tạo progress một lần theo đúng requirements snapshot.

**Công việc cụ thể:**

1. Tạo queue/consumer cho course.enrollment.created.v2; đọc pinned contentVersion và lấy structure đúng version.
2. Ghi processed_events cùng dữ liệu khởi tạo progress trong transaction.
3. ACK sau commit; xử lý event lặp và cancellation theo baseline, giữ lịch sử học tập.
4. Trong transaction khởi tạo/cancel enrollment, ghi activity journal và projection job để worker tạo/cập nhật MongoDB read model. ACK RabbitMQ không chờ MongoDB.

**Giải thích thuật ngữ:** Queue là hàng đợi event; consumer xử lý event; ACK xác nhận đã xử lý cho broker; deduplication ngăn áp dụng event trùng; pin version giữ requirements của lần đăng ký.

**Kết quả cần đạt:** Nhận enrollment v2 tạo progress đúng user/course/version; gửi lại không tạo thêm dữ liệu hoặc reset tiến độ.

**Cách kiểm thử:** Gửi một event nhiều lần, rollback giữa các bước, consumer khởi động lại và snapshot provider không có. Thử cancellation/event đến trễ; xác nhận không xóa lịch sử hoặc mở lại quyền học trái policy.

### Giai đoạn 4 — Progress, completion của item/lesson và resume

**Mục tiêu:** Học viên xem tiến độ, hoàn thành nội dung hợp lệ và tiếp tục đúng vị trí đang học.

**Công việc cụ thể:**

1. Viết đọc item/lesson/course progress và completion theo enrollment/sequence policy.
2. VIDEO/READING xác nhận theo baseline; không cho client tự đánh dấu QUIZ completed.
3. Save/get resume kiểm tra course/lesson/item/version, video duration và expectedRevision; không có checkpoint trả data:null.
4. Cung cấp internal learner summaries cho Course/Gateway; không suy ra course completed chỉ từ progressPercent.
5. Khi progress/checkpoint thực sự thay đổi, ghi activity và projection job cùng transaction PostgreSQL. Lặp request không tạo activity giả; không ghi mọi nhịp video vào activity history.

**Giải thích thuật ngữ:** Progress là trạng thái học; completion xác nhận hoàn thành; resume tiếp tục từ checkpoint; sequence policy quy định thứ tự học; stale revision là phiên cập nhật đã cũ.

**Kết quả cần đạt:** API đúng user và snapshot; PUT lặp không cộng số bài; checkpoint chỉ thay vị trí, không tự chứng minh đã hoàn thành.

**Cách kiểm thử:** Sai owner/course/version, enrollment canceled, item chưa mở, video position quá duration, stale checkpoint và PUT completion lặp. CompleteLesson khi required items chưa hoàn thành phải bị chặn; dùng dữ liệu assessment do test tạo khi graded consumer chưa xong.

### Giai đoạn 5 — Kết quả quiz, hoàn thành khóa học và receipt

**Mục tiêu:** Cập nhật requirements từ quiz và công bố trạng thái đồng bộ dựa trên dữ liệu đã commit.

**Công việc cụ thể:**

1. Consume quiz.attempt.graded.v2; chỉ áp dụng kết quả đúng course/quiz/assessmentVersion và policy snapshot.
2. Tính course completed từ mọi required item và required graded assessment; practice không thay graded requirement.
3. Ghi processed_events, progress/mastery và receipt trong cùng transaction; thêm sync endpoint xác minh attempt owner qua Quiz.
4. Triển khai retry/DLQ/failure receipt/replay; phát completion event qua outbox khi có consumer thực tế.
5. Cùng transaction xử lý quiz, ghi activity và snapshot job cho MongoDB; projection retry có trạng thái riêng, không thay đổi receipt SYNCED của Learning.

**Giải thích thuật ngữ:** PENDING là đang chờ đồng bộ; SYNCED là xử lý đã commit; FAILED chỉ có khi có failure receipt bền vững. DLQ giữ event xử lý thất bại sau retry; replay xử lý lại event gốc đã giữ identity.

**Kết quả cần đạt:** Không cộng trùng/giảm progress do event trễ; 100% item vẫn có thể chưa completed nếu assessment chưa đạt; receipt phản ánh đúng transaction PostgreSQL.

**Cách kiểm thử:** Duplicate/out-of-order/wrong-version event, crash trước ACK, retry hết lượt, replay FAILED → PENDING → SYNCED và attempt không tồn tại/sai owner. Kiểm tra broker DLQ/outbox SENT không tự trở thành FAILED/SYNCED và Quiz GRADED vẫn tồn tại khi Learning pending.

### Giai đoạn 6 — Dashboard, mastery, chứng chỉ và projection

**Mục tiêu:** Hoàn thiện chức năng tổng hợp và bằng chứng hoàn thành theo policy đã review.

**Công việc cụ thể:**

1. Dashboard, recommendations, mastery theo skill evidence/algorithmVersion và thống kê theo đúng quyền.
2. Cấp/list/verify certificate khi đủ điều kiện; chống cấp trùng và giới hạn dữ liệu verification công khai.
3. Sử dụng MongoDB activity/read model đã chuẩn bị từ giai đoạn 1 để truy vấn tổng hợp; hoàn thiện fallback, theo dõi độ trễ và rebuild từ PostgreSQL.
4. Hoàn thiện event có consumer, integration tests và tài liệu vận hành/replay.

**Giải thích thuật ngữ:** Mastery là mức độ thành thạo tính từ bằng chứng học tập; projection/read model là bản dữ liệu tổng hợp phục vụ đọc; rebuild dựng lại projection; certificate là chứng chỉ; eligibility là điều kiện được cấp.

**Kết quả cần đạt:** Dashboard/báo cáo đúng quyền, certificate duy nhất và projection phụ không quyết định official progress. Policy mastery/certificate cần owner review trước triển khai.

**Cách kiểm thử:** Không có evidence, không đủ điều kiện certificate, cấp đồng thời/retry, public verification không lộ email/IDs, owner khác đọc thống kê. Dừng Atlas để kiểm tra PostgreSQL progress/receipt đã commit vẫn đúng; ghi rõ E2E thật và adapter còn giả.

## Kiến trúc lưu trữ PostgreSQL + MongoDB và cơ chế đồng bộ dữ liệu

Đây là thiết kế triển khai nội bộ để owner review, chưa phải collection/table/worker đã chạy. Không thay đổi public DTO hoặc event contracts hiện có. Chuẩn bị kết nối và schema hai DB từ giai đoạn 1; bổ sung dữ liệu từng bước ở giai đoạn 3–5; giai đoạn 6 hoàn thiện truy vấn tổng hợp và vận hành.

### Phân chia trách nhiệm và luồng dữ liệu

| Dữ liệu                                     | PostgreSQL chính thức                                                 | MongoDB Atlas                                                 |
| ------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------- |
| Enrollment reference, requirements snapshot | Giữ reference/version và requirements nhận từ Course                  | Chỉ sao chép metadata cần cho read model                      |
| Item/lesson/course progress, checkpoint     | Nguồn quyết định quyền học, completion và vị trí resume               | Bản tổng hợp có thể chậm hơn, không dùng cấp quyền            |
| Kết quả assessment/mastery và certificate   | Giữ evidence đã xác minh, trạng thái chính thức và unique constraints | Chỉ dữ liệu tổng hợp phục vụ đọc; không lưu answer keys/token |
| processed_events, sync receipt              | Dedup và xác nhận Quiz → Learning đã commit                           | Không quyết định hoặc thay đổi SYNCED                         |
| Activity history                            | Journal bền vững của các thay đổi đã chấp nhận                        | Timeline để tìm kiếm/phân trang                               |
| Projection jobs/delivery                    | Hàng đợi bền vững, retry/error và sourceRevision                      | Document chứa revision đã áp dụng và projectedAt              |

```mermaid
flowchart TD
    A[HTTP completion/resume hoặc RabbitMQ event] --> B[Xác thực và kiểm tra Course/Quiz]
    B --> C[Transaction PostgreSQL]
    C --> D[Progress/checkpoint/mastery và processed_events/receipt nếu có]
    C --> E[Activity journal và projection outbox]
    D --> F[Commit: trả HTTP hoặc ACK RabbitMQ]
    E --> F
    F --> G[Worker đọc projection jobs đã commit]
    G --> H[Upsert activity và read model trong Atlas]
    H --> I[Đánh dấu delivery thành công trong PostgreSQL]
    G --> J[Lỗi Atlas: lưu retry/error, không sửa progress hoặc receipt]
    J --> G
    D --> K[API progress/resume/certificate/sync đọc PostgreSQL]
    H --> L[Timeline và truy vấn tổng hợp có thể đọc MongoDB]
```

Luồng đồng bộ chọn **transactional outbox trong PostgreSQL + worker polling nội bộ**. Không ghi hai DB trực tiếp trong controller, không yêu cầu một transaction xuyên PostgreSQL/MongoDB, không cần thêm RabbitMQ event public chỉ để đồng bộ Atlas. RabbitMQ business outbox và MongoDB projection outbox có mục tiêu/delivery riêng: SENT tới broker không có nghĩa projection đã xong.

### Collections và indexes cần chuẩn bị

Mỗi môi trường dùng database Atlas riêng; một MongoClient dùng chung theo lifecycle service, đóng khi shutdown, timeout/pool được cấu hình. Thiết lập collections, validation và named indexes bằng script setup có version, chạy lại an toàn; không chạy createIndex theo từng request. Tài khoản runtime không cần quyền quản trị cluster. Dùng UUID string nhất quán và BSON Date cho thời gian, chuyển sang ISO UTC khi map DTO.

| Collection                   | Document chính                                                                                                                                                                                                                                                                                          | Index cần có                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `learning_activities`        | `_id = activityId`; userId, courseId, enrollmentId, contentVersion, type, lessonId/itemId/attemptId nếu có, occurredAt, sourceRevision, projectionSchemaVersion, projectedAt; metadata allowlist tối thiểu                                                                                              | `_id` unique mặc định; `{userId:1, occurredAt:-1, _id:-1}` cho timeline; `{courseId:1, occurredAt:-1, _id:-1}` cho lịch sử khóa học                                                                 |
| `learner_course_read_models` | `_id = enrollmentId`; userId, courseId, contentVersion, enrollmentStatus, learningStatus, completedRequiredItems/totalRequiredItems, passedRequiredAssessments/totalRequiredAssessments, progressPercent, mastery summary nếu có, sourceRevision, sourceUpdatedAt, projectionSchemaVersion, projectedAt | `_id` unique; `{userId:1, sourceUpdatedAt:-1, _id:1}` cho dashboard; `{courseId:1, learningStatus:1, _id:1}` cho thống kê; `{userId:1, courseId:1}` unique theo baseline một enrollment/course/user |

Các document activity không nhúng mảng lịch sử tăng mãi vào learner read model. Không cần collection `processed_events` MongoDB để quyết định progress: PostgreSQL đã giữ business dedup; activityId/revision xử lý projection retry. Không thêm bảng tổng hợp đếm bằng `$inc` mỗi lần nhận event vì gửi lặp có thể cộng trùng; ban đầu dùng aggregation trên learner read models. Nếu sau này materialize course statistics, phải thiết kế revision/dedup riêng trước.

Activity types nội bộ đề xuất: ENROLLMENT_INITIALIZED, ENROLLMENT_CANCELLED, ITEM_COMPLETED, LESSON_COMPLETED, RESUME_SAVED, ASSESSMENT_APPLIED, COURSE_COMPLETED, CERTIFICATE_ISSUED. Chúng không phải tên RabbitMQ event mới. RESUME_SAVED chỉ xuất khi checkpoint mới được chấp nhận và thực sự thay đổi; payload không chứa nội dung bài học/video URL bí mật. Chưa triển khai endpoint nhận video heartbeat/telemetry, không tự thêm vào phạm vi.

Không bật TTL xóa activity ngay trong baseline. Muốn đặt retention phải chốt thời gian và khả năng rebuild với owner; xóa MongoDB không được làm mất bản journal/archive đáng tin cậy trong khoảng lịch sử đã cam kết.

### Dữ liệu PostgreSQL phục vụ đồng bộ

Tên bảng dưới đây là gợi ý nội bộ cho migration, không phải API contract:

- `learning_activity_journal`: activityId unique, operation/event identity, enrollmentId/userId/courseId/contentVersion, type, occurredAt và payload allowlist. Lưu lịch sử đã chấp nhận để dựng lại timeline; processed_events chỉ có ID là không đủ để rebuild toàn bộ lịch sử.
- `learning_projection_outbox`: jobId unique, enrollmentId, sourceRevision, projectionSchemaVersion, activityIds, snapshot read model, createdAt, status, attempts, nextAttemptAt, leaseUntil, lastError công khai. Snapshot/revision phải được tạo từ cùng transaction với thay đổi nguồn.
- `learning_projection_versions`: một revision tăng đơn điệu theo enrollment aggregate; khóa row trước khi thay progress/checkpoint/mastery/certificate. Mọi thay đổi ảnh hưởng read model phải tăng revision chung này; không dùng riêng contentVersion hoặc revision checkpoint để so thứ tự toàn aggregate.
- Delivery theo job và collection/generation cần được lưu bền vững nếu worker xử lý nhiều đích; chỉ đánh dấu job DONE khi mọi đích yêu cầu đã ghi thành công hoặc được revision mới hơn thay thế hợp lệ. Không đổi trạng thái business receipt để biểu diễn lỗi worker.

HTTP idempotency và business event dedup diễn ra trước khi tạo thêm activity/job. Retry cùng mutation đã commit không tạo journal mới. Một transaction có thể tạo nhiều activities nhưng chỉ cần snapshot cuối cùng của enrollment ở sourceRevision đó; occurrence của từng activity vẫn được giữ riêng.

### Cách worker áp dụng dữ liệu và chống ghi đè cũ

1. Worker claim batch job đến hạn bằng lease trong transaction PostgreSQL ngắn; tránh hai worker claim cùng job. Không giữ transaction/row lock trong lúc chờ Atlas. Lease hết hạn cho phép worker khác nhận lại sau crash.
2. Ghi từng activity bằng upsert theo `_id = activityId` với dữ liệu bất biến (`$setOnInsert`); gửi lại cùng activity không tạo timeline trùng.
3. Với read model, chỉ áp dụng snapshot khi sourceRevision mới lớn hơn revision đang có. Dùng thao tác cập nhật atomic có kiểm tra revision; không làm read rồi ghi đè vô điều kiện. Payload là snapshot đầy đủ, không phải tăng/giảm counters bằng delta.
4. Nếu chưa có document, insert theo enrollmentId. Nếu hai worker insert cạnh tranh gây duplicate key, đọc lại revision và tiếp tục theo quy tắc so sánh; không coi mọi duplicate key là đã thành công. Nếu update có điều kiện không match, xác minh document hiện tại có revision bằng hoặc cao hơn trước khi coi snapshot cũ đã được thay thế.
5. Chỉ sau khi activities và read model đã áp dụng, worker ghi delivery/DONE trong PostgreSQL. Atlas có thể thành công nhưng bước đánh dấu DONE thất bại: retry cùng IDs/revision, không tạo thêm tác động.

MongoDB đảm bảo atomicity ở mức một document; nhiều document/collections không tự thành một transaction. Do đó timeline và read model có thể tạm lệch nhau trong lúc retry; chúng không được dùng để quyết định quyền học/chứng chỉ. Xem [MongoDB atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) và [updateOne/upsert](https://www.mongodb.com/docs/manual/reference/method/db.collection.updateone/). Không dùng filter revision kèm upsert một cách mù quáng rồi bỏ qua duplicate-key: lỗi index khác có thể là dữ liệu hỏng cần xử lý.

### Thời điểm cập nhật và hành vi khi dữ liệu trễ

| Nhu cầu                                                                                | Cách đọc/đồng bộ                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trả kết quả completion/resume, kiểm tra điều kiện course/certificate, đọc sync receipt | Đọc PostgreSQL ngay sau commit; không đợi Atlas và không dùng projection thay quyết định chính thức                                                                                                                         |
| Dashboard hiển thị tiến độ ngay sau thao tác                                           | Dùng response mutation hoặc GET progress chính thức; nếu dùng MongoDB để tổng hợp thì không hứa read-your-writes                                                                                                            |
| Timeline và báo cáo tổng hợp                                                           | Đồng bộ nền; mục tiêu demo: poll mỗi 1 giây, nhìn thấy thay đổi trong khoảng 5 giây khi hệ thống khỏe. Đây là mục tiêu cần benchmark, không phải SLA đã đo                                                                  |
| Atlas mất kết nối/read model quá cũ                                                    | API đã có trong contracts dùng fallback PostgreSQL theo cùng DTO khi có truy vấn tương đương; nếu không thể cung cấp dữ liệu thì trả 503. Không trả danh sách rỗng giả thành công hoặc sửa meta/error fields ngoài contract |

Theo dõi số pending/failed jobs, tuổi job chưa xử lý lâu nhất, lần worker thành công cuối và sourceRevision so với projection revision. `projectedAt` một mình không chứng minh không có job mới đang chờ. Các số liệu này nằm trong logs/metrics vận hành; muốn expose projection freshness trên public API phải review contracts trước.

Health: liveness chỉ kiểm tra process. Readiness cho API chính yêu cầu PostgreSQL; Atlas lỗi báo component degraded và vẫn phục vụ các thao tác chính thức dùng PostgreSQL. Config thiếu/sai URI là lỗi cấu hình cần sửa; Atlas tạm thời unavailable không được làm mất progress. Cấu hình timeout MongoClient có giới hạn để việc chờ Atlas không giữ HTTP request vô hạn; tham khảo [Node Driver connection options](https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/).

### Ví dụ PostgreSQL thành công nhưng MongoDB thất bại

Ví dụ giả định cho thiết kế, chưa phải dataset hoặc kết quả test đã chạy: event quiz E được xử lý cho enrollment N ở sourceRevision 12.

1. Transaction PostgreSQL lưu graded evidence/progress, processed_events(E), receipt SYNCED, activity A và projection job J cùng revision 12, rồi commit. Consumer ACK E.
2. Worker không kết nối được Atlas: J chuyển RETRY, ghi attempts/nextAttemptAt/lastError; receipt của E vẫn SYNCED. GET progress và sync tiếp tục trả dữ liệu PostgreSQL đúng.
3. Atlas phục hồi: ghi A theo activityId, cập nhật read model revision 12 rồi đánh dấu J DONE. Nếu worker crash sau ghi A, retry không thêm A lần hai.
4. Nếu revision 13 đã vào read model trước J, không ghi đè về 12; activity A vẫn phải được upsert. Chỉ bỏ phần snapshot cũ, không bỏ lịch sử còn thiếu.

Retry worker đề xuất 1s/5s/30s, tối đa ba lần retry sau lần thử đầu. Hết retry chuyển job FAILED, giữ payload và phát cảnh báo; operator sửa nguyên nhân rồi replay cùng jobId/activityIds/sourceRevision. Hàng đợi failed của projection độc lập RabbitMQ DLQ và ProgressSyncStatus. Một worker sweep tìm lease hết hạn để không bỏ job mắc kẹt. Không xóa job pending/failed theo retention của processed_events.

### Rebuild MongoDB từ nguồn đáng tin cậy

Rebuild current read model từ PostgreSQL progress/checkpoint/mastery/certificate/enrollment references và requirements snapshots; rebuild activity từ journal PostgreSQL hoặc archive đã kiểm chứng. Outbox đã purge, MongoDB hiện tại hoặc processed_events chỉ giữ ID không đủ để phục hồi timeline. Rebuild không chấm lại quiz, không phát lại business completion/certificate và không thay receipt.

Quy trình baseline cho nhóm nhỏ dùng **maintenance window có chủ đích**, chưa hứa rebuild không gián đoạn:

1. Chọn projectionSchemaVersion mới và tạo cặp collections generation mới với đầy đủ validators/indexes; ghi runId, trạng thái và active generation trong bảng điều khiển PostgreSQL.
2. Tạm dừng mutation Learning và inbound consumers trong thời gian chốt dữ liệu; RabbitMQ giữ event bền vững. Dừng claim jobs mới và đợi worker đang chạy hoàn tất/lease được thu hồi an toàn. API đọc PostgreSQL vẫn phục vụ; mutation trong maintenance trả 503 có hướng dẫn retry.
3. Sau khi hết writer, đọc PostgreSQL bằng snapshot nhất quán để dựng toàn bộ read models và journal cho generation mới. Dùng IDs/revisions gốc. Không dùng createdAt/jobId làm watermark commit vì transaction có thể commit khác thứ tự cấp ID.
4. So sánh số enrollment/documents, revision, counters và activityId; kiểm tra index unique, lấy mẫu course completed/canceled và không có evidence bị nhân đôi. Không cutover nếu còn lỗi hoặc journal thiếu trong khoảng retention đã cam kết.
5. Đánh dấu generation mới active bằng một cập nhật control record; repository đọc theo active generation, giữ generation cũ để rollback. Với writer vẫn đang dừng, xử lý delivery jobs cũ còn chờ vào generation mới bằng quy tắc idempotent; không đánh dấu DONE chỉ vì đổi generation.
6. Khởi động lại worker/consumers và mở mutation; xác minh job mới đến đúng generation, theo dõi lag/error. Xóa generation cũ chỉ sau thời gian rollback được nhóm chốt. Nếu rebuild lỗi, giữ generation cũ và tiếp tục phục vụ PostgreSQL; không sửa/xóa dữ liệu nguồn.

Mục tiêu sau này nếu cần rebuild không gián đoạn phải bổ sung snapshot + catch-up protocol hoặc CDC với commit ordering rõ ràng; không giả định chỉ scan DB trong lúc writer chạy là đã đồng bộ nhất quán.

### Checklist kiểm thử hai cơ sở dữ liệu

- PostgreSQL rollback: không có activity/job/receipt thành công bị sót; PostgreSQL commit + Atlas down: progress đúng, job còn retry.
- Worker crash ở các điểm trước/sau từng Mongo write và trước DONE: replay không trùng activity hoặc counters.
- Jobs cùng enrollment đến đảo thứ tự hoặc hai worker cạnh tranh: revision không lùi; snapshot cũ không làm mất activity.
- Retry hết lượt/lease hết hạn: trạng thái projection có thể khôi phục, không sửa receipt Quiz → Learning.
- Unique indexes thật sự được tạo, queries timeline/dashboard dùng index dự kiến qua explain trên dữ liệu test; không chỉ test với mock driver.
- Rebuild trên database test riêng: so sánh current state/history, kiểm tra cutover/rollback và xử lý job pending; không xóa collections/database production trong test.
- Atlas unavailable: fallback/status đúng DTO, không bịa dữ liệu rỗng, không trì hoãn ACK của business event đã commit PostgreSQL.

## Quy tắc nghiệp vụ

Enrollment pin contentVersion; required items/assessments đọc từ Course snapshot cùng version. Course hoàn thành khi enrollment hợp lệ, mọi required item completed và mọi required graded assessment có passed attempt hợp lệ cùng assessmentVersion. Optional items không chặn; practice không thay graded requirement. Không tự migrate enrollment khi Course đổi cấu trúc.

Hoàn thành VIDEO/READING thủ công theo baseline; QUIZ completion phải dựa kết quả Quiz. CompleteLesson không tự hoàn thành mọi item. Lặp PUT/event không cộng progress lần nữa. Checkpoint video không phải bằng chứng hoàn thành; position/revision phải đúng item, duration và course access. Chưa có checkpoint trả data:null.

SYNCED chỉ sau transaction ghi processed_events + progress/mastery + receipt. Event đến trễ không downgrade completed hoặc ghi đè version khác. FAILED chỉ khi có failure receipt bền vững; broker DLQ tự nó không chứng minh DB đã ghi FAILED. Replay giữ cùng eventId và cho FAILED → PENDING → SYNCED. Không ACK trước commit.

Sync endpoint phải xác minh attempt existence/ownership qua Quiz; không tìm thấy là 404, dependency lỗi 503/504. Chưa có receipt thì pending, không dựng FAILED. Mastery mapping/algorithm và certificate eligibility cần owner review theo baseline; không tự tạo skill evidence khi payload không có.

## Tích hợp và dữ liệu

Consume course.enrollment.created.v2 và quiz.attempt.graded.v2 qua queue riêng; tránh áp dụng cả v1/v2. Cancellation chặn mutation mới nhưng giữ lịch sử. Internal Course structure phải cùng course/contentVersion với policy. Không suy luận published content từ dữ liệu Atlas.

Provide Course/Gateway: learner progress summaries, official course progress, dashboard và sync receipt. Completion/certificate events chỉ phát qua outbox khi có consumer thực tế. Mỗi học viên có một chứng chỉ cho mỗi khóa và phiên bản, kể cả khi ID ghi danh thay đổi. Xác minh công khai ẩn email, `userId` và `enrollmentId`.

Atlas unavailable cần retry/rebuild projection riêng; không đảo rollback progress chính thức đã commit hoặc tự báo progress chưa SYNCED chỉ vì Atlas lỗi. Không import Mongoose: workspace dùng MongoDB native driver theo thiết kế hiện tại.

## Chạy local và cấu hình

Từ root sau `npm.cmd ci`:

```powershell
npm.cmd run build -w @lms/contracts
$env:NODE_ENV='development'
$env:PORT='3004'
npm.cmd run start:dev -w @lms/learning-service
```

Terminal khác: `Invoke-RestMethod http://127.0.0.1:3004/` chỉ smoke check scaffold.

### Chạy Learning bằng Docker

Build từ thư mục gốc monorepo để Docker có cả `@lms/contracts` và `@lms/auth`.

```powershell
docker build -f services/learning-service/Dockerfile -t lms-learning:local .
```

Dockerfile dùng Node.js 24, build ba workspace cần thiết rồi tạo image chạy với dependency production và user `node`. File `Dockerfile.dockerignore` giới hạn build context cho Learning và hai package dùng chung. Cấu hình `.env` được gắn vào container ở thời điểm chạy để NestJS đọc đúng khóa PEM có nhiều dòng.

Với Identity/Course/Quiz chạy trên Windows, dùng `host.docker.internal` để gọi dịch vụ trên máy. Giải phóng cổng `3004` trước khi chạy lệnh sau. Image mặc định `NODE_ENV=production`; ví dụ local dùng `development` để khớp cách Course local nhận credential nội bộ. Các API Learning cần đăng nhập sử dụng access token Identity.

```powershell
$learningEnvFile = (Resolve-Path services/learning-service/.env).Path
docker run --rm --init --name lms-learning -p 127.0.0.1:3004:3004 `
  --mount "type=bind,source=$learningEnvFile,target=/app/services/learning-service/.env,readonly" `
  --env NODE_ENV=development `
  --env IDENTITY_URL=http://host.docker.internal:3001 `
  --env COURSE_URL=http://host.docker.internal:3002 `
  --env QUIZ_URL=http://host.docker.internal:3003 `
  --env LEARNING_PUBLIC_URL=http://localhost:3004 `
  lms-learning:local
```

Trong môi trường production, cấu hình `COURSE_INTERNAL_JWT_PRIVATE_KEY` và giữ `NODE_ENV=production`. Nếu các service chạy cùng Docker network, dùng tên service trong các URL. `LEARNING_PUBLIC_URL` là địa chỉ người dùng mở để xác minh QR. Healthcheck của image kiểm tra HTTP `GET /` của NestJS.

Migration dùng cùng image và database trong cấu hình được gắn vào.

```powershell
$learningEnvFile = (Resolve-Path services/learning-service/.env).Path
docker run --rm `
  --mount "type=bind,source=$learningEnvFile,target=/app/services/learning-service/.env,readonly" `
  lms-learning:local npm run migration:run --workspace @lms/learning-service
```

Kiểm tra trạng thái bằng `docker inspect --format '{{.State.Health.Status}}' lms-learning`. Dừng bằng `docker stop lms-learning`.

### Kết nối Supabase cho Learning

Trong Dashboard của project Supabase, mở **Connect**, chọn kiểu **URI** và lấy chuỗi PostgreSQL. Dùng **Session pooler** (cổng `5432`) nếu mạng chỉ có IPv4. Dùng **Direct connection** nếu máy kết nối được endpoint direct. Giữ nguyên host, user và tên database trong URI. Thay `[YOUR-PASSWORD]` bằng mật khẩu database của project và mã hóa ký tự đặc biệt trong mật khẩu theo URL. Bật TLS với `sslmode=require` nếu URI chưa có tham số `sslmode`. [Hướng dẫn kết nối Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres)

Tạo `.env` từ mẫu trong Learning rồi thay giá trị `DATABASE_URL` bằng URI đã điền. NestJS đọc file này qua `ConfigModule` trong `src/app.module.ts`. Lệnh migration đọc cùng file. Các biến đã đặt trong terminal được ưu tiên.

```powershell
if (-not (Test-Path services/learning-service/.env)) {
  Copy-Item services/learning-service/.env.example services/learning-service/.env
}
notepad services/learning-service/.env
```

Sau khi lưu, chạy từ thư mục gốc của repo.

```powershell
npm.cmd run build -w @lms/contracts -w @lms/auth -w @lms/learning-service
npm.cmd run migration:run -w @lms/learning-service
npm.cmd run start:dev -w @lms/learning-service
```

Kiểm tra các bảng như `learning_item_completions` và `learning_certificates` trong **Table Editor** của Supabase. Gọi API xác minh với một mã chứng chỉ hợp lệ về định dạng nhưng chưa được cấp để kiểm tra NestJS truy vấn được database. API trả HTTP `200` với `data.valid: false`.

```powershell
Invoke-RestMethod http://127.0.0.1:3004/api/v1/certificates/verify/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

`test:mock` dùng dữ liệu giả trên máy và chạy riêng với cấu hình Supabase.

### Chạy API tiến độ

Dùng PostgreSQL của Learning, Identity và Course có API ghi danh cùng API internal trả cấu trúc theo phiên bản. Learning lấy snapshot bằng credential service và `contentVersion` thuộc enrollment của học viên.

```powershell
npm.cmd run build -w @lms/contracts -w @lms/auth -w @lms/learning-service
$env:NODE_ENV='development'
$env:DATABASE_URL='postgresql://USER:PASSWORD@HOST:5432/learning'
$env:COURSE_URL='http://127.0.0.1:3002'
$env:COURSE_SERVICE_TOKEN='TOKEN_NOI_BO_DO_COURSE_CAP'
npm.cmd run migration:run -w @lms/learning-service
npm.cmd run start:dev -w @lms/learning-service
```

Thay `DATABASE_URL` bằng kết nối PostgreSQL của Learning trước khi chạy migration. Mỗi yêu cầu đăng nhập gửi `Authorization: Bearer <accessToken>` lấy từ Identity.

### Xác thực và kết nối Identity

Điền `IDENTITY_URL`, `JWT_ISSUER`, `JWT_PUBLIC_KEY` và `IDENTITY_INTERNAL_JWT_PRIVATE_KEY` trong `.env` của Learning. `JWT_PUBLIC_KEY` là khóa công khai xác minh access token người dùng do Identity ký. Khóa riêng service dùng để ký JWT có `sub=learning-service`, `aud=identity-service`, thời hạn 240 giây và scope tương ứng với `getUserAccess` hoặc `getUserSummary`. Identity phải tin khóa công khai tương ứng qua `INTERNAL_JWT_PUBLIC_KEY`.

Learning kiểm tra chữ ký RS256, issuer, thời điểm phát hành và hạn token, sau đó gọi `GET /api/v1/internal/users/{id}/access` để lấy vai trò và trạng thái hiện tại. Token hết hạn hoặc sai chữ ký trả `401`. Tài khoản bị khóa hoặc đổi vai trò kể từ lúc cấp token trả `403`. Identity lỗi hoặc cấu hình xác thực thiếu trả `503`. API lấy tên người nhận PDF gọi `GET /api/v1/internal/users/{id}` với scope `getUserSummary`.

Các API Course theo người dùng nhận cùng Bearer token đã xác thực. API snapshot nội bộ dùng `COURSE_SERVICE_TOKEN` khi Course chạy development/test; staging/production dùng JWT ký từ `COURSE_INTERNAL_JWT_PRIVATE_KEY`, được Course tin qua `INTERNAL_JWT_PUBLIC_KEY`.

Ví dụ đăng nhập và gọi Learning từ PowerShell.

```powershell
$login = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3001/api/v1/auth/login' -ContentType 'application/json' -Body (@{ email = 'EMAIL_DA_DANG_KY'; password = 'MAT_KHAU' } | ConvertTo-Json)
$headers = @{ Authorization = "Bearer $($login.data.accessToken)" }
Invoke-RestMethod 'http://127.0.0.1:3004/api/v1/learning/me/certificates' -Headers $headers
```

Ví dụ học viên đăng nhập, sau đó Admin khóa tài khoản trên Identity. Dù token vẫn còn hạn, lần gọi Learning tiếp theo trả `403`. Khi Admin đổi vai trò, người dùng đăng nhập lại để nhận token khớp vai trò mới. Trang xác minh QR tiếp tục là API công khai.

Môi trường local đã cấu hình Identity ở cổng `3001` với PostgreSQL riêng trong container `lms-identity-local-pg`, volume `lms-identity-local-data`. Thông tin tài khoản Admin có trong `ADMIN_EMAIL` và `ADMIN_PASSWORD` của `services/identity-service/.env`. Khóa riêng và mật khẩu được lưu trong các file `.env` đã được Git bỏ qua. Migration `1795392000000-AlignUserAuthenticationColumns` bổ sung schema User đang được Identity sử dụng.

Khi khởi động lại máy, bật Docker Desktop và chạy `docker start lms-identity-local-pg`. Từ thư mục gốc repo, chạy `npm.cmd run start:dev -w @lms/identity-service` và `npm.cmd run start:dev -w @lms/learning-service` ở hai terminal. Learning kết nối PostgreSQL Supabase theo `.env` của mình.

| Method | Path | Dữ liệu gửi |
| --- | --- | --- |
| PUT | `/api/v1/learning/items/{id}/completion` | `{ "completed": true, "contentVersion": 1 }` với phiên bản đã ghi danh |
| GET | `/api/v1/learning/lessons/{id}/progress` | Trạng thái bài học và các item trong bài |
| PUT | `/api/v1/learning/lessons/{id}/completion` | `{ "completed": true, "contentVersion": 1 }` với phiên bản đã ghi danh |
| GET | `/api/v1/learning/courses/{id}/progress` | |
| GET | `/api/v1/learning/courses/{id}/chapters/access` | |
| GET | `/api/v1/learning/me/dashboard` | Tiến độ theo bài, quiz đã chấm gần đây và bước học tiếp |
| GET | `/api/v1/learning/courses/{id}/resume` | Vị trí đã lưu trong lượt ghi danh hiện tại hoặc `data: null` |
| PUT | `/api/v1/learning/courses/{id}/resume` | Mã bài, mã mục học, phiên bản nội dung, vị trí video và `expectedRevision` |
| GET | `/api/v1/learning/attempts/{id}/sync` | Chỉ chủ lượt làm có quyền xem |

Mỗi item chỉ có một bản ghi hoàn thành theo enrollment và `contentVersion`. `progressPercent` đếm item bắt buộc, còn `lessonProgressPercent` đếm các bài bắt buộc đã xác nhận hoàn thành. API trạng thái chương đọc `chapterPolicies` theo phiên bản ghi danh. Chương đã đủ điều kiện trả `COMPLETED`. Khi chương trước còn thiếu điều kiện, chương sau trả `LOCKED` với lý do `PREVIOUS_CHAPTER_NOT_COMPLETED`.

Mọi lần đọc cấu trúc dùng `GET /api/v1/internal/courses/{id}/structure?contentVersion={enrollment.contentVersion}` với `COURSE_SERVICE_TOKEN`. Learning kiểm tra khóa và phiên bản của cả outline lẫn policy. Nếu Course chưa phục vụ được bản đó, Learning trả `409 CONTENT_VERSION_MISMATCH`. Thiếu credential trả `503`.

Với **PRG-01**, API đọc tiến độ bài trả `IN_PROGRESS` khi đã hoàn thành ít nhất một item. API ghi hoàn thành bài kiểm tra các item bắt buộc theo policy và quyền vào bài. Khi đủ điều kiện, nó lưu một dòng theo enrollment, `contentVersion` và `lessonId`. Gửi lại cùng yêu cầu giữ nguyên `completedAt`.

Với **PRG-03**, `GET /api/v1/learning/courses/{id}/chapters/access` trả `completedLessons`, `totalLessons` và `progressPercent` cho mỗi chương. Tỷ lệ tính theo số bài đã xác nhận hoàn thành qua PRG-01 trên tổng số bài trong phiên bản ghi danh. Chương rỗng trả `0%`. Trường `status` vẫn xét các item và quiz bắt buộc theo policy, vì vậy thanh tiến độ bài học có thể đạt `100%` trong khi chương chờ quiz.

Với **PRG-08**, lần lưu đầu gửi `expectedRevision: 0`. Các lần sau gửi số `revision` trong dữ liệu vừa đọc hoặc lưu thành công. Khi gặp `409 REVISION_CONFLICT`, đọc lại vị trí mới nhất bằng `GET`. [Ví dụ lưu ở giây 60 trên Postman](../../WORK.md#prg-08--lưu-thời-điểm-học-gần-nhất)

### Học lại nội dung sau critical revision

Theo [hướng dẫn migration của nhóm](../../packages/contracts/docs/learning-migration-guide.md), Learning có `POST /api/v1/internal/courses/{id}/migrations`. Endpoint dùng `Authorization: Bearer <LEARNING_SERVICE_TOKEN>` và trả `204`. Policy `REQUIRE_RECOMPLETION` đánh dấu đúng item thành `OUTDATED`, làm giảm tiến độ liên quan và áp dụng lại điều kiện mở chương. `NOTIFY_ONLY` giữ kết quả đã học và ghi lý do thông báo.

Dữ liệu cũ được nâng thành `COMPLETED`. Khi học lại hợp lệ, item chuyển về `COMPLETED` và xóa metadata invalidation. Enrollment giữ phiên bản đã ghi danh, attempt quiz cũ được giữ để audit. Quiz bị thay đổi cần kết quả đạt của assessmentVersion mới.

Learning bổ sung contract `getCourseItemMigrationContext` để lấy revision đã xuất bản và liên hệ item cũ–mới bằng credential `COURSE_SERVICE_TOKEN`. Course cần triển khai endpoint này và phục vụ nội dung đã sửa tương ứng cho người học cũ. Test hiện dùng Course giả lập. [Danh sách file, request mock và ví dụ học lại](../../WORK.md#học-lại-sau-khi-course-sửa-nội-dung)

Đặt `RABBITMQ_URL` trước khi khởi động Learning để bật consumer. Quiz gửi JSON `AttemptGradedV2Event` đến exchange topic `lms.events` với routing key `quiz.attempt.graded.v2`. Learning đăng ký queue bền vững `learning.quiz-results.v2` và ACK sau khi lưu kết quả vào PostgreSQL. Khóa duy nhất theo `eventId` và cặp `attemptId`/`assessmentVersion` chống ghi trùng.

Learning dùng kết quả đúng học viên, khóa học, quiz, phiên bản bài đánh giá và ngưỡng điểm trong policy đã chốt của lượt ghi danh. Một lần đạt đủ điều kiện. Lỗi lưu được thử lại sau 1, 5 và 30 giây trong cùng lượt giao. Event không hợp lệ hoặc hết lượt thử được chuyển sang `learning.quiz-results.v2.dlq` với JSON gốc.

### PRG-06 — Đồng bộ tiến độ qua event

`ProgressSyncModule` chứa consumer nhận điểm, repository lưu kết quả và API đọc trạng thái đồng bộ. `ProgressModule` dùng repository này để đọc điểm khi tính tiến độ.

Đặt `QUIZ_URL` và `QUIZ_SERVICE_TOKEN` để Learning gọi `getAttemptAccess` của Quiz qua HTTP với Bearer token nội bộ. Quiz xác minh credential và trả metadata lượt làm. Learning so sánh chủ lượt làm với học viên đang gọi rồi tra receipt theo event. Sai chủ trả `403 NOT_ATTEMPT_OWNER`, lượt làm không tồn tại trả `404`, lỗi kết nối hoặc timeout Quiz trả `503` hoặc `504`.

- `PENDING` khi chưa có receipt hoặc event đang được xử lý lại. `eventId` là `null` nếu Quiz chưa biết mã event.
- `SYNCED` khi dữ liệu điểm và receipt cùng được commit. Migration bổ sung receipt và phiên bản bài đánh giá cho điểm đã lưu trước đó.
- `FAILED` khi hết retry và Learning đã lưu được failure receipt. Nếu PostgreSQL vẫn chưa ghi được receipt, trạng thái chờ được giữ.

Khi xử lý lại một event hợp lệ từ DLQ, publish JSON gốc đến `lms.events` với routing key `quiz.attempt.graded.v2`, giữ nguyên `eventId`. Learning chuyển receipt `FAILED` sang `PENDING` khi nhận lại và sang `SYNCED` khi commit.

**PRG-07 — Chống tính trùng event.** Event giao lại giữ nguyên thời điểm đồng bộ của receipt hiện có. Nếu Quiz gửi một event ID mới với cùng lượt làm, phiên bản và dữ liệu điểm, Learning ghi receipt cho mã mới và giữ một bản ghi điểm. Event tái sử dụng mã cho một kết quả khác, hoặc đổi kết quả của lượt làm đã lưu, được đưa vào DLQ với lý do `EVENT_CONFLICT`.

Bộ test `progress.e2e-spec.ts` chạy consumer và API NestJS với Quiz, RabbitMQ, Course và repository giả lập.

### Mock API cho Postman

Sau `npm.cmd ci`, chạy lệnh sau từ thư mục gốc.

```powershell
npm.cmd run start:mock -w @lms/learning-service
```

Mock chạy riêng trên `http://127.0.0.1:3104`. Có thể đặt `$env:MOCK_PORT='3105'` trước khi chạy. Server dùng dữ liệu trong [test/fixtures](test/fixtures) và giữ tiến độ trong bộ nhớ. Khởi động lại để đưa dữ liệu về trạng thái ban đầu.

Gửi header `X-Mock-User: studentB` trong Postman. Với `PUT` hoặc `POST`, chọn body JSON. Các route dưới đây giữ nguyên đường dẫn trong [OpenAPI Learning](../../packages/contracts/openapi/learning.json), ngoại trừ route mô phỏng sự kiện `POST /__mock/events`.

| Method | Path | Dữ liệu gửi |
| --- | --- | --- |
| GET | `/api/v1/learning/courses/{courseId}/progress` | |
| GET | `/api/v1/learning/me/dashboard` | `studentB` có khóa mẫu. `studentA` có danh sách rỗng. |
| GET | `/api/v1/learning/courses/{courseId}/chapters/access` | |
| PUT | `/api/v1/learning/items/{itemId}/completion` | `{ "completed": true, "contentVersion": 1 }` |
| GET | `/api/v1/learning/lessons/{lessonId}/progress` | |
| PUT | `/api/v1/learning/lessons/{lessonId}/completion` | `{ "completed": true, "contentVersion": 1 }` |
| GET | `/api/v1/learning/courses/{courseId}/me/quiz-scores` | `X-Mock-User: studentB`. Tùy chọn `?page=1&limit=20`. |
| GET | `/api/v1/learning/courses/{courseId}/quiz-scores` | `X-Mock-User: instructorA` hoặc `adminA`. Có cùng tùy chọn phân trang. |
| GET | `/api/v1/learning/courses/{courseId}/resume` | |
| PUT | `/api/v1/learning/courses/{courseId}/resume` | `requests.saveResume` trong [fixture kịch bản](test/fixtures/learning-scenarios.mock.json) |
| GET | `/api/v1/learning/attempts/{attemptId}/sync` | |
| POST | `/__mock/events` | `{ "event": "chapterAttempt79" }`, `{ "event": "chapterAttempt80" }` hoặc `{ "event": "attemptGraded" }` |

Để thử mở khóa chương, dùng `courseId=33333333-3333-4333-8333-333333333333` và hoàn thành video có `itemId=00000000-0000-4000-8000-000000000221`. Gửi event `chapterAttempt79` rồi đọc lại `chapters/access` để thấy chương 2 vẫn khóa. Gửi `chapterAttempt80` và đọc lại để thấy chương 1 `COMPLETED`, chương 2 `UNLOCKED`. Ngưỡng 80 lấy từ policy của bộ dữ liệu mẫu.

Để thử **PRG-04 – Tổng hợp điểm quiz**, dùng cùng `courseId` và gọi `me/quiz-scores` hoặc `quiz-scores`. Trước khi mock nhận event, danh sách rỗng. Sau `chapterAttempt79` rồi `chapterAttempt80`, API trả một nhóm gồm hai lượt đã chấm, điểm cao nhất 80% và `passed: true`. [Các bước và kết quả mong đợi](../../WORK.md#prg-04--tổng-hợp-điểm-quiz)

```powershell
npm.cmd run test:mock -w @lms/learning-service
```

## Kiểm tra và bàn giao

```powershell
npm.cmd run build -w @lms/learning-service
npm.cmd run lint -w @lms/learning-service
npm.cmd run test -w @lms/learning-service -- --runInBand
npm.cmd run test:e2e -w @lms/learning-service -- --runInBand
```

Acceptance tests cần có: duplicate event; rollback trước ACK; event out-of-order/version mismatch; enrollment canceled; required/optional/practice/graded completion; progress 100% nhưng assessment chưa đạt; stale checkpoint; sai course/owner; pending/synced/failed và replay; provider timeout; certificate retry; Atlas outage không làm sai PostgreSQL receipt.

PR cần migration/queue topology, retry và replay procedure, sample event/receipt đã validate và phần chưa kiểm chứng. Mock/seed chỉ sau review contracts, dùng [IDs chung](../../packages/contracts/fixtures/ids.json), không tạo quan hệ giả giữa lesson/quiz/enrollment. Tests hello hiện tại chưa bao phủ nghiệp vụ trên.


### Transactional learning notifications

Apply migration **LearningNotifications1796002000000** before deploying these producers.
It creates the durable notification outbox, pinned enrollment contexts, completion claims,
and pending completion checks. Schema synchronization stays disabled. No migration runs
at application startup.

Item/lesson completion, quiz-result projection, first certificate issuance, and first
revocation enqueue USER notifications in the same PostgreSQL transaction as their write.
Course completion compares evidence before and after the mutation under the course lock;
a persistent enrollment/start/version/migration-generation claim prevents duplicate events.
Certificate receipts, existing-version requests, repeated revocations, and GET APIs do not
create notifications. Titles and messages use bounded static text validated by the contract.

With RABBITMQ_URL configured, the publisher polls committed rows in batches of 25 with
SKIP LOCKED, uses persistent messages and publisher confirms, and reconnects on subsequent
polls after failures. Broker downtime does not affect mutation success. Delivery is at least
once with stable event IDs for Notification's deduplication.

The learning.enrollment-context.v2 durable queue consumes course.enrollment.created.v2,
fetches the pinned Course structure before opening the transaction, and initializes context
without requiring a prior Learning GET or reading completion. Quiz results arriving first
still project successfully and persist a pending completion check. When context arrives,
that check and its completion claim/outbox event are resolved atomically. Enrollment replay
without pending checks emits nothing. Invalid enrollment messages go to
learning.enrollment-context.v2.dead; transient Course/database failures retry every five seconds.

For pre-deployment enrollments, replay their original enrollment-v2 events (including the
original enrolledAt and contentVersion) into the new queue to backfill context. Until then,
quiz projection remains successful and pending checks retain the missing completion
notification work. Historical completions with no pending check are not retroactively
notified. No migrations or replay are run automatically by this implementation.
