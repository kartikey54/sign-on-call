import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffText } from '../src/handoff.js';

test('handoff summarises pages, owner, messages and status', () => {
  const now = 10_000_000;
  const ev = [
    { kind: 'alert', ts: now - 30 * 60000, text: 'x', plain: 'Urgent page for the checkout service. Server errors at 23 percent.', meta: { status: 'firing' } },
    { kind: 'ack', ts: now - 29 * 60000, author: 'Alex' },
    { kind: 'message', ts: now - 28 * 60000, author: 'Sam', source: 'voice', text: 'Should we roll it back?' },
    { kind: 'message', ts: now - 27 * 60000, author: 'Alex', source: 'asl-live', text: 'Yes. I will roll back now.' },
  ];
  const t = handoffText({ title: 'Checkout is down' }, ev, now);
  assert.match(t, /^Shift handoff for Checkout is down\./);
  assert.match(t, /30 minutes ago/);
  assert.match(t, /Alex took the page\./);
  assert.match(t, /Sam said: Should we roll it back\?/);
  assert.match(t, /Alex signed: Yes\./);
  assert.match(t, /Status: still open\.$/);
});

test('handoff for a resolved or quiet room', () => {
  const r = handoffText({ title: 'T' }, [
    { kind: 'alert', ts: 0, plain: 'a', meta: { status: 'firing' } },
    { kind: 'alert', ts: 1, plain: 'b', meta: { status: 'resolved' } },
  ], 60000);
  assert.match(r, /Status: resolved\./);
  assert.match(handoffText({ title: 'T' }, []), /No pages came in\. Status: quiet\./);
});
