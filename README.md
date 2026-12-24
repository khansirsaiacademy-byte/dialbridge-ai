# DialBridge AI (Open Source)

Bulk SIM calling dashboard + Android agent + AI voice assistant bridge,
inspired by the "Bulk AI Voice Call Setup" style of tools: your own Android
phone's SIM places the calls, a web dashboard manages the bulk queue, and an
AI agent (OpenRouter) drafts replies during conversation.

> Production instance: https://calling.khansirai.cloud

## How it works

```
Browser Dashboard ──HTTP──► Server (Node, this repo) ──polling jobs──► Android Agent (APK)
        ▲                          SQLite DB                    │ SIM call / SMS
        └── OpenRouter LLM  ◄──────┘                            ▼
                                                       Your SIM network
```

- **Server** — zero npm dependencies (Node `node:http` + `node:sqlite`, Node ≥ 22.5).
  Dashboard, pairing, bulk queue runner, call/SMS logs, transcripts, AI proxy.
- **Android Agent APK** (`android-agent/`, also served at `/downloads/dialbridge-agent.apk`) —
  foreground service that polls the server every 4 seconds, places SIM calls,
  sends/receives SMS, reports call state/duration back. Polling = NAT friendly,
  works from any phone network behind Coolify HTTPS.

### Honest limitation (same for every SIM-bridge tool, including the video)

Android does **not** give a normal app access to in-call voice audio of a SIM
call. So the AI conversation loop works the same way the viral videos do:
the caller conversation is heard via the phone's speaker / wired / USB audio,
the dashboard mic (browser SpeechRecognition) picks up the caller's words,
the AI (or operator) replies, and browser TTS speaks it out loud near the
phone. For fully digital audio, use a SIP/cloud telephony provider instead of SIM.

## Quick start (local)

```bash
npm start          # http://localhost:3000
npm test           # simulated-device end-to-end test
```

## Production — Coolify (Docker)

1. Create a new **Docker Compose** resource in Coolify from this Git repository.
2. Set Environment Variables:
   - `ADMIN_TOKEN` — a long random secret (dashboard login).
   - `OPENROUTER_API_KEY` — optional; enables automatic AI replies.
   - `AI_MODEL` — optional, default `openai/gpt-4o-mini`.
   - `PUBLIC_URL` — e.g. `https://calling.khansirai.cloud`
3. Attach domain `calling.khansirai.cloud` → container port `3000`.
   (The included `docker-compose.yml` already has Traefik labels for this domain;
   DNS A record must point `calling` to your Coolify server IP.)
4. Deploy. Open the domain, create a pairing code, install the APK on the phone,
   pair with Room ID + 6-digit code, allow Call Phone/SMS permissions,
   and turn **battery optimization OFF** for the app (Vivo/Oppo kill background apps).

## Build the Android APK yourself

```bash
cd android-agent
# set sdk.dir in local.properties to your Android SDK
./gradlew assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

## API

| Endpoint | Description |
|---|---|
| `GET /health` | Liveness |
| `POST /api/pairing` | Create room + 6-digit pairing code |
| `POST /api/device/pair` | Phone pairs with `{roomId, pairingCode}` → device token |
| `GET /api/device/jobs` | Phone polls jobs (`x-room-id`, `x-device-token` headers) |
| `POST /api/device/result` | Phone reports job result / call status |
| `POST /api/device/event` | Phone reports events (e.g. incoming SMS) |
| `POST /api/calls` | Start a single call `{roomId, number, simSlot}` |
| `POST /api/calls/end` | End current call |
| `POST /api/queue/bulk` | Add bulk numbers (one per line, `number, name`) |
| `POST /api/sms` | Send SMS via phone SIM |
| `POST /api/ai/reply` | AI reply for a transcript line (OpenRouter or manual fallback) |
| `GET /api/status`, `/api/calls`, `/api/queue`, `/api/sms`, `/api/transcripts` | Dashboard data |

If `ADMIN_TOKEN` is set, dashboard APIs require the `x-admin-token` header
(the web UI has a token field). Device endpoints always require the per-room token.

## Compliance

Use only with numbers you have consent to contact. Scrub DND numbers and
follow TRAI / local telemarketing rules in your country. You are responsible
for how you use this software.

## License

MIT — see `LICENSE`. Fork it, reuse it, build your own version.
