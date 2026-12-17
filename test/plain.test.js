import test from 'node:test';
import assert from 'node:assert/strict';
import { plainName, plainText, shortSentences, normaliseAlerts, pageText, severityWord, englishText } from '../src/plain.js';

const G = { 'chk-svc': 'checkout', 'pay-db-01': 'payments database' };

test('service names become words, glossary first', () => {
  assert.equal(plainName('chk-svc', G), 'checkout');
  assert.equal(plainName('payments-db-primary'), 'payments database main');
  assert.equal(plainName('checkout-api'), 'checkout');
  assert.equal(plainName(''), '');
});

test('jargon and units become plain words', () => {
  const t = plainText('5xx error rate is 23% on chk-svc for 5m; p99 latency 4.2s', G);
  assert.match(t, /23 percent of requests are failing/);
  assert.match(t, /checkout/);
  assert.match(t, /5 minutes/);
  assert.match(t, /the slowest requests take 4\.2 seconds/);
  assert.match(plainText('HTTP 503 errors on api'), /server errors/);
  assert.doesNotMatch(t, /chk-svc|5xx|p99/);
});

test('OOMKilled and CrashLoopBackOff are explained', () => {
  assert.match(plainText('pod OOMKilled'), /copies ran out of memory/);
  assert.match(plainText('CrashLoopBackOff on web-fe'), /keeps crashing and restarting on website\b/);
});

test('long text is split into short sentences', () => {
  const s = shortSentences('the checkout service has many errors and the delay is very long for the slowest requests, and customers cannot pay at all right now');
  assert.ok(s.length >= 2);
  for (const x of s) { assert.ok(x.split(' ').length <= 16, x); assert.match(x, /[.!?]$/); }
});

test('alertmanager webhook is normalised', () => {
  const a = normaliseAlerts({ status: 'firing', alerts: [{ status: 'firing', labels: { alertname: 'HighErrors', service: 'chk-svc', severity: 'critical' }, annotations: { summary: 'errors up' } }] });
  assert.equal(a.length, 1);
  assert.equal(a[0].service, 'chk-svc');
  assert.equal(a[0].severity, 'critical');
});

test('pagerduty events v2 is normalised', () => {
  const a = normaliseAlerts({ payload: { summary: 'TLS certificate for edge-gw expires in 6h', source: 'edge-gw', severity: 'warning' }, event_action: 'trigger' });
  assert.equal(a[0].service, 'edge-gw');
  assert.equal(a[0].status, 'firing');
});

test('page text leads with severity and plain service name', () => {
  const [a] = normaliseAlerts({ title: 'X', service: 'chk-svc', severity: 'critical', summary: '5xx errors at 23%' });
  const p = pageText(a, G);
  assert.match(p, /^Urgent page for the checkout service\./);
  assert.match(p, /server errors at 23 percent/i);
});

test('resolved alerts say so', () => {
  const [a] = normaliseAlerts({ status: 'resolved', alerts: [{ status: 'resolved', labels: { alertname: 'A', service: 'chk-svc' }, annotations: { summary: 'Errors back to normal' } }] });
  assert.match(pageText(a, G), /^Good news\. The checkout problem is fixed\./);
});

test('severity words and english text', () => {
  assert.equal(severityWord('CRITICAL'), 'Urgent');
  assert.equal(severityWord('info'), 'Notice');
  assert.equal(severityWord('weird'), 'Warning');
  assert.equal(englishText({ title: 'A', summary: 'A', description: 'B' }), 'A - B');
});

test('no service service', () => {
  const p = pageText({ service: 'x', severity: 'warning', summary: 'down' }, { x: 'billing service' });
  assert.doesNotMatch(p, /service service/);
});
