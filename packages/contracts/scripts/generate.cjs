// Derive runtime schemas and OpenAPI from TypeScript, without maintaining DTO copies.
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const config = ts.readConfigFile(
  path.join(root, 'tsconfig.json'),
  ts.sys.readFile,
);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const program = ts.createProgram(
  parsed.fileNames.filter(
    (p) => !p.endsWith('validation.ts') && !p.endsWith('schema-types.ts'),
  ),
  parsed.options,
);
const checker = program.getTypeChecker();
const index = program.getSourceFile(path.join(root, 'src/index.ts'));
const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(index));
const types = new Map();
for (const item of exported) {
  const symbol =
    item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
  const declaration = symbol.declarations?.find(
    (d) => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d),
  );
  if (
    !declaration ||
    declaration.typeParameters?.length ||
    ['SchemaTypes'].includes(item.name)
  )
    continue;
  types.set(item.name, checker.getDeclaredTypeOfSymbol(symbol));
}
const namedObjects = new Map(
  [...types]
    .filter(([, t]) => t.flags & ts.TypeFlags.Object)
    .map(([name, type]) => [type.id, name]),
);
function propertyRules(name, schema, parentName) {
  if (schema.type === 'string') {
    if (
      (name === 'id' || /Id$/.test(name)) &&
      !['requestId', 'correlationId'].includes(name)
    )
      schema.format = 'uuid';
    if (/At$/.test(name) || ['timestamp', 'serverTime'].includes(name))
      schema.format = 'date-time';
    if (name === 'email') {
      schema.format = 'email';
      schema.maxLength = 254;
    }
    if (
      [
        'title',
        'displayName',
        'prompt',
        'text',
        'reason',
        'body',
        'password',
        'refreshToken',
      ].includes(name)
    )
      schema.minLength = 1;
    if (['title', 'displayName'].includes(name)) schema.maxLength = 200;
    if (name === 'password') {
      schema.minLength = 12;
      schema.maxLength = 128;
    }
    if (/Url$/.test(name)) schema.format = 'uri';
  }
  if (schema.type === 'number') {
    schema.minimum = 0;
    if (parentName === 'LearningContentQuery' && name === 'contentVersion')
      schema.minimum = 1;
    if (/Percent$/.test(name)) schema.maximum = 100;
    if (
      [
        'page',
        'limit',
        'maxAttempts',
        'durationSeconds',
        'version',
        'contentVersion',
        'baseContentVersion',
        'assessmentVersion',
        'expectedVersion',
        'revision',
        'expectedRevision',
        'order',
        'total',
        'responses',
        'correctResponses',
        'gradedAttempts',
        'attemptsRemaining',
        'evidenceCount',
        'questionCount',
        'enrolledCount',
        'assessedLearnerCount',
        'weakLearnerCount',
        'count',
        'completedCount',
        'completedLessons',
        'totalLessons',
        'completedRequiredLessons',
        'totalRequiredLessons',
      ].includes(name)
    )
      schema.type = 'integer';
    if (
      [
        'page',
        'limit',
        'maxAttempts',
        'durationSeconds',
        'version',
        'contentVersion',
        'baseContentVersion',
        'assessmentVersion',
        'expectedVersion',
      ].includes(name)
    )
      schema.minimum = 1;
    if (name === 'questionCount' && parentName !== 'InstructorQuizListItemData')
      schema.minimum = 1;
    if (name === 'limit') schema.maximum = 100;
    if (['maxScore', 'points', 'maxPoints'].includes(name))
      schema.exclusiveMinimum = 0;
  }
  if (schema.type === 'array' && /Ids$/.test(name)) {
    schema.uniqueItems = true;
    schema.items = { type: 'string', format: 'uuid' };
  }
  if (schema.anyOf)
    schema.anyOf.forEach((s) => propertyRules(name, s, parentName));
  return schema;
}
function schemaFor(type, expand = false) {
  if (!expand && namedObjects.has(type.id))
    return { $ref: `#/definitions/${namedObjects.get(type.id)}` };
  if (type.flags & ts.TypeFlags.Never) return false;
  if (type.flags & ts.TypeFlags.Undefined) return false;
  if (type.flags & ts.TypeFlags.Null) return { type: 'null' };
  if (type.flags & ts.TypeFlags.StringLiteral)
    return { type: 'string', const: type.value };
  if (type.flags & ts.TypeFlags.NumberLiteral)
    return { type: 'number', const: type.value };
  if (type.flags & ts.TypeFlags.BooleanLiteral)
    return { type: 'boolean', const: type.intrinsicName === 'true' };
  if (type.flags & ts.TypeFlags.String) return { type: 'string' };
  if (type.flags & ts.TypeFlags.Number) return { type: 'number' };
  if (type.flags & ts.TypeFlags.Boolean) return { type: 'boolean' };
  if (type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) return {};
  if (type.isUnion()) {
    const parts = type.types
      .filter((t) => !(t.flags & ts.TypeFlags.Undefined))
      .map((t) => schemaFor(t));
    return parts.length === 1 ? parts[0] : { anyOf: parts };
  }
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return {
      type: 'array',
      items: schemaFor(checker.getTypeArguments(type)[0]),
    };
  if (type.flags & ts.TypeFlags.Object || type.isIntersection()) {
    const properties = {};
    const required = [];
    for (const p of checker.getPropertiesOfType(type)) {
      properties[p.name] = propertyRules(
        p.name,
        schemaFor(
          checker.getTypeOfSymbolAtLocation(
            p,
            p.valueDeclaration || p.declarations[0],
          ),
        ),
        namedObjects.get(type.id),
      );
      if (!(p.flags & ts.SymbolFlags.Optional)) required.push(p.name);
    }
    const indexType = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    return {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: indexType ? schemaFor(indexType) : false,
    };
  }
  throw new Error(`Unsupported contract type: ${checker.typeToString(type)}`);
}
const definitions = Object.fromEntries(
  [...types]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, type]) => [name, schemaFor(type, true)]),
);
definitions.Uuid.format = 'uuid';
Object.assign(definitions.CreateCourseReportRequest.properties.reason, {
  minLength: 1,
  maxLength: 200,
  pattern: '\\S',
});
definitions.CreateCourseReportRequest.properties.description.maxLength = 5000;
for (const branch of definitions.CourseReportData.properties.reviewedBy.anyOf) {
  if (branch.type === 'string') branch.format = 'uuid';
}
for (const branch of definitions.UpdateCourseReportRequest.anyOf) {
  branch.properties.expectedVersion.maximum = Number.MAX_SAFE_INTEGER;
  Object.assign(branch.properties.resolution, { maxLength: 2000 });
  if (branch.required.includes('resolution')) {
    Object.assign(branch.properties.resolution, {
      minLength: 1,
      pattern: '\\S',
    });
  }
}
Object.assign(definitions.ModerateCourseRequest.properties.reason, {
  minLength: 1,
  maxLength: 2000,
  pattern: '\\S',
});
definitions.ModerateCourseRequest.properties.expectedVersion.maximum =
  Number.MAX_SAFE_INTEGER;
for (const name of [
  'WriteCourseRatingReviewRequest',
  'CourseRatingReviewData',
]) {
  Object.assign(definitions[name].properties.rating, {
    type: 'integer',
    minimum: 1,
    maximum: 5,
  });
  definitions[name].properties.comment.maxLength = 5000;
}
Object.assign(definitions.CourseRatingSummaryData.properties.reviewCount, {
  type: 'integer',
  minimum: 0,
});
for (const schema of definitions.CourseRatingSummaryData.properties
  .averageRating.anyOf) {
  if (schema.type === 'number')
    Object.assign(schema, { minimum: 1, maximum: 5 });
}
definitions.IsoDateTime.format = 'date-time';
definitions.CourseReviewNotificationEvent.properties.correlationId.format =
  'uuid';
Object.assign(definitions.ChangePasswordRequest.properties.currentPassword, {
  minLength: 8,
  maxLength: 128,
});
Object.assign(definitions.ChangePasswordRequest.properties.newPassword, {
  minLength: 12,
  maxLength: 128,
});
Object.assign(definitions.ProfileSecurity.properties.activeSessionsCount, {
  type: 'integer',
  minimum: 0,
});
for (const field of ['firstName', 'lastName']) {
  Object.assign(definitions.UpdateProfileRequest.properties[field], {
    minLength: 1,
    maxLength: 100,
    pattern: '\\S',
  });
}
for (const name of [
  'CourseMetadata',
  'CourseData',
  'CreateCourseRequest',
  'UpdateCourseRequest',
]) {
  const properties = definitions[name].properties;
  for (const field of ['subtitle', 'language']) {
    Object.assign(properties[field], {
      minLength: 1,
      maxLength: field === 'subtitle' ? 300 : 100,
      pattern: '\\S',
    });
  }
  for (const category of properties.category.anyOf ?? [properties.category]) {
    const textRules = { minLength: 1, maxLength: 100, pattern: '\\S' };
    if (category.type === 'array') {
      Object.assign(category, { maxItems: 50, uniqueItems: true });
      Object.assign(category.items, textRules);
    } else if (category.type === 'string') {
      Object.assign(category, textRules);
    }
  }
  for (const field of [
    'tags',
    'prerequisites',
    'targetAudience',
    'learningOutcomes',
  ]) {
    Object.assign(properties[field], { maxItems: 50, uniqueItems: true });
    Object.assign(properties[field].items, {
      minLength: 1,
      maxLength: 500,
      pattern: '\\S',
    });
  }
}
Object.assign(definitions.LearningItemAttachment.properties.sizeBytes, {
  type: 'integer',
  minimum: 1,
});
for (const field of ['fileName', 'mimeType']) {
  Object.assign(definitions.LearningItemAttachment.properties[field], {
    minLength: 1,
    maxLength: 255,
    pattern: '\\S',
  });
}
for (const name of [
  'CreateCourseSkillRequest',
  'UpdateCourseSkillRequest',
  'CourseSkillData',
]) {
  Object.assign(definitions[name].properties.name, {
    minLength: 1,
    maxLength: 200,
    pattern: '^(?=[^\\u0000]*\\S)[^\\u0000]+$',
  });
  Object.assign(definitions[name].properties.description, {
    maxLength: 2000,
    pattern: '^[^\\u0000]*$',
  });
}
Object.assign(definitions.CourseStructuresRequest.properties.snapshots, {
  minItems: 1,
  maxItems: 20,
  uniqueItems: true,
});
definitions.UpdateCourseSkillRequest.minProperties = 2;
definitions.UpdateCourseSkillRequest.properties.expectedVersion.maximum = 2147483647;
Object.assign(definitions.ValidateCourseSkillsRequest.properties.skillIds, {
  minItems: 1,
  maxItems: 100,
});
definitions.CourseSkillPrerequisites.properties.version.minimum = 0;
Object.assign(
  definitions.SaveSkillPrerequisitesRequest.properties.expectedVersion,
  {
    minimum: 0,
    maximum: 2147483646,
  },
);
definitions.SaveSkillPrerequisitesRequest.properties.edges.maxItems = 500;
Object.assign(definitions.RevokeCertificateRequest.properties.reason, {
  maxLength: 500,
  pattern: '^(?=[^\\u0000\\uD800-\\uDFFF]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
});
definitions.CertificateRevocationData.properties.revokedBy.format = 'uuid';
// Contract-specific shape constraints. Cross-record/domain rules live in validation.ts and README.
for (const name of [
  'CreateQuestionRequest',
  'UpdateQuestionRequest',
  'QuestionAuthoringDTO',
  'QuestionDeliveryDTO',
]) {
  definitions[name].properties.choices.minItems = 2;
  if (definitions[name].properties.correctChoiceIds)
    definitions[name].properties.correctChoiceIds.minItems = 1;
}
// Legacy v1 event envelopes accept additive fields during rolling upgrades.
for (const name of ['EnrollmentCreatedEvent', 'AttemptGradedEvent'])
  definitions[name].additionalProperties = true;
const endpointsPath = path.join(root, 'src/endpoints.ts');
const compiled = ts.transpileModule(fs.readFileSync(endpointsPath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
const endpointModule = new Module(endpointsPath, module);
endpointModule._compile(compiled, endpointsPath);
const { ENDPOINTS } = endpointModule.exports;
const ref = (name) => {
  if (!definitions[name]) throw new Error(`Unknown schema ${name}`);
  return { $ref: `#/components/schemas/${name}` };
};
const paths = {};
const errorDescriptions = {
  400: 'Dữ liệu không hợp lệ.',
  401: 'Chưa đăng nhập hoặc token hết hạn.',
  403: 'Không có quyền thực hiện.',
  404: 'Không tìm thấy dữ liệu.',
  409: 'Xung đột phiên bản hoặc trạng thái.',
  422: 'Không đáp ứng điều kiện nghiệp vụ.',
  503: 'Dịch vụ tạm thời không khả dụng.',
  504: 'Quá thời gian chờ dịch vụ.',
};
const operationIds = new Set();
for (const e of ENDPOINTS) {
  if (operationIds.has(e.operationId))
    throw new Error(`Duplicate operation ${e.operationId}`);
  operationIds.add(e.operationId);
  let data = e.response ? ref(e.response) : null;
  if (e.array) data = { type: 'array', items: data };
  if (e.list)
    data = {
      type: 'object',
      required: ['items', 'page', 'limit', 'total'],
      additionalProperties: false,
      properties: {
        items: { type: 'array', items: data },
        page: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        total: { type: 'integer', minimum: 0 },
      },
    };
  if (e.nullable) data = { anyOf: [data, { type: 'null' }] };
  const parameters = [...e.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema:
      name === 'code'
        ? { type: 'string', minLength: 1 }
        : { type: 'string', format: 'uuid' },
  }));
  if (e.query) {
    ref(e.query);
    for (const [name, schema] of Object.entries(
      definitions[e.query].properties,
    ))
      parameters.push({
        name,
        in: 'query',
        required: definitions[e.query].required?.includes(name) || false,
        schema,
      });
  }
  if (e.idempotent)
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', minLength: 1, maxLength: 128 },
    });
  parameters.push({
    name: 'X-Request-Id',
    in: 'header',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  });
  const responses = {
    [e.success]: {
      description: 'Thành công',
      ...(data
        ? {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['data', 'meta'],
                  additionalProperties: false,
                  properties: { data, meta: ref('ApiMeta') },
                },
              },
            },
          }
        : {}),
    },
  };
  for (const [status, description] of Object.entries(errorDescriptions))
    responses[status] = {
      description,
    };
  if (e.binaryResponse) {
    responses[e.success].content = {
      [e.binaryResponse]: { schema: { type: 'string', format: 'binary' } },
    };
    responses[e.success].headers = {
      'Content-Disposition': { schema: { type: 'string' } },
    };
  }
  paths[e.path] ??= {};
  if (paths[e.path][e.method]) throw new Error(`Duplicate route ${e.path}`);
  paths[e.path][e.method] = {
    operationId: e.operationId,
    tags: [e.service],
    description: `Role sử dụng: ${e.access}. ${
      e.description ??
      'Xem packages/contracts/README.md để biết quyền sở hữu, chuyển trạng thái và các tác động phụ.'
    }`,
    'x-access-policy': e.access,
    security:
      e.access === 'PUBLIC'
        ? []
        : e.access === 'INTERNAL'
          ? [{ serviceAuth: [] }]
          : [{ bearerAuth: [] }],
    parameters,
    responses,
    ...(e.request
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref(e.request) } },
          },
        }
      : {}),
  };
}
function openapiRefs(value) {
  return JSON.parse(
    JSON.stringify(value).replaceAll('#/definitions/', '#/components/schemas/'),
  );
}
const api = openapiRefs({
  openapi: '3.1.0',
  info: {
    title: 'LMS contract baseline',
    version: '0.2.0',
    description:
      'Đặc tả theo hướng contract-first. Các endpoint nghiệp vụ không được triển khai trong package này. Chủ sở hữu cần xem xét các quyết định về chính sách.',
  },
  paths,
  components: {
    schemas: definitions,
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      serviceAuth: {
        type: 'http',
        scheme: 'bearer',
        description:
          'JWT riêng cho service: bao gồm issuer/audience/scope của service; không bao giờ chấp nhận token người dùng công khai làm thông tin xác thực của service.',
      },
    },
  },
});
api.info.description += [
  '',
  '### Quy ước lỗi dùng chung',
  'Response lỗi chỉ hiển thị mô tả ngắn tại từng endpoint để tránh lặp ví dụ JSON.',
  'Cấu trúc lỗi được định nghĩa một lần trong schema `ApiErrorResponse`. Khi xử lý lỗi, đọc `error.code`, `error.message` và `error.details`; dùng mã request để tra cứu log.',
  'Các mã HTTP là quy ước chung; không có nghĩa mọi endpoint đều phát sinh tất cả các lỗi này.',
].join('\n\n');

function output(relative, content) {
  const target = path.join(root, relative);
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content)
      throw new Error(
        `Generated contract is stale: ${relative}; run npm run generate -w @lms/contracts`,
      );
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}
output(
  'src/schemas.json',
  JSON.stringify(
    { $schema: 'http://json-schema.org/draft-07/schema#', definitions },
    null,
    2,
  ) + '\n',
);
output(
  'src/schema-types.ts',
  "// Generated by scripts/generate.cjs. Do not edit.\nimport type * as Contracts from './index';\nexport interface SchemaTypes {\n" +
    [...types.keys()]
      .sort()
      .map((name) => `  ${name}: Contracts.${name};`)
      .join('\n') +
    '\n}\n',
);
output('openapi.json', JSON.stringify(api, null, 2) + '\n');
for (const service of [
  'identity',
  'course',
  'quiz',
  'learning',
  'notification',
])
  output(
    `openapi/${service}.json`,
    JSON.stringify(
      {
        ...api,
        paths: Object.fromEntries(
          Object.entries(api.paths).filter(([, methods]) =>
            Object.values(methods).some((op) => op.tags.includes(service)),
          ),
        ),
      },
      null,
      2,
    ) + '\n',
  );
console.log(
  `${types.size} schemas; ${ENDPOINTS.length} operations; generated artifacts ${process.argv.includes('--check') ? 'current' : 'written'}.`,
);
