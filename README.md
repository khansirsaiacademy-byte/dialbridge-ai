# Khan Sir's AI Academy — Khan Sir's AI Bridge

Khan Sir's AI Academy branding wala open-source **bulk SIM calling dashboard + Android agent + AI voice assistant bridge**. Aapki Academy ke liye apna bridge calling system: phone ki SIM se bulk calls, web dashboard se queue manage karein, aur AI agent (OpenRouter) caller se baat kare.

> Production instance: https://calling.khansirai.cloud  
> Software: **Khan Sir's AI Bridge**  
> Android App: **Khan Sir AI Bridge**

---

## Kya hai ismein

| Module | Kaam |
|--------|------|
| **Web Dashboard** (Node.js + SQLite) | Numbers ki bulk list, call log, SMS, AI voice agent settings, pairing |
| **Android Agent APK** | Phone ki SIM se call/SMS lagana, server se pairing, background polling |
| **AI Voice Agent** | OpenRouter (GPT-4o-mini) se automatic AI reply, browser TTS se awaaz |
| **Coolify / Docker** | Production deploy par `calling.khansirai.cloud` domain |

> Software ka naam: **Khan Sir's AI Bridge** (DialBridge ki jagah Bridge branding)

---

## Kaise kaam karta hai

```
Browser Dashboard ──HTTP──► Server (Node, this repo) ──polling jobs──► Android Agent (APK)
        ▲                          SQLite DB                    │ SIM call / SMS
        └── OpenRouter LLM  ◄──────┘                           ▼
                                                   Your SIM network
```

1. Dashboard par **Create pairing code** dabao → Room ID + 6-digit code milega.
2. Phone mein **Khan Sir AI Bridge** APK install karo, Server URL + Room ID + code daal ke **Pair & Start** dabao.
3. Dashboard se number daal ke **Call via SIM** dabao → phone ki SIM se call jayegi.
4. Bulk queue mein kai numbers paste karo, ek-ek karke calls jayengi.
5. AI Voice Agent tab mein caller ki baat type/mic se bolo → AI jawab banayega aur TTS se bolega.

> **Eemanadar limitation:** Android normal app ko in-call SIM voice audio nahi deta. Isliye AI conversation loop waisa hi hai jaise viral videos mein: phone ke speaker par call rakho, browser mic caller ki awaaz sunega, AI/TTS jawab phone ke paas sunaega. Full digital audio ke liye SIP/cloud telephony use karo.

---

## Quick start (local)

```bash
npm start          # http://localhost:3000
npm test           # simulated-device end-to-end test
```

Browser kholo, **Admin token** bharo (server env mein `ADMIN_TOKEN` set hona chahiye), phir pairing banakar phone pair karo.

---

## Production — Coolify (Docker)

1. Coolify mein naya **Docker Compose** resource banao is Git repo se.
2. Environment Variables set karo:
   - `ADMIN_TOKEN` — lamba random secret (dashboard login)
   - `OPENROUTER_API_KEY` — optional; automatic AI reply on
   - `AI_MODEL` — optional, default `openai/gpt-4o-mini`
   - `PUBLIC_URL` — `https://calling.khansirai.cloud`
3. Domain `calling.khansirai.cloud` → container port `3000` jodo (Traefik labels include hain; DNS `calling` A-record Coolify server IP pe point karein).
4. Deploy. Domain kholo, pairing code banao, APK install karo, phone pair karo, **battery optimization OFF** karo (Vivo/Oppo background app maarte hain).

---

## Android APK build (khoi khud)

```bash
cd android-agent
# local.properties mein sdk.dir set karo (Android SDK path)
./gradlew assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
# Server ke /downloads/ folder mein copy karke naam khansai-bridge.apk rakhein
```

APK server ke `public/downloads/` folder mein daal kar naam `khansai-bridge.apk` rakhein taaki dashboard se download link kaam kare.

---

## Branding (Khan Sir's AI Academy / Khan Sir's AI Bridge)

- **Dashboard brand:** Khan Sir's AI Academy Bridge
- **Android app:** Khan Sir AI Bridge
- **Default server:** `https://calling.khansirai.cloud`
- **AI agent greet:** "Namaskar! Main Khan Sir's AI Bridge ki AI assistant bol rahi hoon..."
- **System prompt:** AI academy ki baat (courses, admission, fees) karta hai

Sabhi strings `public/index.html`, `public/app.js`, `android-agent/app/src/main/res/values/strings.xml` aur Java source mein change karke apni Academy ke hisaab se badle ja sakte hain.

---

## API

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Liveness |
| `POST /api/pairing` | Room + 6-digit pairing code banao |
| `POST /api/device/pair` | Phone pair kare `{roomId, pairingCode}` → device token |
| `GET /api/device/jobs` | Phone polls jobs (`x-room-id`, `x-device-token`) |
| `POST /api/device/result` | Phone job result/call status bhejta hai |
| `POST /api/calls` | Single call start `{roomId, number, simSlot}` |
| `POST /api/calls/end` | Call end karo |
| `POST /api/queue/bulk` | Bulk numbers add karo (`number, naam` per line) |
| `POST /api/sms` | SMS via phone SIM |
| `POST /api/ai/reply` | AI reply for transcript (OpenRouter ya manual fallback) |
| `GET /api/status`, `/api/calls`, `/api/queue`, `/api/sms`, `/api/transcripts` | Dashboard data |

`ADMIN_TOKEN` set hone par dashboard APIs `x-admin-token` header maangte hain.

---

## Compliance

Sirf un numbers pe call/SMS karein jinki consent ho. DND scrub karein aur TRAI / local telemarketing rules ka palan karein. Use ki zimmedari aapki hai.

---

## License

MIT — fork karein, reuse karein, apna version banayein.
