// Turns monitoring alerts into short, plain English that a signing avatar can
// sign well. Alert text is full of hyphenated service names, units and jargon
// ("p99", "5xx", "OOMKilled"). An avatar has to fingerspell those letter by
// letter, which is slow and hard to follow at 3 AM. So we swap them for plain
// words first, and keep the original English next to the video.

const JARGON = [
  [/\b(?:(?:5xx|HTTP 5\d\d|server) )?error rate (?:is |at |of )?(\d+(?:\.\d+)?)\s?%/gi, '$1 percent of requests are failing'],
  [/\b(5xx|HTTP 5\d\d|50[0-4]) error rate\b/gi, 'server errors'],
  [/\b(after|since) (the )?deploy(ment)?\s+v?[\w.\-]*\d[\w.\-]*/gi, '$1 the latest release'],
  [/\bCrashLoopBackOff\b|\bcrash ?loop(ing)?\b/gi, 'keeps crashing and restarting'],
  [/\bOOM ?Killed\b|\bOOM\b|\bout of memory\b/gi, 'ran out of memory'],
  [/\bp99(?:\.9)? latency (?:is |at |of )?(\d+(?:\.\d+)?\s?(?:ms|s)\b)/gi, 'the slowest requests take $1'],
  [/\bp99(\.9)? latency\b/gi, 'delay for the slowest requests'],
  [/\bp9[05] latency\b/gi, 'delay for slow requests'],
  [/\blatency\b/gi, 'delay'],
  [/\b5xx( errors?)?\b|\bHTTP 5\d\d( errors?)?\b|\b50[0-4] errors?\b/gi, 'server errors'],
  [/\b4xx( errors?)?\b/gi, 'request errors'],
  [/\berror rate\b/gi, 'errors'],
  [/\berror budget\b/gi, 'room for errors this month'],
  [/\bSLO\b/g, 'reliability target'],
  [/\bTLS cert(ificate)?s?\b|\bSSL cert(ificate)?s?\b/gi, 'security certificate'],
  [/\bk8s\b/gi, 'Kubernetes'],
  [/\bpods?\b/gi, 'copies'],
  [/\breplicas?\b/gi, 'copies'],
  [/\bDB\b/g, 'database'],
  [/\bRPS\b|\breq\/s\b/gi, 'requests a second'],
  [/\bdeploy(ment)?s?\b/gi, 'release'],
  [/\brollback\b/gi, 'undo the release'],
  [/\bthrottl(ed|ing)\b/gi, 'slowed down'],
  [/\bqueue depth\b/gi, 'waiting jobs'],
];

const WORDS = {
  db: 'database', api: '', svc: '', srv: '', k8s: 'Kubernetes', prod: '', primary: 'main',
  pg: 'database', postgres: 'database', mysql: 'database', redis: 'cache', kafka: 'message queue',
  auth: 'login', authn: 'login', fe: 'website', web: 'website', ui: 'website', cdn: 'content network',
  lb: 'load balancer', gw: 'gateway', mq: 'message queue', etl: 'data pipeline', ingest: 'intake',
};

/** "payments-db-primary" -> "payments database main". Unknown words pass through. */
export function plainName(raw, glossary = {}) {
  if (!raw) return '';
  const key = String(raw).trim();
  if (glossary[key]) return glossary[key];
  const parts = key.split(/[-_.\/\s]+/).filter(Boolean).map((p) => {
    const w = p.toLowerCase();
    if (/^\d+$/.test(w)) return w;
    if (w in WORDS) return WORDS[w];
    return w;
  }).filter(Boolean).filter((w, i, a) => w !== a[i - 1]);
  const out = parts.join(' ').trim();
  return out || key;
}

function units(text) {
  return text
    .replace(/(\d+(?:\.\d+)?)\s?ms\b/g, '$1 milliseconds')
    .replace(/(\d+(?:\.\d+)?)\s?s\b/g, (m, n) => `${n} ${n === '1' ? 'second' : 'seconds'}`)
    .replace(/(\d+(?:\.\d+)?)\s?m\b/g, (m, n) => `${n} ${n === '1' ? 'minute' : 'minutes'}`)
    .replace(/(\d+(?:\.\d+)?)\s?h\b/g, (m, n) => `${n} ${n === '1' ? 'hour' : 'hours'}`)
    .replace(/(\d+(?:\.\d+)?)\s?%/g, '$1 percent')
    .replace(/(\d+(?:\.\d+)?)\s?GB\b/gi, '$1 gigabytes')
    .replace(/(\d+(?:\.\d+)?)\s?MB\b/gi, '$1 megabytes');
}

/** Jargon, units and known service names to plain words. */
export function plainText(text, glossary = {}) {
  if (!text) return '';
  let t = String(text);
  // Replace names from the team glossary first, longest first, so
  // "checkout-api-canary" wins over "checkout-api".
  for (const name of Object.keys(glossary).sort((a, b) => b.length - a.length)) {
    t = t.split(name).join(glossary[name]);
  }
  for (const [re, rep] of JARGON) t = t.replace(re, rep);
  t = units(t);
  // Any remaining kebab/snake identifiers (a-b-c) become words.
  t = t.replace(/\b[a-z0-9]+(?:[-_][a-z0-9]+)+\b/gi, (m) => plainName(m, glossary));
  return t.replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
}

/** Split long text into short sentences (avatar signs sentence by sentence). */
export function shortSentences(text, max = 14) {
  const out = [];
  for (const s of String(text).split(/(?<=[.!?;])\s+|;\s*/)) {
    const clean = s.replace(/[;]+$/, '').trim();
    if (!clean) continue;
    const words = clean.split(/\s+/);
    if (words.length <= max) { out.push(clean); continue; }
    // Break at ", " or " and " near the middle.
    const parts = clean.split(/,\s+| and (?=\w)/);
    let cur = '';
    for (const p of parts) {
      if ((cur + ' ' + p).trim().split(/\s+/).length > max && cur) { out.push(cur.trim()); cur = p; }
      else cur = cur ? `${cur}, ${p}` : p;
    }
    if (cur) out.push(cur.trim());
  }
  return out.map((s) => (/[.!?]$/.test(s) ? s : s + '.')).map((s) => s[0].toUpperCase() + s.slice(1));
}

const SEVERITY = {
  critical: 'Urgent', page: 'Urgent', high: 'Urgent', p1: 'Urgent', sev1: 'Urgent', error: 'Urgent',
  warning: 'Warning', warn: 'Warning', medium: 'Warning', p2: 'Warning', sev2: 'Warning',
  info: 'Notice', low: 'Notice', p3: 'Notice', none: 'Notice',
};

export function severityWord(sev) {
  return SEVERITY[String(sev || '').toLowerCase()] || 'Warning';
}

/**
 * Normalise one alert from an Alertmanager webhook, a PagerDuty-style event or
 * a plain {title, service, severity, summary} object.
 */
export function normaliseAlerts(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.alerts)) {
    return body.alerts.map((a) => ({
      title: a.labels?.alertname || a.annotations?.summary || 'Alert',
      service: a.labels?.service || a.labels?.job || a.labels?.app || a.labels?.deployment || '',
      severity: a.labels?.severity || 'warning',
      summary: a.annotations?.summary || '',
      description: a.annotations?.description || '',
      status: a.status || body.status || 'firing',
      startsAt: a.startsAt || null,
    }));
  }
  if (body.payload && body.payload.summary) { // PagerDuty Events v2
    return [{
      title: body.payload.summary, service: body.payload.source || body.payload.component || '',
      severity: body.payload.severity || 'warning', summary: body.payload.summary,
      description: body.payload.custom_details?.description || '', status: body.event_action === 'resolve' ? 'resolved' : 'firing',
      startsAt: body.payload.timestamp || null,
    }];
  }
  return [{
    title: body.title || body.alertname || body.summary || 'Alert', service: body.service || '',
    severity: body.severity || 'warning', summary: body.summary || '', description: body.description || '',
    status: body.status || 'firing', startsAt: body.startsAt || null,
  }];
}

/** The plain-language page that the avatar signs. */
export function pageText(alert, glossary = {}) {
  const sev = severityWord(alert.severity);
  const who = alert.service ? plainName(alert.service, glossary) : '';
  const resolved = String(alert.status).toLowerCase() === 'resolved';
  const lead = resolved
    ? `Good news. ${who ? `The ${who} problem` : 'The problem'} is fixed.`
    : `${sev} page${who ? ` for the ${who} service` : ''}.`;
  const body = [alert.summary, alert.description].filter(Boolean).join('. ');
  const sentences = [lead, ...shortSentences(plainText(body || alert.title, glossary))];
  // Avoid "service service" when a glossary name already ends in "service".
  return sentences.join(' ').replace(/\b(service) service\b/gi, '$1');
}

/** Original English, for the caption under the video. */
export function englishText(alert) {
  return [alert.title, alert.summary, alert.description].filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i).join(' - ');
}
