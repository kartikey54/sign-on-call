// Builds a short shift-handoff summary from the incident timeline. The next
// on-call person can read it or watch the avatar sign it. Deterministic on
// purpose: every sentence comes from something in the timeline.

function ago(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} ${m === 1 ? 'minute' : 'minutes'} ago`;
  const h = Math.round(m / 60);
  return `${h} ${h === 1 ? 'hour' : 'hours'} ago`;
}

function clip(t, max = 160) {
  const s = String(t || '').trim();
  if (s.length <= max) return /[.!?]$/.test(s) ? s : `${s}.`;
  const cut = s.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return end > 40 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}...`;
}

export function handoffText(room, events, now = Date.now()) {
  const alerts = events.filter((e) => e.kind === 'alert');
  const firing = alerts.filter((e) => e.meta?.status !== 'resolved');
  const resolved = alerts.filter((e) => e.meta?.status === 'resolved');
  const msgs = events.filter((e) => e.kind === 'message');
  const acks = events.filter((e) => e.kind === 'ack');
  const out = [];
  out.push(`Shift handoff for ${room?.title || 'this incident'}.`);
  if (!alerts.length) out.push('No pages came in.');
  else {
    const first = alerts[0];
    out.push(`The first page came ${ago(now - first.ts)}.`);
    out.push(`${alerts.length} ${alerts.length === 1 ? 'page' : 'pages'} in total.`);
    const last = firing[firing.length - 1];
    if (last) out.push(`Latest page: ${clip(last.plain || last.text, 200)}`);
  }
  if (acks.length) out.push(`${acks[0].author || 'Someone'} took the page.`);
  const recent = msgs.slice(-4);
  for (const m of recent) {
    const how = m.source === 'asl-live' || m.source === 'asl-video' ? 'signed' : 'said';
    out.push(`${m.author || 'Someone'} ${how}: ${clip(m.text)}`);
  }
  const open = firing.length > resolved.length;
  out.push(open ? 'Status: still open.' : alerts.length ? 'Status: resolved.' : 'Status: quiet.');
  return out.join(' ').replace(/\.\.(?!\.)/g, '.');
}
