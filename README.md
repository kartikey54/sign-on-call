# Sign On-Call

**The 3 AM page, in ASL.**

Try it: https://sign-on-call.sharmakartikey54.workers.dev

Demo video (2:37, captions and ASL picture-in-picture): https://sign-on-call.sharmakartikey54.workers.dev/demo.html

![Both sides of an incident: the Deaf engineer's console (page signed by the avatar, live avatar signing a teammate's words, timeline) and the hearing teammate's view](docs/split-signing.png)

## The problem

It is 3 AM. Checkout is down. The pager goes off and the team jumps on a voice bridge.

For a Deaf engineer this moment is hard. Interpreters are booked days ahead. Outages are not. Text chat works, but the bridge moves by voice, and English is a second language for many Deaf people. So Deaf engineers often get left out of on-call, or carry it with much more effort than anyone else.

Sign On-Call gives them the urgent minutes back. It is not an interpreter and does not try to be one. It covers the time when no interpreter can be booked, and it keeps a written record of everything.

## What it does

1. **Pages arrive signed.** Monitoring sends an alert (Alertmanager, PagerDuty Events v2 or plain JSON). We rewrite it into short plain English, swapping jargon like `5xx`, `p99` and `chk-svc` for words, so the avatar signs "checkout" instead of fingerspelling C-H-K. Then the Sign-Speak avatar signs it. The page shows the video first, plain English under it, the original alert one tap away. A red band, a vibration on phones and the tab title tell you, never sound alone.
2. **Sign your reply, hands-free.** Join the bridge and sign to your camera. IRIS 5 reads it live. Sign Activity Detection starts and stops recognition on its own, and continuous mode shows the words as they lock in. Nothing posts until you have seen the text. If you opt in, your fixes go back to Sign-Speak as feedback.
3. **Follow the bridge.** Share your microphone or the meeting tab's audio. Teammates' speech shows as captions, and a live avatar signs it in the same session. (With `asr` and `slg` in one session, the avatar signs recognized speech by itself; we saw this in testing, the docs do not spell it out.) When a teammate types or speaks in their own view, the avatar signs that too via `slg.render`.
4. **Teammates hear you.** On the teammate view your posted replies are spoken aloud with Sign-Speak text to speech, and marked as signed and checked by you.
5. **Longer updates as clips.** Record or upload an ASL clip. IRIS 5 Gaze translates it with the room's names as a hint. You review it like a live reply. The clip is deleted from Sign-Speak once translated.
6. **Shift handoff in ASL.** One button turns the timeline into a short summary, and the avatar signs it for the next person on call.

Pages can show the ASL video first or English only. Team words are editable per room: "chk-svc = checkout", "pay-db-01 = payments database". Text size, signing speed (0.75x to 1.25x), the avatar and the recognition model are your choice.

## How it uses Sign-Speak

| What | Endpoint | Model |
| --- | --- | --- |
| Live signing to text, hands-free | `POST /realtime/client_secrets` + WebRTC `POST /realtime/calls`, events `slr.transcript.delta/done`, `sign_activity_detection.activity` (betas `slr-continuous`, `sign-activity-detection`) | `iris.5.glance` final, `iris.5.glimpse` interim (View or Gaze selectable) |
| Bridge speech to captions | same WebRTC session, `asr` modality, `asr.mute/unmute` | `asr.1` |
| Live avatar signing teammates' words | same WebRTC session, `slg` modality, `slg.render` | live avatar, solid backdrop matched to the page |
| Pages and handoffs as signed video | `POST /sign/generations`, `GET /sign/generations/{id}` | `slg.3.md`, v2 avatars |
| ASL clips to text with captions | `POST /files`, `POST /sign/translations` (`hint`, `response_format: vtt`) | `iris.5.gaze` |
| Teammate push-to-talk | `POST /files`, `POST /audio/transcriptions` | `asr.1` |
| Replies spoken to teammates | `POST /audio/speech` | `tts.1` |
| Learning from fixes (opt-in) | `POST /feedback`: `good` when posted as recognized; `bad` + `correction` for a one-segment fix; `bad` + `comment` with the fixed sentence when several segments were involved | |

One WebRTC session carries all three live modalities at once: the engineer's camera goes up for recognition, bridge audio goes up for captions, and the avatar comes back down on the same connection.

## Architecture

```mermaid
flowchart LR
  M[Monitoring<br/>Alertmanager / PagerDuty] -->|webhook JSON| W
  subgraph W[Cloudflare Worker + D1]
    P[plain-language rewrite<br/>+ team words] --> G[avatar video jobs]
    R[(rooms + timeline)]
    S[mint one-session<br/>client secret]
  end
  G -->|/sign/generations| SS[(Sign-Speak API)]
  D[Deaf engineer console] -->|poll timeline| R
  D -->|camera + bridge audio over WebRTC| SS
  SS -->|live text + live avatar| D
  D -->|reviewed reply| R
  D -->|fixes| SS
  T[Teammate view] -->|typed / push-to-talk| R
  R --> T
  T -->|/audio/speech| SS
```

The Sign-Speak secret key never reaches a browser. The Worker mints a short-lived client secret for each live session, builds the session config itself (browsers pick only from safe options), refuses cross-origin writes and rate-limits per address. The hosted key also has a credit budget in the Sign-Speak portal.

## Run it

Node 20 or later, no dependencies:

```bash
SIGN_SPEAK_API_KEY=s8k_sk_... npm start     # http://127.0.0.1:8790, in-memory rooms
npm test                                    # 27 unit and API tests, no network
node scripts/e2e.mjs                        # real end-to-end run in headless Chromium (needs playwright)
BASE=https://sign-on-call.sharmakartikey54.workers.dev node scripts/e2e.mjs   # same, against the hosted app
```

Deploy your own on Cloudflare (free plan is enough): create a D1 database, put its id in `wrangler.toml`, then `npx wrangler secret put SIGN_SPEAK_API_KEY` and `npx wrangler deploy`.

## Trying it without signing

Not everyone testing this signs ASL. So the console can use a sample clip as the camera. Every sample is labelled on screen:

- **reply 1 and reply 2**: Sign-Speak avatar videos of an on-call reply, made with `/sign/generations`, fed back in as a camera. Useful to see the full loop. Recognition of the avatar is real, and not always word-perfect, which shows why review-before-post matters.
- **human signer**: 20 seconds of a human signer from a USDA Food Safety and Inspection Service ASL video (public domain, via Wikimedia Commons). The topic is food safety, not incidents; it is there to show recognition of a real person.
- **teammate voice**: a synthetic voice reading one line, as bridge audio.

If you sign, pick "My camera" and just sign.

## Limits, honestly

- It has not yet been tested with Deaf engineers on real on-call shifts. That is the next step, and the design will change with what they say.
- Recognition makes mistakes. That is why the engineer always sees and can fix the text before anyone else does.
- This is a prototype: rooms are not access-controlled beyond an unguessable id, so anyone with the link can post, including posts labelled as signed. Do not put real incident data in it. A real deployment needs sign-in (SSO) per team.
- Live sessions share the account's limit (2 at a time by default). Extra sessions wait in Sign-Speak's waiting room; the console shows the place in line, and hangs up a bridge left hidden for 5 minutes or idle for 10.
- The hosted demo has per-address and daily limits so it stays up for everyone. A browser tab cannot wake a sleeping phone; a real deployment would also send a push notification.
- Captions from a shared meeting tab need Chrome or Edge ("Share tab audio").

## Files

- `src/worker.js` API routes (Worker and Node), `src/signspeak.js` Sign-Speak client and live session config, `src/plain.js` alert to plain language, `src/handoff.js` handoff summary, `src/store.js` D1 and memory stores
- `public/console.html` Deaf engineer, `public/team.html` teammate, `public/js/rt.js` WebRTC session
- `test/` unit and API tests with a fake Sign-Speak API, `scripts/e2e.mjs` real end-to-end run

## Credits

Sign-Speak API (IRIS 5, avatar, ASR, TTS). USDA FSIS ASL video (public domain). Atkinson Hyperlegible typeface by the Braille Institute.

MIT licence.
