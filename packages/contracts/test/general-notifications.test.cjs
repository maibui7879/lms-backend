const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseContract } = require('../dist');
const id = '11111111-1111-4111-8111-111111111111';
test('generic notification events support user/admin recipients and null course context', () => {
  const event = {
    eventId: id,
    eventType: 'notification.requested',
    version: 1,
    occurredAt: '2026-11-30T00:00:00.000Z',
    producer: 'identity-service',
    correlationId: id,
    payload: {
      recipient: { kind: 'USER', userId: id },
      type: 'ROLE_CHANGED',
      courseId: null,
      revisionId: null,
      resourceId: id,
      title: 'Role changed',
      message: 'Your role changed',
    },
  };
  assert.doesNotThrow(() => parseContract('NotificationRequestedEvent', event));
  assert.doesNotThrow(() =>
    parseContract('NotificationRequestedEvent', {
      ...event,
      payload: {
        ...event.payload,
        type: 'INSTRUCTOR_REQUESTED',
        recipient: { kind: 'ADMINS' },
      },
    }),
  );
  assert.throws(() =>
    parseContract('NotificationRequestedEvent', {
      ...event,
      payload: { ...event.payload, recipient: { kind: 'USER' } },
    }),
  );
  assert.throws(() =>
    parseContract('NotificationRequestedEvent', {
      ...event,
      producer: 'browser',
    }),
  );
});
