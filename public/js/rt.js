// One Sign-Speak real-time session over WebRTC, as in
// https://docs.sign-speak.com/guides/realtime.md
// The browser talks to Sign-Speak directly. Our server only mints the
// one-session client secret, so the secret key never reaches the page.

import { api } from './common.js';

const BASE = 'https://api.sign-speak.com';

export class LiveSession {
  constructor({ onEvent = () => {}, onState = () => {}, onAvatar = () => {} } = {}) {
    Object.assign(this, { onEvent, onState, onAvatar });
    this.pc = null; this.dc = null; this.callUrl = null; this.secret = null; this.state = 'off';
  }

  setState(s, detail) { this.state = s; this.onState(s, detail); }

  send(event) {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    this.dc.send(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
    return true;
  }

  /**
   * opts: { avatar, color, model, handsFree, videoTrack, audioTrack }
   * Audio goes first in the offer, then video: the server reads the first
   * media section as audio and the second as video.
   */
  async start(opts) {
    if (this.pc) await this.stop();
    this.setState('connecting');
    const s = await api('/api/realtime', { json: { avatar: opts.avatar, color: opts.color, model: opts.model, handsFree: opts.handsFree } });
    this.secret = s.client_secret;
    const pc = this.pc = new RTCPeerConnection({ iceServers: s.ice_servers || [] });
    this.dc = pc.createDataChannel('sign-speak-events');
    this.dc.onmessage = (m) => {
      let e; try { e = JSON.parse(m.data); } catch { return; }
      if (e.type === 'session.waiting') this.setState('waiting', e.queue_position);
      if (e.type === 'session.admitted') this.setState('live');
      if (e.type === 'session.ended') this.setState('ended', e.reason);
      if (e.type === 'error' && e.error?.fatal) this.setState('error', e.error?.message);
      this.onEvent(e);
    };
    this.dc.onclose = () => { if (this.state === 'live') this.setState('ended', 'closed'); };
    pc.ontrack = (ev) => { if (ev.track.kind === 'video') this.onAvatar(new MediaStream([ev.track])); };
    // 'disconnected' often recovers by itself; only 'failed' is final.
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.state !== 'ended') this.setState('error', 'connection lost');
    };
    // Trickle ICE as in the docs: candidates found after the offer go up with PATCH.
    const pending = [];
    pc.onicecandidate = ({ candidate }) => { pending.push(candidate); if (this.callUrl) this.trickle(pending); };

    this.audioTx = opts.audioTrack ? pc.addTransceiver(opts.audioTrack, { direction: 'sendrecv' }) : pc.addTransceiver('audio', { direction: 'sendrecv' });
    this.videoTx = pc.addTransceiver(opts.videoTrack || 'video', { direction: 'sendrecv' });

    await pc.setLocalDescription(await pc.createOffer());
    // Give gathering a moment so most candidates ride in the offer; the rest trickle.
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const t = setTimeout(resolve, 1200);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
    });
    const sentInOffer = new Set((pc.localDescription.sdp.match(/a=candidate:[^\r\n]+/g) || []).map((c) => c.slice(2)));
    for (let i = pending.length - 1; i >= 0; i--) if (pending[i] && sentInOffer.has(pending[i].candidate)) pending.splice(i, 1);
    const res = await fetch(`${BASE}/v1/realtime/calls`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (res.status !== 201) {
      const err = await res.json().catch(() => ({}));
      this.setState('error', err.error?.message || `HTTP ${res.status}`);
      throw new Error(err.error?.message || `call failed (${res.status})`);
    }
    this.callUrl = new URL(res.headers.get('Location'), BASE).toString();
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    this.trickle(pending);
    if (this.state === 'connecting') this.setState('waiting', null);
    if (!opts.audioTrack) this.whenLive(() => this.send({ type: 'asr.mute' }));
  }

  /** Send gathered candidates as an SDP fragment (RFC 8840), one m= section per mid. */
  trickle(pending) {
    if (!pending.length || !this.callUrl || !this.pc) return;
    const byMid = new Map(); let done = false;
    for (const c of pending.splice(0)) {
      if (!c || !c.candidate) { done = true; continue; }
      if (!byMid.has(c.sdpMid)) byMid.set(c.sdpMid, []);
      byMid.get(c.sdpMid).push(`a=${c.candidate}`);
    }
    const lines = [];
    for (const [mid, cands] of byMid) {
      const kind = this.pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track.kind ?? 'audio';
      lines.push(`m=${kind} 9 UDP/TLS/RTP/SAVPF 0`, `a=mid:${mid}`, ...cands);
    }
    if (done) lines.push('a=end-of-candidates');
    if (!lines.length) return;
    fetch(this.callUrl, { method: 'PATCH', headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/trickle-ice-sdpfrag' }, body: lines.join('\r\n') + '\r\n' }).catch(() => {});
  }

  whenLive(fn) {
    if (this.state === 'live') return fn();
    const prev = this.onState;
    this.onState = (s, d) => { prev(s, d); if (s === 'live') { this.onState = prev; fn(); } };
  }

  async setVideo(track) { if (this.videoTx) await this.videoTx.sender.replaceTrack(track || null); }
  async setAudio(track) {
    if (!this.audioTx) return;
    await this.audioTx.sender.replaceTrack(track || null);
    this.send({ type: track ? 'asr.unmute' : 'asr.mute' });
  }

  /** Ask the live avatar to sign this text. */
  sign(text) { return this.send({ type: 'slg.render', text: String(text).slice(0, 10000) }); }
  stopSigning() { return this.send({ type: 'slg.cancel' }); }
  slrStart() { return this.send({ type: 'slr.start' }); }
  slrStop() { return this.send({ type: 'slr.stop' }); }

  async stop() {
    const { pc, callUrl, secret } = this;
    this.pc = null; this.dc = null; this.callUrl = null;
    if (callUrl && secret) { try { await fetch(callUrl, { method: 'DELETE', headers: { Authorization: `Bearer ${secret}` } }); } catch {} }
    if (pc) pc.close();
    this.setState('off');
  }
}
