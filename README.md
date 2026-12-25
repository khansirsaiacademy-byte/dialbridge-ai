# Khan Sir's AI Academy — Khan Sir's AI Bridge

Khan Sir's AI Academy branding wala open-source **bulk SIM calling dashboard + Android agent + AI voice assistant bridge**. Aapki Academy ke liye apna bridge calling system: phone ki SIM se bulk calls, web dashboard se queue manage karein, aur AI agent (Groq free API) caller se baat kare.

> Production instance: https://calling.khansirai.cloud  
> Software: **Khan Sir's AI Bridge**  
> Android App: **Khan Sir's AI Academy** (logo + Academy branding)

---

## Kya hai ismein

| Module | Kaam |
|--------|------|
| **Web Dashboard** (Node.js + SQLite) | Dialer, Call Queue, Inbound IVR, AI Voice Agent, SMS, Call Log, API & Webhooks, Android APK, Architecture, Connection Guide, Licenses, Admin |
| **Android Agent APK** | Phone ki SIM se call/SMS, pairing, foreground service, default phone app, in-call keypad (DTMF), battery/network/SIM status |
| **AI Voice Agent** | Groq free API primary (openai/gpt-oss-120b) + OpenRouter fallback, **automatic conversation loop** (browser VAD mic → Groq Whisper STT `/api/stt` → AI reply → **free Edge Neural TTS**; bina button dabaye turn-after-turn), latency presets, live transcript, recorded AI calls |
| **Queue & IVR** | Audio upload + auto-cut, keypad responses, DTMF → response/SMS/webhook, Start/Pause/Stop controls |
| **SMS** | Single SMS, bulk SMS (max 700/batch, paced), template `{name}`, progress + Stop |
| **Third-party API** | Bearer API keys, REST v1 (`/api/v1/*`), incoming SMS/call/IVR webhooks |
| **Coolify / Docker** | Production deploy par `calling.khansirai.cloud` domain, `dialbridge-data` volume preserve |

> Software ka naam: **Khan Sir's AI Bridge**

---

## Kaise kaam karta hai

```
Browser Dashboard ──HTTP──► Server (Node, this repo) ──polling jobs──► Android Agent (APK)
        ▲                          SQLite DB                    │ SIM call / SMS / DTMF
        └── Groq LLM (OpenRouter fallback) ◄─┘                    ▼
                                                   Your SIM network
```

1. Dashboard par **Create pairing code** dabao → Server URL + Room ID + 6-digit code milega.
2. Phone mein **Khan Sir's AI Academy** APK install karo, Server URL + Room ID + code daal ke **Connect** dabao → "Bridge Successful — Connected".
3. Dashboard se number daal ke **Call via SIM** dabao → phone ki SIM se call jayegi.
4. Bulk Call Queue mein numbers paste/import karo (CSV/TXT), audio upload karo, auto-cut set karo, Start dabao.
5. AI Voice Agent tab mein number daal kar **Call with AI** dabao — greeting ke baad browser mic caller ki awaaz sunta hai (VAD), server `/api/stt` Groq Whisper se text banata hai, AI reply karta hai aur Edge TTS bolta hai; loop khud chalta rehta hai. Bulk AI queue ke liye **Auto AI conversation loop on bulk AI calls** checkbox on kar sakte hain. Half-duplex echo guard AI bolte waqt laptop mic ko physically mute rakhta hai aur STT ko apni hi AI voice wapas sunne se rokta hai; short "hello" jaise replies ke liye VAD endpointing 520ms (balanced) / 380ms (fast) hai.
6. Inbound IVR: caller keypad dabaye (Android in-call screen se) → DTMF server ko → IVR response SMS/webhook.

> **Eemanadar limitation:** Android normal app ko in-call SIM voice audio nahi deta. Isliye AI conversation loop waisa hi hai jaise viral videos mein: phone ke speaker par call rakho (ya 3.5mm TRRS cable se laptop audio in/out route karo), browser mic caller ki awaaz sunega, AI/TTS jawab phone ke mic/speaker tak pahunchega. **Plain USB data cable audio nahi le jata** — phone laptop ko USB audio device nahi dikhata; Android app bhi browser TTS ko call uplink mein inject nahi kar sakta. Working acoustic setup: **Phone audio route = Phone Speaker**, phone call par **Speaker ON** (Khan Sir's AI Academy = Default Phone App), phone ko laptop ke paas rakhein (laptop speaker → phone mic, phone speaker → laptop mic), Step 5 Input/Output **Default / System**. Server call dispatch par wired/USB/Bluetooth route ko tabhi use karta hai jab phone status me wo accessory report ho, warna **Phone Speaker** force hota hai. USB-C/3.5mm route sirf real audio accessory ke saath chalta hai. Full digital audio ke liye SIP/cloud telephony use karo. APK **1.2.2** requested route apply karta hai, wired/USB accessory na hone par speaker par fallback karta hai, default-dialer cancel hone par system Default apps settings kholta hai, aur SIM 2 call state bhi report karta hai.

> **Free natural TTS:** AI ka jawab server par Microsoft Edge Neural TTS se MP3 banta hai (`/api/tts`) — `hi-IN-SwaraNeural` (Hindi female), `hi-IN-MadhurNeural` (Hindi male), `en-IN-NeerjaNeural` / `en-IN-PrabhatNeural` (Indian English), aur US English voices. Koi API key, quota ya payment nahi. Voice dropdown se male/female select hota hai; Edge fail ho to browser TTS fallback chalta hai.
>
> **Groq Orpheus TTS (optional):** Groq ke `canopylabs/orpheus-*` models pehle Groq console par org-admin terms accept karne padte hain. Bina terms accept ke wo 400 `model_terms_required` dete hain, isliye default Edge Neural TTS hai.

---

## Quick start (local)

```bash
npm start          # http://localhost:3000
npm test           # simulated-device end-to-end tests
```

Browser kholo, **Admin token** bharo (server env mein `ADMIN_TOKEN` set hona chahiye), phir pairing banakar phone pair karo.

---

## Production — Coolify (Docker)

1. Coolify mein **Docker Compose** resource is Git repo se deploy karo.
2. Environment Variables set karo:
   - `ADMIN_TOKEN` — lamba random secret (dashboard login)
   - `GROQ_API_KEY` — free Groq API key; primary AI reply provider (recommended)
   - `GROQ_MODEL` — optional, default `openai/gpt-oss-120b` (falls back to `qwen/qwen3.8-27b`)
   - `GROQ_STT_MODEL` — optional, default `whisper-large-v3-turbo` (caller audio ke liye `/api/stt`)
   - `OPENROUTER_API_KEY` — optional fallback when Groq fails
   - `AI_MODEL` — optional OpenRouter fallback model, default `openai/gpt-4o-mini`
   - `PUBLIC_URL` — `https://calling.khansirai.cloud`
3. Domain `calling.khansirai.cloud` → container port `3000` (Traefik labels include hain).
4. Deploy. Data volume `dialbridge-data` (`/app/data`) preserve rehta hai — SQLite DB, uploaded queue audio `/app/data/uploads`.

---

## Android APK build (khud banao)

```bash
cd android-agent
# local.properties mein sdk.dir set karo (Android SDK path)
./gradlew.bat assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
# Server ke public/downloads/ folder mein copy karke naam khansai-bridge.apk rakhein
```

APK version **1.2.2** — Khan Sir's AI Academy logo + branding (launcher icon, adaptive icon, splash screen, in-app header, in-call header, notification):
- Pairing UI: Server URL + Room ID + Code → Connect → "Bridge Successful — Connected", phone status (battery/network/SIM/headset)
- Foreground polling service, auto restart on boot
- Dual-SIM SMS (`SmsManager` per subscription) + SIM slot call via `TelecomManager`
- Default Phone App (`InCallService`) + in-call screen: caller number, timer, keypad (DTMF → server), mute, speaker, hold, end call
- ColorOS/OPPO fallback: agar Default Phone App role dialog cancel ho jaye, app `Default apps > Phone app` settings kholta hai; role grant hone par `onResume` turant detect karke server ko report karta hai
- AI call audio fallback: default dialer role na hone par bhi AI call ke waqt `AudioManager` se speaker ON force karta hai (Speaker route), taaki caller ko AI voice sunayi degi
- Per-subscription `PhoneStateListener` (SIM 1 + SIM 2) with combined call-state polling fallback, so `calling → active → completed` reliably reaches the server; AI calls apply the dashboard `audioRoute` (Phone Speaker / wired-USB / Bluetooth) with speaker fallback when no accessory is connected
- Device status reporting (battery, network, SIM count, headset, dialer role) — `ACCESS_NETWORK_STATE` permission included
- Incoming call + SMS received events → server webhook

---

## Branding (Khan Sir's AI Academy / Khan Sir's AI Bridge)

- **Dashboard brand:** Khan Sir's AI Academy Bridge
- **Android app:** Khan Sir's AI Academy (AI Bridge)
- **Default server:** `https://calling.khansirai.cloud`
- **AI agent greet:** "Namaskar! Main Khan Sir's AI Academy ki AI assistant bol rahi hoon..."

---

## API

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Liveness |
| `POST /api/pairing` | Room + 6-digit pairing code |
| `POST /api/device/pair` | Phone pair `{roomId, pairingCode}` → device token |
| `GET /api/device/jobs` | Phone polls jobs (`x-room-id`, `x-device-token`) |
| `POST /api/device/result` | Phone job result / call status |
| `POST /api/device/event` | Phone events: `DEVICE_STATUS`, `DTMF`, `CALL_STATE`, `SMS_RECEIVED` |
| `POST /api/calls`, `/api/calls/end` | Single call start/end |
| `GET/POST /api/queue/bulk`, `/api/queue/state`, `DELETE /api/queue/:id` | Queue add/controls |
| `POST /api/sms`, `/api/sms/bulk`, `/api/sms/state` | SMS single/bulk/controls |
| `GET/POST /api/settings` | AI voice/persona/latency/models, queue audio+auto-cut, SMS delay, IVR, webhook URL |
| `POST /api/audio`, `GET /media/:file` | Queue audio upload (max 8 MB, base64) + range playback |
| `GET/POST/DELETE /api/keypad-responses` | Recorded keypad responses |
| `GET /api/ivr/events` | Recent IVR DTMF presses |
| `GET/POST/DELETE /api/keys` | Third-party API keys |
| `POST /api/webhook/test` | Send test webhook |
| `POST /api/ai/reply`, `/api/transcripts` | AI reply (Groq primary + OpenRouter failover) + transcripts |
| `POST /api/tts`, `GET /api/tts/voices` | Free natural Edge Neural TTS MP3 (Hindi/Hinglish/Indian English) + voice list |
| `GET /api/status`, `/api/calls`, `/api/queue`, `/api/sms` | Dashboard data |

### REST API v1 (Bearer key, 60 req/min per IP)

| Endpoint | Description |
|----------|-------------|
| `GET /api/v1/status` | Device online + queue/SMS state + AI mode |
| `POST /api/v1/calls` | `{number, simSlot?, aiMode?}` |
| `POST /api/v1/calls/end` | `{callId?}` |
| `POST /api/v1/sms/send` | `{number\|numbers\|numbersText, message, simSlot?}` max 100 numbers/request |

`ADMIN_TOKEN` set hone par dashboard APIs `x-admin-token` header maangte hain.

---

## Compliance

Sirf un numbers pe call/SMS karein jinki consent ho. DND scrub karein aur TRAI / local telemarketing rules ka palan karein. Use ki zimmedari aapki hai.

---

## License

MIT — fork karein, reuse karein, apna version banayein.
