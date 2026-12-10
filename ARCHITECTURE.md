# Smart Greenhouse (ETanim): System Architecture

This document describes the architecture as it is implemented in the code on branch `deploy-readiness` (checked 2026-12-03). Every claim cites a file, a function and line numbers where possible. Where something is not in the code, the text says **Not implemented**.

Paths are relative to the repository root. `uplink.cpp` means `firmware/SmartGreenhouse/uplink.cpp`.

## 1. Summary

The system follows the IoT layered architecture. Inside each part it uses a different pattern. An **ESP32 firmware** (C++, Arduino core) reads three sensors in a non-blocking super-loop on CPU core 1. A separate FreeRTOS "uplink" task on core 0 publishes one JSON reading every 10 s over **MQTT with TLS (port 8883)** to a cloud broker, **EMQX Serverless**. When MQTT is unavailable it falls back to **HTTPS `POST /api/readings`** every 30 s. A **Node.js/TypeScript backend** (Express 5, mqtt.js, Socket.IO, Prisma, PostgreSQL) runs on Render. It subscribes to the broker and runs both transports through one ingest pipeline: it validates the reading with Zod, updates device presence, stores at most one reading per 30 s in **Neon PostgreSQL**, and checks alert thresholds. It then pushes the reading to apps over **Socket.IO (WebSocket)**, sends **Expo push notifications** (FCM) and sends **SMS** (textbee or Semaphore) with a cooldown and a daily cap. A **React Native (Expo) app** for Android and the web shows the data. It talks only to the backend, over REST plus Socket.IO, and it also polls every 10 s as a fallback. It never talks to the broker or the ESP32. Commands (only soil calibration) travel in the other direction: app REST → backend → MQTT command topic, or a queue that the HTTPS response delivers → ESP32.

## 2. Repository map and per-folder overview

| Folder | What it is | Language / framework | Key dependencies (source) |
|---|---|---|---|
| `firmware/` | ESP32 sketch `SmartGreenhouse/` + single-sensor `bringup/` tests | C++ (Arduino core for ESP32 2.0.17, FreeRTOS) | DHT sensor library 1.4.7, Adafruit Unified Sensor 1.1.15, BH1750 1.3.0, ArduinoJson 7.4.3, PubSubClient 2.8, plus WiFi / WiFiClientSecure / HTTPClient / Preferences from the core (`SmartGreenhouse.ino` lines 12–18; `platformio.ini` `lib_deps`) |
| `backend/` | API server, MQTT subscriber, rules engine, SMS/push sender, dev simulator | TypeScript on Node ≥ 22.13 (ES modules) | express 5, mqtt 5 (mqtt.js), socket.io 4, @prisma/client 7 + @prisma/adapter-pg, zod 4, cors, expo-server-sdk 8 (`backend/package.json`) |
| `mobile/` | The only dashboard: Android app (EAS APK) + web build (Vercel) | TypeScript, React Native 0.88, Expo SDK 58, Expo Router | @tanstack/react-query 5 (+ AsyncStorage persister), zustand 5, socket.io-client 4, zod 4, expo-notifications, @react-native-async-storage/async-storage, @react-native-community/netinfo, react-native-svg (`mobile/package.json`) |
| `docs/` | API contract (single source of truth), firmware guide, EMQX/push/SMS setup, Postman collection, UI references | Markdown / JSON | none |
| `render.yaml` | Render Blueprint for the backend (free plan, Singapore) | YAML | none |

### Summary table

| Folder | Pattern | Layers / modules | Key files | IoT layer |
|---|---|---|---|---|
| `firmware/SmartGreenhouse` | Super-loop (core 1) + one FreeRTOS task (core 0); producer–consumer through a shared snapshot and a command queue | sensors → shared (snapshot, queue) → uplink (Wi-Fi, MQTT, HTTPS); commands; settings (NVS); console | `main.cpp`, `sensors.cpp`, `shared.cpp`, `uplink.cpp`, `commands.cpp`, `settings.cpp`, `config.h` | Perception + Network |
| `backend/` | Layered + event-driven, wired in one composition root (factory functions, manual dependency injection); MQTT pub/sub client; REST client-server | transport adapters (`http/routes`, `mqtt/bridge`, `realtime/socket`) → pipeline (`ingest`, `rules`, `sms`, `push`, `ingest/commands`) → services (Prisma data access) → PostgreSQL; background jobs | `src/index.ts`, `src/ingest/ingest.ts`, `src/mqtt/*.ts`, `src/realtime/socket.ts`, `src/rules/*.ts`, `src/sms/notifier.ts`, `src/services/*.ts`, `prisma/schema.prisma` | Middleware / Processing (+ part of Application: alerts) |
| `mobile/` | Component-based UI + feature-based folders; file-based routing; server state (TanStack Query) separated from client state (Zustand); hooks act as view-models (MVVM-like, not strict) | `app/` routes → `src/features/*` (screens' sections + hooks) → `src/components/ui|greenhouse` → `src/services` (api, realtime, notifications) → `src/store` | `app/_layout.tsx`, `src/services/realtime/socket.ts`, `RealtimeBridge.tsx`, `src/features/dashboard/queries.ts`, `src/store/liveStore.ts`, `src/services/api/client.ts` | Application |
| EMQX Serverless (not in repo) | Publish/subscribe message broker | n/a | configured by `docs/setup-emqx.md` | Network / Middleware |
| `docs/` | Documentation only | n/a | `docs/api-contract.md` | n/a |

## 3. Architecture inside each folder

### 3.1 Firmware (`firmware/SmartGreenhouse`)

**Pattern: super-loop + one background RTOS task (dual-core producer–consumer).**

Evidence:
- `main.cpp` `loop()` (lines 87–100) is a classic super-loop. It calls `sensors::update`, drains the command queue, publishes a snapshot, updates the LED and polls the serial console, and then yields one RTOS tick (`vTaskDelay(1)`). The file header (lines 3–6) states "Every job in loop() runs on its own millis() timer; nothing in it waits."
- `uplink.cpp` `begin()` (line 425) starts a FreeRTOS task pinned to **core 0** with `xTaskCreatePinnedToCore(task, "uplink", 20480, …, 0)`. All network I/O runs there, so a slow TLS handshake never blocks the sensors.
- The two sides share data only through `shared.cpp`: a mutex-protected `Snapshot` (`setSnapshot` / `snapshot`, lines 15–26), a FreeRTOS queue of 8 commands (`xQueueCreate(8, …)`, line 13) and an atomic "send a reading now" flag (`requestReading`, line 31).

The pattern is only partly layered. There is no hardware abstraction layer of its own: `sensors.cpp` calls the Adafruit/BH1750 libraries directly.

| Module | Responsibility |
|---|---|
| `config.h` | All pins, intervals, topic templates, MQTT keep-alive and retry limits, defaults |
| `sensors.cpp` | Non-blocking reads, each on its own timer: DHT22 every 2.5 s (`readDht`, line 56), BH1750 every 1 s (`readLight`), soil ADC every 62 ms averaged over 16 samples (`readSoil`, line 105); plausibility checks and error flags; `soilPercent` (line 154) converts mV to % with the dry/wet calibration |
| `shared.cpp/.h` | Thread-safe snapshot, command queue, reading-request flag (see above) |
| `uplink.cpp` | Wi-Fi join/rejoin, NTP, MQTT connect/publish/subscribe, HTTPS fallback, keep-awake ping, LED state |
| `commands.cpp` | `parse()` (line 48) validates a command JSON (ignores unknown types and commands older than 150 s); `apply()` (line 75) runs it on the control loop and requests a reading, which serves as the acknowledgement |
| `settings.cpp` | Device id and soil calibration in **NVS flash** through `Preferences` (`begin`, line 40) |
| `console.cpp` | Serial commands: `status`, `watch`, `cal dry/wet`, `id`, `factory`, … |
| `secrets.h` (git-ignored; template `secrets.example.h`) | Wi-Fi, MQTT host/port/login, server URL, device key: compile-time constants |

**Entry point and startup** (`main.cpp` `setup()`, lines 69–85): `Serial.begin(115200)` → `settings::begin()` (load NVS) → `shared::begin()` (create queue) → `sensors::begin()` (DHT, I²C on 21/22, ADC) → `uplink::begin()` (start the core-0 task, which then joins Wi-Fi, starts SNTP, connects MQTT and sends the first reading at once) → `console::begin()`. `SmartGreenhouse.ino` is intentionally empty apart from comments (Arduino IDE needs it).

**State storage:** RAM (latest `Readings` in `sensors.cpp`, `Snapshot` in `shared.cpp`); NVS flash (device id `devId`, `soilDry`, `soilWet`); compile-time secrets. There is no on-device buffering of readings: a reading that cannot be sent is not stored for later (**Not implemented**).

### 3.2 Backend (`backend/src`)

**Pattern: layered architecture with event-driven processing, assembled in one composition root.**

Evidence:
- `src/index.ts` is the composition root. It creates every component with a factory (`createRealtime`, `connectMqtt`, `createCommandRouter`, `createPushSender`, `createSmsNotifier`, `createRulesEngine`, `createIngest`, `createMqttBridge`, `createApp`, lines 40–131) and passes dependencies in explicitly. There is no DI framework.
- Transport adapters stay thin and all feed one pipeline. The REST route `POST /api/readings` (`http/routes/readings.ts`) and the MQTT bridge (`mqtt/bridge.ts` `handleTelemetry`, line 74) both call `ingest.ingestReading(…, 'https' | 'mqtt')`.
- Event-driven parts: `mqtt.on('message')` (`index.ts` line 109); callbacks from the rules engine (`onAlert` → push, `onSmsCandidate` → SMS, `index.ts` lines 87–96); Socket.IO broadcasts; timers (presence sweeper every 2 s, SMS sweeper every 30 s, retention daily).

It is **not MVC**: there are no controller classes or views. Express route handlers act as controllers and call the service functions directly.

| Layer | Folder / files | Responsibility |
|---|---|---|
| Config | `config/env.ts` | Validates every environment variable with Zod at start (exits on error) |
| Transport: HTTP | `http/app.ts`, `http/routes/*.ts`, `http/auth.ts`, `http/cors.ts`, `http/errors.ts` | Express app, routes, `X-Device-Key` / `X-Admin-Key` checks (constant-time compare, `auth.ts` `keysMatch`), CORS, JSON errors |
| Transport: MQTT | `mqtt/client.ts`, `mqtt/topics.ts`, `mqtt/bridge.ts`, `mqtt/commands.ts` | Broker connection + reconnect, topic parsing, inbound telemetry/status → ingest, outbound commands |
| Transport: WebSocket | `realtime/socket.ts` | Socket.IO server; broadcasts `telemetry`, `device:status`, `alert` |
| Domain | `domain/schemas.ts`, `domain/dto.ts` | Zod schemas (reading body, commands, queries), DB row → API DTO mapping |
| Application pipeline | `ingest/ingest.ts`, `ingest/commands.ts`, `rules/engine.ts`, `rules/thresholdRule.ts`, `sms/*`, `push/sender.ts` | Per-device serialized ingest, command routing, threshold rules (pure function), SMS and push delivery |
| Services / data access | `services/*.ts`, `db.ts` | Prisma queries (devices, readings, alerts, thresholds, history, heatmap, notifications); presence sweeper; retention job |
| Persistence | `prisma/schema.prisma`, `prisma/migrations/` | PostgreSQL tables `Device`, `Reading`, `Thresholds`, `Alert`, `PushToken`, `NotificationSettings`, `SmsAlert` |
| Dev only | `dev/*`, `scripts/simulator.ts`, `scripts/watch-socket.ts`, `scripts/seed-history.ts`, `scripts/sms-check.ts` | Simulator that acts as the ESP32; demo scenarios (`/api/dev`, only if `DEV_TOOLS=true`) |

**Entry point and startup** (`src/index.ts`): load and validate `.env` (`config/env.ts`) → create the Socket.IO wrapper (line 40) → connect to MQTT if `MQTT_URL` is set (line 42) → create the command router, push sender, SMS notifier, dev tools, rules engine and ingest (lines 47–104) → create the MQTT bridge and hook `mqtt.on('message')` (lines 106–112) → create the HTTP server with the Express app (line 114) → attach Socket.IO to the same server (line 131) → start the retention job, the SMS sweeper and the presence sweeper (lines 133–147) → `server.listen(PORT, '0.0.0.0')` (line 149). `SIGINT`/`SIGTERM` trigger a graceful shutdown (lines 157–176). In production, `npm run build` compiles to `dist/` and Render runs `node dist/index.js` (`render.yaml`).

**State storage:**
- **PostgreSQL** (Neon in production, local PostgreSQL 18 in development) through Prisma: all devices, stored readings, thresholds, alerts, push tokens, notification settings and the SMS log (`prisma/schema.prisma`).
- **In memory** (lost on restart): pending commands (`ingest/commands.ts` `createPendingCommands`, line 27, TTL 120 s); the last transport per device; the newest live reading and the last-stored time per device (`ingest/ingest.ts` lines 78–84); the rules engine's per-metric state (`rules/engine.ts` line 75, rebuilt from the `Alert` table after a restart, `loadState` line 87); Last Will timers (`mqtt/bridge.ts`).

### 3.3 Mobile app (`mobile/`)

**Pattern: component-based UI with feature-based folders, file-based routing, and a strict split between server state and client state.**

Evidence:
- `app/` holds routes only (Expo Router): `app/_layout.tsx`, `app/(tabs)/index.tsx` (Home), `history.tsx`, `alerts.tsx`, `control.tsx`, `settings.tsx`, `app/sensor/[metric].tsx`.
- `src/features/<feature>/` groups each feature's UI sections and hooks (`dashboard/`, `history/`, `alerts/`, `control/`, `settings/`, `notifications/`, `sms/`).
- `src/components/ui/` holds reusable primitives (Button, Card, charts drawn with SVG); `src/components/greenhouse/` holds domain components (SensorCard, ConnectionBanner, …).
- **Server state** lives in TanStack Query: `src/features/*/queries.ts`, with `src/services/queryClient.ts` persisting it to AsyncStorage. **Client/live state** lives in Zustand: `src/store/liveStore.ts`, `settingsStore.ts`, `recentStore.ts`, `networkStore.ts`, `notificationStore.ts`, `demoStore.ts`.
- **Services layer**: `src/services/api/` (fetch wrapper + Zod validation of every response, `client.ts` `apiRequest` line 33; typed endpoints in `endpoints.ts`), `src/services/realtime/` (Socket.IO), `src/services/notifications/` (Expo push registration).

This is **MVVM-like but not strict MVVM**. Custom hooks such as `useLatestQuery` (`queries.ts` line 49), `useConnectionState` (`useConnectionState.ts` line 15) and `useCalibrateSoil` act as view-models, but there are no formal ViewModel classes. Three "bridge" components render nothing and only run side effects: `RealtimeBridge`, `LivePoller`, `NotificationsBridge` (mounted in `app/_layout.tsx` lines 97–99).

**Entry point and startup:** Expo Router loads `app/_layout.tsx`. At module load it runs `configureForegroundPresentation()` and `startNetworkMonitoring()` (lines 41–42). `RootLayout` then loads fonts and mounts `PersistQueryClientProvider`, which restores the saved query cache from AsyncStorage. Next come `RealtimeBridge` (opens the socket), `LivePoller` (starts the 10 s poll), `NotificationsBridge` (push token) and the tab navigator. The backend URL comes from `EXPO_PUBLIC_API_URL`, which is inlined at build time (`src/constants/config.ts` line 18).

**State storage:** AsyncStorage on the phone (or browser storage on web): the TanStack Query cache under key `query-cache` (devices, latest, thresholds, alerts, notification settings; max age 7 days, `queryClient.ts`) and the Zustand stores `live`, `settings` and `notifications` (`liveStore.ts` line 125 etc.). Memory only: `recentStore` (30-minute buffer of readings for live charts), socket and poll status.

### 3.4 Docs (`docs/`)

There is no code here. `docs/api-contract.md` is declared the single source of truth for REST, Socket.IO, MQTT topics, alert rules, push and SMS. `docs/setup-emqx.md` configures the broker, including logins and authorization rules.

## 4. Whole-system diagram

```mermaid
flowchart TB
  subgraph Greenhouse
    S1[DHT22 GPIO27]
    S2[BH1750 I2C 0x23]
    S3[Soil sensor ADC GPIO34]
    ESP[ESP32 firmware]
    S1 --> ESP
    S2 --> ESP
    S3 --> ESP
  end
  BROKER[(EMQX Serverless broker)]
  subgraph Render[Render free web service]
    API[Node.js backend: Express + mqtt.js + Socket.IO]
  end
  DB[(Neon PostgreSQL)]
  APP[React Native app: Android APK + web on Vercel]
  EXPO[Expo Push Service then FCM]
  SMS[textbee phone or Semaphore]
  OWNER[Owner phone]
  ESP -- "MQTT over TLS 8883: telemetry QoS 0, status retained + Last Will" --> BROKER
  BROKER -- "MQTT over TLS 8883: command QoS 1" --> ESP
  BROKER <-- "MQTT over TLS 8883: subscribe telemetry and status, publish command" --> API
  ESP -. "HTTPS 443 fallback: POST /api/readings every 30 s; GET /health every 10 min" .-> API
  API -- "PostgreSQL over TLS 5432 via Prisma" --> DB
  APP -- "HTTPS REST 443 + 10 s poll" --> API
  API -- "Socket.IO over WSS 443: telemetry, device:status, alert" --> APP
  API -- "HTTPS: push" --> EXPO
  EXPO -- "FCM push" --> APP
  API -- "HTTPS API" --> SMS
  SMS -- "SMS" --> OWNER
```

Ports: 8883 comes from `secrets.example.h` line 15 and `docs/setup-emqx.md`. 443 is the HTTPS default of the `https://…onrender.com` URLs (`mobile/eas.json`, `secrets.example.h`); inside Render the process listens on `PORT` (4000 locally, `config/env.ts`). 5432 is the PostgreSQL default; the actual Neon host and port are in the git-ignored `DATABASE_URL`.

## 5. One sensor reading, end to end

| # | Hop | File and function |
|---|---|---|
| 1 | The DHT22, BH1750 and soil ADC are read on their own timers | `sensors.cpp` `update()` (line 146) → `readDht` (56), `readLight`, `readSoil` (105); called from `main.cpp` `loop()` (line 89) |
| 2 | The latest values plus soil % become a snapshot | `main.cpp` `publishSnapshot()` (line 48) → `sensors::soilPercent` → `shared::setSnapshot` |
| 3 | Every 10 s the uplink task builds the JSON | `uplink.cpp` `task()` loop (line 398) → `sendReading()` (337) → `publishReading()` (229) → `buildReading()` (102) |
| 4 | Publish to `greenhouse/gh-01/telemetry`, QoS 0, not retained | `uplink.cpp` line 236 `mqtt.publish(topicTelemetry, buf, n, false)` |
| 4b | If MQTT is down or the publish fails: the same JSON over HTTPS | `uplink.cpp` `postReading()` (275) → `POST {SERVER_URL}/api/readings` with `X-Device-Key` |
| 5 | The broker (EMQX) forwards it to the subscriber `greenhouse/+/telemetry` | broker; backend subscription in `mqtt/client.ts` line 101 |
| 6 | The backend receives it | `index.ts` line 109 `mqtt.on('message', …)` → `bridge.handleMessage` (`mqtt/bridge.ts` line 135) → `parseTopic` (`mqtt/topics.ts` line 17) → `handleTelemetry` (bridge line 74) |
| 7 | Validation | `ReadingBodySchema.safeParse` (`domain/schemas.ts`); readings over 16 kB, invalid ones and readings naming another device id are dropped (bridge lines 75–86, 141) |
| 8 | Ingest (serialized per device) | `ingest/ingest.ts` `ingestReading()` (line 118): `setPresence` (125) marks the device online and updates rssi, uptime, calibration and transport; `shouldStore` (110) decides whether to store |
| 9 | Storage (at most one row per ~30 s per device) | `services/readings.ts` `saveReading` (line 28) → Prisma → table `Reading` |
| 10 | Live push to apps | `ingest.ts` line 164 `realtime.emitTelemetry(reading)` → `realtime/socket.ts` line 50 `io.emit('telemetry', …)` |
| 11 | Alert rules | `ingest.ts` line 169 `rules.evaluateReading` → `rules/engine.ts` line 113 → `thresholdRule.ts` `evaluateMetric` (108) |
| 12 | The app receives the event | `mobile/src/services/realtime/socket.ts` line 83 `on(s, 'telemetry', …)` → Zod check → `useLiveStore.setReading` (`liveStore.ts` line 110) + `useRecentStore.append` |
| 13 | UI re-renders | components subscribed to `useLiveStore` (e.g. `src/features/dashboard/LiveConditions.tsx`, `SensorCard`) |
| 13b | Fallback without a socket | `LivePoller` → `useLatestQuery` (`queries.ts` line 49) polls `GET /api/devices/:id/latest` every 10 s (line 71) and writes to the same store |

```mermaid
sequenceDiagram
  participant SEN as Sensors
  participant CTRL as ESP32 loop (core 1)
  participant UP as ESP32 uplink task (core 0)
  participant BR as EMQX broker
  participant BE as Backend (bridge + ingest)
  participant DB as PostgreSQL
  participant RU as Rules / SMS / Push
  participant APP as Mobile app
  SEN->>CTRL: sensors::update() (DHT 2.5 s, light 1 s, soil 62 ms)
  CTRL->>UP: shared::setSnapshot()
  UP->>UP: every 10 s: buildReading() to JSON
  UP->>BR: PUBLISH greenhouse/gh-01/telemetry (QoS 0, TLS 8883)
  Note over UP,BE: if MQTT is down: POST /api/readings over HTTPS every 30 s
  BR->>BE: deliver to subscriber greenhouse/+/telemetry
  BE->>BE: handleTelemetry(): Zod validation
  BE->>DB: setPresence(), then saveReading() at most every 30 s
  BE->>APP: Socket.IO emit "telemetry" (and "device:status" if changed)
  BE->>RU: evaluateReading() against thresholds
  RU->>DB: insert Alert (if a limit is crossed)
  RU->>APP: Socket.IO emit "alert", plus Expo push via FCM
  RU->>RU: SMS candidate: cooldown + daily cap check, then textbee/Semaphore
  APP->>BE: every 10 s GET /api/devices/gh-01/latest (fallback poll)
```

## 6. Alerts, push notifications and SMS

- **Where the threshold check happens:** the backend, never the ESP32. `rules/engine.ts` `evaluateReading` (line 113) loads the device's limits (`services/thresholds.ts` `getThresholds`; defaults in `prisma/schema.prisma`: air 15–35 °C, humidity 40–85 %, soil 30–80 %, lux none) and calls the pure function `thresholdRule.ts` `evaluateMetric` (line 108) for `airTemp`, `humidity`, `soilMoisture` and `lux`.
- **Severity, deadband and episodes:** a reading beyond a limit starts an *episode*. It is "critical" when it is beyond the limit by a margin (`METRIC_TUNING`, line 59: e.g. 3 °C, 10 % humidity), otherwise "warning". An episode ends only when the value returns inside the limit by a deadband (e.g. 0.5 °C), which prevents flapping alerts.
- **In-app alert cooldown:** a new breach alert for the same metric is suppressed for `ALERT_COOLDOWN_MINUTES` (default 30) unless the severity rises (`thresholdRule.ts` lines 143–151).
- **Offline/online alerts:** the presence sweeper (`services/presence.ts`, every 2 s) marks a device offline after 3 missed intervals + 2 s (`services/devices.ts` `offlineAfterMs`, line 146). The MQTT Last Will can mark it offline earlier (section 7.8).
- **Push:** `rules/engine.ts` `raise()` (line 77) stores the alert, emits Socket.IO `alert` and calls `onAlert` → `push/sender.ts` `notifyAlert` (line 192). That function filters by the minimum severity setting (`shouldPush`, line 74) and sends through the Expo Push Service (`expo-server-sdk`) on the Android channel `greenhouse-alerts`.
- **SMS:** the engine reports each limit crossing or recovery as an `SmsCandidate` (`engine.ts` lines 136–150) → `sms/notifier.ts` `handleCandidate` (line 191). The sender is `sms/textbee.ts` (default) or the Semaphore provider in `sms/provider.ts`, selected by `SMS_PROVIDER`.
- **SMS cooldown: implemented.** `notifier.ts` lines 219–231: if the same device, sensor and condition (HIGH/LOW) was texted less than `ALERT_COOLDOWN_MINUTES` (default 30) ago, the attempt is recorded as `skipped_cooldown` and nothing is sent. Further limits: `SMS_DAILY_CAP` (default 10 real SMS per rolling 24 h, line 165, recorded as `skipped_daily_cap`); "back to normal" is sent only if the HIGH/LOW was texted within 48 h; offline/online SMS come from a 30 s sweep (`sms/sweeper.ts`) with a 15-minute retry gap; test SMS are limited to 5 per hour; `SMS_DRY_RUN=true` (the default) records attempts but never calls the provider. Every attempt is logged in the `SmsAlert` table with masked phone numbers.

## 7. MQTT

### 7.1 Role of MQTT

*Concept:* MQTT is a lightweight publish/subscribe protocol. Clients never talk to each other directly. They publish messages to named *topics* on a *broker*, and the broker forwards each message to every client subscribed to that topic. The headers are tiny, one long-lived TCP connection is reused, and keep-alive plus Last Will make it tolerant of unstable links.

*In this project:* MQTT is the **main uplink** from the ESP32 (every 10 s) and the **fast downlink** for commands (`config.h` lines 21–27; `uplink.h` header). It suits the ESP32 because one persistent TLS connection is cheaper than a full HTTPS request every 10 s. The code says the HTTPS fallback runs only every 30 s for exactly this reason: "a full TLS request each" (`config.h` line 22). The broker also decouples the device from the backend: the device does not need to know the backend's address for MQTT. When Wi-Fi drops, the firmware reconnects with backoff and uses HTTPS in the meantime (section 7.9).

### 7.2 Libraries

| Side | Library | Evidence |
|---|---|---|
| ESP32 | **PubSubClient 2.8** (knolleary) over `WiFiClientSecure` | `uplink.cpp` lines 5, 143–145 |
| Backend | **mqtt.js 5** (`mqtt` npm) | `backend/package.json`; `mqtt/client.ts` line 2 `connect` |
| Simulator (dev) | mqtt.js 5 | `backend/scripts/simulator.ts` line 200 |
| Embedded broker (Aedes, Mosquitto) | **Not implemented**: the project uses a hosted broker | n/a |

### 7.3 Broker

- **Which:** **EMQX Serverless** (a managed cloud broker, free tier) (`docs/setup-emqx.md` line 3; `secrets.example.h` lines 11–14; `config/env.ts` `MQTT_URL` doc comment, line 96).
- **Where it runs:** in EMQX's cloud. The example address is `xxxxxxxx.ala.asia-southeast1.emqxsl.com` (`secrets.example.h` line 14). The project does not start it: it is created and started in the EMQX console (`docs/setup-emqx.md` steps 1–3).
- **Host and port:** **8883, MQTT over TLS**. The ESP32 uses `MQTT_HOST` / `MQTT_PORT 8883` (`secrets.example.h` lines 14–15); the backend uses `MQTT_URL=mqtts://<address>:8883` (`.env.example`; `render.yaml`). EMQX Serverless has no plain 1883 port (`docs/setup-emqx.md` line 21). The firmware only uses plain TCP if `MQTT_PORT` is 1883 ("a local test broker only", `uplink.cpp` line 141).

### 7.4 Topics

| Topic | Publisher | Subscriber | QoS | Retained | Payload example |
|---|---|---|---|---|---|
| `greenhouse/gh-01/telemetry` | ESP32 (`uplink.cpp` line 236); simulator | Backend via the wildcard `greenhouse/+/telemetry` (`mqtt/topics.ts` line 13) | Published at **0** (PubSubClient); backend subscribes at 1, so it is delivered at 0 | No | `{"deviceId":"gh-01","temperature":28.4,"humidity":71.2,"soilMoisture":46.3,"lux":12850.0,"soilRaw":1952,"rssi":-61,"intervalSec":10,"uptimeSec":3621,"soilDryMv":2600,"soilWetMv":1200,"ts":1796279712345}` |
| `greenhouse/gh-01/status` | ESP32: `"online"` after connecting (`uplink.cpp` line 191); the **broker** publishes the Last Will `"offline"` (registered at line 186) | Backend via `greenhouse/+/status` | `online` published at 0; Last Will at **1** | **Yes** (both) | `online` / `offline` (plain text) |
| `greenhouse/gh-01/command` | Backend (`mqtt/commands.ts` line 32) | ESP32 (`uplink.cpp` line 192); simulator | **1** on both sides | **No** (on purpose: an offline device must not receive an old command, `mqtt/commands.ts` comment line 17) | `{"id":"5f0c…","type":"calibrateSoil","point":"dry","issuedAt":"2026-12-03T05:15:00.000Z"}` |

Wildcards: only `+` (single level), used by the backend (`SUBSCRIPTIONS = ['greenhouse/+/telemetry', 'greenhouse/+/status']`, `mqtt/topics.ts` line 13). `#` is not used in code. It appears only in the recommended EMQX "deny everything else" rule (`docs/setup-emqx.md` line 49).

Note: `CLAUDE.md` mentions a dev-only topic `greenhouse/{deviceId}/sim`. **No code uses such a topic.** Simulator scenarios travel as a `simulate` command on the normal command topic (`dev/devTools.ts` `simulate`, line 52; the real firmware ignores this command type, `commands.cpp` lines 66–70).

### 7.5 Payload

The payload is UTF-8 JSON built by `uplink.cpp` `buildReading()` (line 102). Failed sensors are sent as `null`, not as a fake number. `ts` (epoch ms) is sent only after NTP has set the clock. `errors` is present only when a sensor fails (`"dht"`, `"bh1750"`, `"soil"`, `"soil_cal"`). The MQTT payload and the HTTPS body are identical, and the backend validates both with `ReadingBodySchema` (`domain/schemas.ts`). That schema rejects out-of-range values (e.g. temperature outside −40…80 °C) and accepts `temperature` or `airTemp`. The example in the topic table uses exactly the keys `buildReading` writes, with illustrative values.

### 7.6 Publish interval

The ESP32 publishes **every 10 s over MQTT** (`config.h` line 21 `MQTT_READING_INTERVAL_MS = 10000`) and posts **every 30 s over HTTPS** (`config.h` line 22). When a reading fails it retries after 10 s (`RETRY_AFTER_FAILURE_MS`). After a calibration it sends an extra reading at once (`commands.cpp` line 82 → `shared::requestReading`; at most one per second, `uplink.cpp` line 407). The backend stores at most one reading per `READINGS_STORE_INTERVAL_SEC` (default 30, `config/env.ts` line 131; `ingest.ts` `shouldStore`), and every reading still goes live.

### 7.7 QoS

*Concept:* QoS 0 = "at most once" (fire and forget). QoS 1 = "at least once" (acknowledged, may duplicate). QoS 2 = "exactly once" (four-step handshake). A subscriber receives at the lower of the publish QoS and its subscription QoS.

*In this project:*
- Telemetry is published at **QoS 0** (`uplink.cpp` lines 228–236; the comment says it is "PubSubClient's only option" for publishing). A reading lost while the connection breaks is not re-sent. The next one comes 10 s later.
- The backend subscribes at **QoS 1** (`mqtt/client.ts` line 101), but telemetry still arrives at 0.
- Commands are published at **QoS 1** with a 5 s acknowledgement timeout (`mqtt/commands.ts` lines 19–43). If the publish fails, the command is queued for the next HTTPS reading (`ingest/commands.ts` `deliver`, line 83).
- The Last Will is QoS 1 (`uplink.cpp` line 186).
- QoS 2: **Not used.**

### 7.8 Retained messages and Last Will and Testament

*Concept:* a *retained* message is stored by the broker and handed to every new subscriber immediately. The *Last Will* is a message the client registers at connect time. The broker publishes it if the client disappears without a clean disconnect.

*In this project:* **both are used.**
- The ESP32 connects with Last Will topic `greenhouse/{id}/status`, QoS 1, retained, message `"offline"` (`uplink.cpp` line 186, `mqtt.connect(clientId, user, pass, topicStatus, 1, true, "offline", true)`). After connecting it publishes a retained `"online"` (line 191).
- The backend **ignores retained** status messages, because they are replayed on every subscribe and may be days old (`mqtt/bridge.ts` `handleStatus` line 117–118). A live `offline` (the Last Will) does not mark the device offline at once. The backend starts a timer of one interval + 10 s, at least **40 s** (`LAST_WILL_MIN_WAIT_MS`, bridge line 22; `handleLastWill`, line 93). If no reading arrives in that time (over MQTT or the HTTPS fallback), the device is marked offline, `device:status` is emitted and an "offline" alert is raised. The grace period avoids an offline/online pair when the ESP32 only switched to HTTPS.
- Telemetry and commands are not retained.

### 7.9 Keep-alive and reconnect

| | ESP32 (`uplink.cpp`, `config.h`) | Backend (`mqtt/client.ts`) |
|---|---|---|
| Keep-alive | **20 s** (`MQTT_KEEPALIVE_S`, `config.h` line 30); the broker detects a dead link after about 1.5 × 20 s ≈ 30 s and publishes the Last Will | **30 s** (`keepalive: 30`, line 78) |
| Socket / connect timeout | 10 s (`MQTT_SOCKET_TIMEOUT_S`) | 15 s (`connectTimeout`) |
| Clean session | yes (last argument `true` of `connect`, line 186) | yes (`clean: true`) |
| Reconnect | Exponential backoff 10 s → 20 → 40 → 80 → max 120 s (`connectMqtt`, line 180; `config.h` lines 33–34). After a lost connection the first retry comes after 2 s (`maintainMqtt`, line 212). **Meanwhile every reading goes over HTTPS** (`sendReading`, line 337) | mqtt.js reconnects forever. The delay is recomputed with exponential backoff + jitter, 1 s → 30 s (`reconnectDelay`, line 12; `reconnect` handler, line 126). Subscriptions are redone in the `connect` handler (`resubscribe: false`, line 83, avoids duplicate retained messages) |
| Wi-Fi drops | `WiFi.setAutoReconnect(true)`; if the driver gives up, it rejoins every 15 s (`maintainWifi`, line 82; `WIFI_RETRY_MS`). The sensors keep running on core 1. The LED shows the state (`main.cpp` `updateLed`, line 27) | n/a |
| While the broker is down | The HTTPS fallback keeps data flowing | Devices on MQTT cannot be heard. The presence sweeper gives devices a full window after a broker reconnect before calling them offline (`index.ts` lines 135–147, `listeningSince`) |

### 7.10 Client IDs

| Client | Client ID | Source |
|---|---|---|
| ESP32 | `{deviceId}-{last 3 MAC bytes hex}`, e.g. `gh-01-a1b2c3` | `uplink.cpp` line 379 |
| Backend | `greenhouse-backend-{8 random hex}` (new on each start) | `mqtt/client.ts` line 74 |
| Simulator | `{device}-sim-{6 random hex}` | `scripts/simulator.ts` line 201 |

*Could they collide?* A collision is unlikely: the IDs include MAC bytes or random UUID parts. Two related risks exist, though. (1) If the real ESP32 and the simulator both use device id `gh-01`, their client IDs differ, but they publish on the **same topics**, so their readings mix. (2) If a local backend and the Render backend run at the same time with the same broker login, both subscribe and both process every reading (each into its own database). Neither case is blocked in code.

### 7.11 Security

- **Username/password: implemented.** The device and the backend have separate logins (`secrets.example.h` lines 17–18 `greenhouse-device`; `MQTT_USERNAME` / `MQTT_PASSWORD` in `config/env.ts`, which requires both or neither and forbids a login inside the URL, lines 209–224).
- **TLS: implemented.** Port 8883. The ESP32 **verifies the broker certificate** against the pinned DigiCert Global Root G2 (`mqtt_ca.h`; `uplink.cpp` line 373 `mqttTls.setCACert(MQTT_ROOT_CA)`), unless `MQTT_TLS_INSECURE` is defined. mqtt.js uses Node's default certificate verification for `mqtts://`.
- **ACLs: documented, not enforced by the code.** `docs/setup-emqx.md` §3 describes a whitelist in the EMQX console: the device may publish only its telemetry/status and subscribe only to its command topic; the backend may subscribe to `+/telemetry`, `+/status` and publish `+/command`; everything else is denied. The backend logs an error if the broker refuses a subscription (`mqtt/client.ts` lines 106–110). Whether these rules are actually configured cannot be seen in the repository.
- The ESP32's **HTTPS fallback does not verify the server certificate** (`uplink.cpp` line 365 `tls.setInsecure()`; the comment explains how to pin it).

## 8. WebSockets (Socket.IO)

### 8.1 Role

*Concept:* a WebSocket is one persistent, full-duplex TCP connection that starts as an HTTP request and is then "upgraded". The server can push data the moment it has it, so the client does not have to ask repeatedly (polling).

*In this project:* the backend pushes every reading, device status change and new alert to open apps instantly (`realtime/socket.ts` lines 9–13). The socket is used **one-way, server → app**. There are no app → server events (`ClientToServerEvents = Record<string, never>`, line 15). REST is still used for everything the app *asks* or *changes*. The app **also polls** `GET /api/devices/:id/latest` every 10 s, even while the socket works (`constants/config.ts` line 21; `queries.ts` line 71). The socket gives instant updates; the poll guarantees freshness when WebSockets are blocked.

### 8.2 Library

**Socket.IO 4**: `socket.io` on the backend (`realtime/socket.ts` line 2) and `socket.io-client` 4 in the app (`mobile/src/services/realtime/socket.ts` line 1). Socket.IO adds its own protocol (handshake, packet framing, event names) on top of WebSocket. **A plain WebSocket client (browser `WebSocket`, `ws`) cannot talk to it**, and a Socket.IO client cannot talk to a plain WebSocket server. The app forces the WebSocket transport and skips Socket.IO's HTTP long-polling: `transports: ['websocket']` (app `socket.ts` line 52).

### 8.3 URL, port and configuration

- The server shares the backend's HTTP server and port: `PORT` (default **4000** locally, `config/env.ts` line 86; on Render the platform sets `PORT` and the public URL is `https://…onrender.com` on 443). The path is Socket.IO's default `/socket.io` (`docs/api-contract.md` §3).
- The app connects to `API_URL`, which comes from **`EXPO_PUBLIC_API_URL`** and is fixed at build time (`mobile/src/constants/config.ts` line 18 → `settingsStore.ts` → `RealtimeBridge.tsx` line 64 → `connectRealtime(apiUrl)`). APK builds use `https://etanim-api.onrender.com` (`mobile/eas.json`, preview profile). Local development uses `http://<PC IPv4>:4000` in `mobile/.env` (`mobile/.env.example`). **No IP address is hardcoded in the source.** A plain-`http://` URL also turns on Android cleartext traffic for that build only (`app.config.ts` lines 19–25).

### 8.4 HTTP → WebSocket upgrade

Socket.IO is **attached to the same Node HTTP server as Express**, not run standalone. `index.ts` line 114 creates `createServer(createApp(…))`, and line 131 calls `realtime.attach(server, …)` → `new Server(httpServer, …)` (`realtime/socket.ts` line 35). The client sends an HTTP GET to `/socket.io/?EIO=4&transport=websocket` with `Upgrade: websocket`, and the Socket.IO engine on the same port performs the upgrade. CORS for browsers uses the same allow-list as REST (`isAllowedOrigin`, `http/cors.ts`).

### 8.5 Events

| Event | Direction | Payload example | Emitted in | Handled in (app) |
|---|---|---|---|---|
| `telemetry` | server → app | `{"id":null,"deviceId":"gh-01","ts":"2026-12-03T05:15:10.000Z","airTemp":28.4,"humidity":71.2,"soilMoisture":46.3,"soilRaw":1952,"lux":12850,"rssi":-61}` (`id` is null for a live-only reading that was not stored) | `ingest/ingest.ts` line 164 | `mobile/src/services/realtime/socket.ts` line 83 → `liveStore.setReading` + `recentStore.append` |
| `device:status` | server → app | Device DTO: `{"id":"gh-01","name":"…","online":false,"lastSeen":"…","transport":"mqtt",…}` (full shape in `docs/api-contract.md` §1) | `ingest.ts` line 162; `mqtt/bridge.ts` `handleLastWill`; `services/presence.ts`; `routes/devices.ts` (rename) | app `socket.ts` line 87 → `liveStore.upsertDevice` |
| `alert` | server → app | `{"id":42,"deviceId":"gh-01","type":"above_max","severity":"warning","metric":"airTemp","value":36.1,"limit":35,"message":"Air temperature high: 36.1 °C (max 35 °C)","sms":null,…}` | `rules/engine.ts` `raise()` line 81 | app `socket.ts` line 88 → `RealtimeBridge.tsx` `onAlert` (line 66): toast + refetch of the alert list (again after 15 s, to show the SMS status) |
| `connect` / `disconnect` / `connect_error` | Socket.IO built-ins | n/a | n/a | app `socket.ts` lines 66–81 → `liveStore.setSocket(…)` |
| app → server events | **Not implemented** (none exist) | n/a | n/a | n/a |

Every payload is validated with Zod before use (`SocketEventSchemas`, `mobile/src/types/api.ts` line 404). Invalid payloads are dropped.

### 8.6 How the dashboard updates

A socket event writes into the Zustand store `useLiveStore` (`setReading` keeps only the newest reading per device, `liveStore.ts` line 110). Components that select from the store re-render, e.g. the Home tab's `LiveConditions`, `LiveStatusCard` and `SensorCard`, and the live chart, which reads the `recentStore` buffer. `selectLiveness` (`liveStore.ts` line 149) decides whether values are shown as live, offline or stale.

### 8.7 Reconnect and disconnected UI

- **Reconnect:** Socket.IO's built-in reconnection with exponential backoff and jitter: 1 s → max 30 s, ±50 % (app `socket.ts` lines 53–60). After a server-initiated disconnect it reconnects manually (line 76). `RealtimeBridge` (lines 80–93) **pauses** the socket while the app is in the background or the phone is offline, resumes at once when it returns, and retries immediately when the network changes (`retryRealtimeNow`).
- **UI:** `useConnectionState` (`src/features/dashboard/useConnectionState.ts` line 15) combines socket status, poll status and the phone's network into one state. `ConnectionBanner` (`src/components/greenhouse/ConnectionBanner.tsx`) shows "Connecting to the greenhouse…", "Reconnecting…", "You're offline", "Can't reach the server" or "Greenhouse offline since HH:MM", with "Retry now" for the retryable states. Brief reconnects under 2 s show no banner. Values older than 2 min get a "Stale data" badge (`STALE_READING_MS`).

### 8.8 Initial / last-known data

The server sends **nothing** on connect, and missed events are not replayed (`docs/api-contract.md` §3). Instead, on every (re)connect the app invalidates and refetches its live REST queries: devices, latest, alerts, thresholds, recent (`RealtimeBridge.tsx` lines 30–32 and 65). On a cold start the persisted TanStack Query cache and the persisted `live` store show the last known data immediately (`app/_layout.tsx` `PersistQueryClientProvider`; `liveStore.ts` persist).

### 8.9 Security

- **Transport:** in production the app uses an `https://` base URL, so Socket.IO runs over **WSS** (TLS). The TLS termination is Render's HTTPS front end, which is not in this repository. Locally it is plain `ws://` over `http://<IP>:4000`.
- **Authentication: Not implemented.** Any client that knows the URL can connect and receive all events. Only the browser origin is checked (CORS, `realtime/socket.ts` lines 37–41). Native apps send no `Origin` header and are always allowed.

### 8.10 Limitation: closed app

A WebSocket exists only while the app runs in the foreground. The app closes it in the background (`RealtimeBridge.tsx` lines 80–86). Closed-app alerts use other channels:
1. **Expo push notifications** (`push/sender.ts` → Expo Push Service → FCM → Android). The app registers its Expo push token with `POST /api/push-tokens` (`mobile/src/services/notifications/push.ts` `registerForPush`, line 128).
2. **SMS** (section 6), which works without the app or internet access on the owner's phone.

The FCM config file `mobile/google-services.json` is **not in the repository**. `app.config.ts` (lines 12–16, 65) builds without it, but then "without closed-app push notifications". See section 15.

## 9. Bridge (MQTT → WebSocket) and protocol comparison

**Where the backend re-emits an MQTT message over WebSocket:**

1. `backend/src/index.ts` line 109: `mqtt.on('message', (topic, payload, packet) => bridge.handleMessage(topic, payload, packet.retain))`
2. `backend/src/mqtt/bridge.ts` `handleMessage` (line 135) → `handleTelemetry` (line 74) → `ingest.ingestReading(deviceId, body, receivedAt, 'mqtt')` (line 89)
3. `backend/src/ingest/ingest.ts` `ingestReading` (line 118) → `realtime.emitTelemetry(reading)` (line 164) and, when presence or calibration changed, `realtime.emitDeviceStatus` (line 162)
4. `backend/src/realtime/socket.ts` line 50: `io.emit('telemetry', reading)`, a broadcast to every connected app

The bridge does not forward raw MQTT messages. It validates, stores and transforms them (the API field `airTemp`; `id` set or null), and only then emits. Status messages (`offline` Last Will) reach the app indirectly as `device:status` after the grace timer (`bridge.ts` `handleLastWill`).

| Protocol | Model | Best for | How THIS project uses it |
|---|---|---|---|
| MQTT | Publish/subscribe through a broker; persistent TCP; QoS 0/1/2, retained, Last Will | Constrained devices on unreliable networks; many-to-many telemetry | ESP32 → EMQX → backend telemetry every 10 s (QoS 0); online/offline via retained status + Last Will; backend → ESP32 commands (QoS 1). TLS 8883 + login |
| WebSocket (Socket.IO) | Persistent full-duplex connection, server push; event-based on top | Live UI updates without polling | Backend → app only: `telemetry`, `device:status`, `alert`. No app → server events. Paused in the background |
| HTTP REST | Request/response, stateless | Queries, changes, occasional uploads | App: all reads and changes (`/api/devices/...`, `/api/alerts`, thresholds, calibration, push tokens) + 10 s poll. ESP32: fallback `POST /api/readings` every 30 s and `GET /health` every 10 min (keeps Render awake). Backend → Expo push and SMS provider APIs |

**MQTT over WebSocket:** not used. The backend's `MQTT_URL` validation would accept a `ws://`/`wss://` broker URL (`config/env.ts` line 103), but the documented setup and the firmware use `mqtts://` on 8883.

## 10. REST endpoints

From `backend/src/http/app.ts` (lines 104–141) and `http/routes/*.ts`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | none | Liveness + db/mqtt state; always 200; ESP32 keep-awake ping |
| GET | `/api/health` | none | Same, 503 if the database is down; app "server reachable" check |
| POST | `/api/readings` | `X-Device-Key` | Ingest one reading (HTTPS fallback, simulator); 201 with `{reading, commands}` |
| GET | `/api/readings/latest` | none | Newest reading + device (single-greenhouse shortcut) |
| GET | `/api/readings?range=1h\|24h\|7d\|30d` | none | Reading series |
| GET | `/api/stats?range=` | none | Min / max / average per sensor |
| GET / PUT | `/api/thresholds` | none | Alert limits (single-greenhouse shortcut) |
| GET | `/api/devices` | none | Device list |
| PATCH | `/api/devices/:id` | none | Rename the greenhouse (emits `device:status`) |
| GET | `/api/devices/:id/latest` | none | Device + newest reading (the app's 10 s poll) |
| GET | `/api/devices/:id/history?metric=&range=` | none | Chart series (24h / 7d / 30d) |
| GET | `/api/devices/:id/heatmap?metric=&days=` | none | Hourly averages (Manila time) |
| GET | `/api/devices/:id/recent?minutes=` | none | Stored raw readings of the last 1–60 min |
| GET / PUT | `/api/devices/:id/thresholds` | none | Read / replace alert limits |
| POST | `/api/devices/:id/soil-calibration` | none | Send `calibrateSoil {point}`; 409 if the device is offline; 202 with `delivery: mqtt\|queued` |
| GET | `/api/alerts` | none | Paged alert list with SMS status |
| POST | `/api/alerts/read-all` | none | Mark all alerts read |
| POST | `/api/alerts/:id/read` | none | Mark one alert read |
| POST | `/api/alerts/test` | `X-Admin-Key` | One test SMS (5 per hour) |
| GET | `/api/sms/status` | none | SMS config (masked numbers) + last 10 attempts |
| POST | `/api/push-tokens` | none | Register an Expo push token |
| DELETE | `/api/push-tokens/:token` | none | Unregister a token |
| GET / PUT | `/api/notifications/settings` | none | Push on/off + minimum severity |
| POST | `/api/notifications/test` | none | Test push |
| GET | `/api/dev/status`, POST `/api/dev/simulate` | none, **only if `DEV_TOOLS=true`** | Demo scenarios for the simulator |

## 11. Mapping to the IoT layered architecture

| IoT layer | Parts of this project | Files |
|---|---|---|
| **Perception** (sensing) | DHT22 (air temperature, humidity), BH1750 (light), capacitive soil moisture v1.2; sampling, averaging, plausibility checks, calibration to % | `firmware/SmartGreenhouse/sensors.cpp`, `config.h` (pins), `settings.cpp` (calibration in NVS), `firmware/bringup/*` |
| **Network / Transport** | Wi-Fi (station mode), TLS, MQTT client (PubSubClient), HTTPS fallback, NTP; EMQX broker as the message transport | `uplink.cpp`, `mqtt_ca.h`, `secrets.h`; EMQX Serverless (`docs/setup-emqx.md`) |
| **Middleware / Processing** | Broker routing; backend ingest, validation, presence, storage, rules engine, command routing, retention; PostgreSQL | `backend/src/mqtt/*`, `ingest/*`, `rules/*`, `services/*`, `db.ts`, `prisma/schema.prisma`; Neon |
| **Application** | Mobile/web dashboard, control (thresholds, calibration), history, alerts; push notifications; SMS | `mobile/` (all), `backend/src/http/routes/*` (the API the app uses), `realtime/socket.ts`, `push/sender.ts`, `sms/*` |

Parts that **do not fit cleanly** into one layer:
- **EMQX** is both Network (transport) and Middleware (message routing, Last Will, retained state).
- **The firmware's command handling** (`commands.cpp`, soil calibration) runs on the perception device but is application-level control.
- **The backend** spans two layers. Its REST/Socket.IO interface and SMS/push senders belong to the Application layer; ingest, rules and storage are Middleware.
- **The HTTPS fallback** skips the broker. The device talks directly to the middleware over HTTP, a second transport path parallel to MQTT.
- **Alerts** are *decided* in middleware (rules engine) but *delivered* by external services (Expo/FCM, textbee/Semaphore) that are outside the project.

## 12. Startup order

### 12.1 Production (cloud: the documented demo setup)

1. **Broker:** the EMQX Serverless deployment must be **Running**. It stops after 30 days without clients or over quota and must then be started in the EMQX console (README "Limits"). The device and backend logins and the authorization rules must exist (`docs/setup-emqx.md` §2–3).
2. **Database:** Neon PostgreSQL project. Migrations run during the Render build (`npx prisma migrate deploy`, `render.yaml` `buildCommand`).
3. **Backend:** Render web service from `render.yaml`. Build `npm ci --include=dev && npm run build && npx prisma migrate deploy`; start `node dist/index.js`. Wake it about 2 min before a demo by opening `https://<service>.onrender.com/health` and waiting for `"db":"ok","mqtt":"connected"` (README "Pre-demo checklist" 2).
4. **ESP32:** power it on (Wi-Fi 2.4 GHz from `secrets.h`). The LED is **steady** once on MQTT and on with a short gap every 2 s when on the HTTPS fallback (`main.cpp` `updateLed`). Serial `status` at 115200 baud shows the link.
5. **App:** install the EAS preview APK (`npx eas-cli build -p android --profile preview`) or open the Vercel web build. Both have the backend URL built in.

### 12.2 Local development (laptop)

Commands are from README "Run it locally" (PowerShell):

1. **PostgreSQL 18** running locally; `backend/.env` has `DATABASE_URL=postgresql://…@localhost:5432/greenhouse`.
2. **Backend:** `cd backend` → `npm install` (installs packages and generates the Prisma client) → `npx prisma migrate deploy` (creates the tables) → `npm run dev` (starts `tsx watch src/index.ts` on port 4000; it prints the laptop's LAN URLs).
3. **Device:** either the real ESP32 (with `SERVER_URL` and `MQTT_*` in `secrets.h`) or the simulator: `npm run sim` in a second terminal (MQTT if `MQTT_URL` is set, else HTTPS to `http://localhost:4000`).
4. **App:** `cd mobile` → `npm install` → `Copy-Item .env.example .env` and set `EXPO_PUBLIC_API_URL=http://<laptop IPv4>:4000` (from `ipconfig`) → `npx expo start` (QR code for the development build; `w` opens the web version).

### 12.3 Values that must match

| Value | Where it is set | Must equal |
|---|---|---|
| Device key | `secrets.h` `DEVICE_KEY` | backend `DEVICE_API_KEY` (Render env / `backend/.env`) |
| Broker host / port | `secrets.h` `MQTT_HOST`, `MQTT_PORT` (8883) | the host and port in backend `MQTT_URL` (`mqtts://<host>:8883`), i.e. the EMQX deployment address |
| Broker logins | `secrets.h` `MQTT_USERNAME/PASSWORD` (device); backend `MQTT_USERNAME/PASSWORD` | the EMQX Authentication users (`greenhouse-device`, `greenhouse-backend`) |
| Device id | NVS `devId` (default `gh-01`, `config.h` line 61) | backend `DEFAULT_DEVICE_ID` (`gh-01`) and the topics in the EMQX authorization rules (`greenhouse/gh-01/...`) |
| Topic scheme | `config.h` lines 25–27 | `backend/src/mqtt/topics.ts` (both `greenhouse/{id}/telemetry\|status\|command`) |
| Backend URL | `secrets.h` `SERVER_URL` (HTTPS fallback) | the Render URL; the app's `EXPO_PUBLIC_API_URL` (`eas.json`, Vercel env, `mobile/.env`) |
| Web origin | Vercel URL | backend `CORS_ORIGIN` |
| Backend port | `PORT` (4000 locally) | the port in the app's local `EXPO_PUBLIC_API_URL` |

### 12.4 Network and firewall requirements (from the code and docs)

- The ESP32's Wi-Fi must be **2.4 GHz** (`secrets.example.h` line 6) and must allow **outbound TCP 8883** (MQTT/TLS). School networks often block it; then the ESP32 falls back to HTTPS by itself (`docs/setup-emqx.md` troubleshooting line 115). It also needs **outbound 443** (HTTPS fallback, `/health`) and NTP (`pool.ntp.org`, `time.google.com`, `uplink.cpp` line 89).
- The backend needs outbound 8883 to EMQX, 5432/TLS to Neon, and 443 to Expo and the SMS provider.
- **Local development:** the backend listens on `0.0.0.0:4000` (`index.ts` line 149). A phone on the same Wi-Fi reaches it at `http://<laptop IPv4>:4000`, so Windows Defender Firewall must allow inbound TCP 4000 on the laptop. The repo contains no firewall rule or script for this (section 15). Android allows the plain-HTTP URL only because `app.config.ts` sets `usesCleartextTraffic` when the URL starts with `http://`.

## 13. Weaknesses and gaps

Each item is checked against the code. The checklist in the original request assumed some gaps that turned out not to exist; they are listed at the end.

1. **No authentication for the app's API or Socket.IO.** Anyone with the backend URL can read all data, change thresholds, send a calibration command, mark alerts read and register push tokens. Only `POST /api/readings` (`X-Device-Key`) and `POST /api/alerts/test` (`X-Admin-Key`) need a key (`http/app.ts`; README "Limits"). Socket.IO checks only the browser origin.
2. **ESP32 HTTPS fallback without certificate verification** (`uplink.cpp` line 365 `tls.setInsecure()`). On a hostile network the device key could be captured by an impostor server. MQTT is not affected (pinned CA).
3. **Telemetry at QoS 0 and no on-device buffering.** A reading published during a connection break is lost. Readings taken while Wi-Fi, the broker and the backend are all unreachable are not stored for later.
4. **Pending commands live in memory** (`ingest/commands.ts`): a backend restart drops them. They also expire after 120 s.
5. **Single backend instance on Render free:** the service sleeps after 15 min without HTTP traffic (incoming MQTT does not count). While it sleeps, MQTT readings reach the broker but are not processed. The ESP32's `/health` ping every 10 min mitigates this (`config.h` line 41). There is no redundancy: the backend, EMQX, Neon and the textbee phone are each a single point of failure.
6. **SMS through one Android phone (textbee):** if it is off, offline or out of load, SMS fail. "sent" means queued on that phone, not delivered (README "Limits"). A timeout is retried once, which in rare cases can send an SMS twice.
7. **Missed Socket.IO events are not replayed.** This is mitigated by refetching over REST on reconnect plus the 10 s poll.
8. **No general rate limiting** on the REST API. A search for `rate-limit` / `helmet` found nothing. Only the test SMS (5/h) and alert SMS (cooldown, daily cap) are limited.
9. **One shared device key** compiled into the firmware. All devices would use the same key, and rotating it needs a reflash.
10. **Broker ACLs depend on manual console setup** (`docs/setup-emqx.md` §3). By default EMQX allows every topic to every login, so a leaked device password could publish fake readings for any device id.
11. **Effectively single-greenhouse:** `DEFAULT_DEVICE_ID`, the app polls only `deviceIds[0]` (`LivePoller.tsx`), and the EMQX rules name `gh-01`.
12. **Closed-app push needs `google-services.json`, which is not in the repo** (`app.config.ts` lines 12–16).
13. **Device timestamps:** before NTP sync the ESP32 omits `ts`, and the backend uses the arrival time (`services/readings.ts` `pickTimestamp`). Device clocks more than 60 s in the future or 24 h in the past are also replaced by the arrival time.

**Gaps from the request that this project does NOT have** (verified):
- **Broker authentication and TLS exist:** username/password plus TLS 8883 with a pinned CA on the ESP32 (section 7.11).
- **No hardcoded IP addresses:** URLs come from `secrets.h` and `EXPO_PUBLIC_API_URL`. The laptop IP is needed only in local development.
- **Reconnect logic exists everywhere:** ESP32 Wi-Fi, ESP32 MQTT with backoff and an HTTPS fallback, backend MQTT with backoff and jitter, app Socket.IO with backoff, pause/resume and a REST poll.
- **SMS cooldown exists:** `ALERT_COOLDOWN_MINUTES`, plus a daily cap and a dry-run mode (section 6).
- **The laptop is not a single point of failure in production:** the production system runs in the cloud (Render, Neon, EMQX, Vercel). The laptop matters only for local development.

## 14. Likely panel questions

**Architecture**

1. *Q: What is the overall architecture?*
   A: A four-layer IoT system. The ESP32 handles perception and the uplink; EMQX handles messaging; the Node backend and PostgreSQL handle processing and storage; the React Native app, push and SMS form the application layer. Inside each part: the firmware is a super-loop plus a FreeRTOS uplink task (`main.cpp`, `uplink.cpp` `begin`); the backend is layered and event-driven (`backend/src/index.ts`); the app is component- and feature-based with TanStack Query + Zustand (`mobile/app/_layout.tsx`).
2. *Q: Why two tasks on the ESP32 instead of one loop?*
   A: TLS connects and HTTPS requests can block for up to 20 s (`HTTP_TIMEOUT_MS`). Running them on core 0 (`xTaskCreatePinnedToCore`, `uplink.cpp` line 425) keeps sensor sampling on core 1 uninterrupted. The tasks exchange data only through a mutex-protected snapshot and a queue (`shared.cpp`).
3. *Q: Is the backend MVC?*
   A: No. It is layered: route handlers (`http/routes`) and the MQTT bridge are thin adapters, `ingest`/`rules`/`sms`/`push` are the application logic, and `services/*` with Prisma are data access. There are no views; the app is the view.
4. *Q: Why does the app not connect to MQTT or the ESP32 directly?*
   A: The backend is the single point for validation, storage, rules and security. The app uses only REST + Socket.IO (`docs/api-contract.md` §4), so it never needs broker credentials and works through any HTTPS-capable network.
5. *Q: How is the same logic applied to MQTT and HTTPS readings?*
   A: Both call `ingest.ingestReading()` (`mqtt/bridge.ts` line 89; `routes/readings.ts`). That is one pipeline: Zod validation, presence, storage, Socket.IO, rules, SMS and push.

**MQTT**

6. *Q: Which broker do you use and where does it run?*
   A: EMQX Serverless, a hosted cloud broker reached over TLS on port 8883 (`secrets.example.h` lines 14–15; `docs/setup-emqx.md`). We do not run our own broker.
7. *Q: List your topics.*
   A: `greenhouse/{id}/telemetry` (ESP32 → backend), `greenhouse/{id}/status` (retained online/offline + Last Will), `greenhouse/{id}/command` (backend → ESP32). The backend subscribes with the `+` wildcard (`mqtt/topics.ts` line 13).
8. *Q: Which QoS levels and why?*
   A: Telemetry QoS 0: PubSubClient can only publish at 0, and a new reading follows in 10 s. Commands QoS 1 with a 5 s acknowledgement timeout, because a calibration must not be lost silently (`mqtt/commands.ts`). The Last Will is QoS 1.
9. *Q: How do you know the ESP32 went offline?*
   A: Two mechanisms. The presence sweeper marks it offline after 3 missed intervals + 2 s (`services/devices.ts` line 146; ≈ 32 s at 10 s readings). The broker publishes the Last Will `offline`, which the backend confirms after at least 40 s with no reading (`mqtt/bridge.ts` `handleLastWill`).
10. *Q: Why do you ignore retained status messages in the backend?*
    A: The broker replays a retained message on every subscribe, possibly days old, so it says nothing about the present. Presence is decided from real readings (`bridge.ts` lines 117–118).
11. *Q: What happens if the Wi-Fi blocks port 8883?*
    A: The MQTT connect fails, the firmware backs off (10 s … 120 s) and sends every reading over HTTPS port 443 every 30 s meanwhile (`uplink.cpp` `sendReading`). The LED and `device.transport` ("https") show this.

**WebSocket**

12. *Q: Why Socket.IO and not plain WebSocket?*
    A: It provides automatic reconnection with backoff, named events and a CORS check out of the box (`mobile/src/services/realtime/socket.ts` lines 51–61). Trade-off: plain WebSocket clients cannot connect to it.
13. *Q: Why do you still poll every 10 s if you have a socket?*
    A: Some networks and proxies block WebSockets, and a socket can silently stall. The poll (`queries.ts` line 71) keeps the data current and also drives the connection banner (`useConnectionState`).
14. *Q: What does the app show if the connection drops?*
    A: `ConnectionBanner` shows "Reconnecting…", "Can't reach the server", "You're offline" or "Greenhouse offline since HH:MM", with a "Retry now" button. Old values get a "Stale data" badge after 2 min.
15. *Q: Does the user get alerts when the app is closed?*
    A: Not through the socket, which is closed in the background. Closed-app alerts come from Expo push via FCM (`push/sender.ts`) and from SMS (`sms/notifier.ts`).

**Data flow**

16. *Q: Trace one reading from sensor to screen.*
    A: `sensors::update` → `publishSnapshot` → uplink `buildReading` → `mqtt.publish` (QoS 0) → EMQX → `mqtt.on('message')` → `bridge.handleTelemetry` → `ingest.ingestReading` → `saveReading` (≤ 1 per 30 s) → `io.emit('telemetry')` → app `socket.on('telemetry')` → `useLiveStore.setReading` → `SensorCard` re-renders (section 5).
17. *Q: Why do you store only one reading every 30 s if the device sends every 10 s?*
    A: The 10 s rate is for live display and fast alerts. Storing one row per 30 s keeps 30 days of history within the free database limits. Every reading still goes live and through the rules (`ingest.ts` `shouldStore`; `READINGS_STORE_INTERVAL_SEC`).
18. *Q: How does a command reach the ESP32, and how do you know it worked?*
    A: `POST /api/devices/:id/soil-calibration` → `CommandRouter.deliver`, which publishes on MQTT if the device's last reading came over MQTT, else queues the command for the next HTTPS response (`ingest/commands.ts` line 83). The ESP32 saves the value and immediately sends a reading with the new `soilDryMv/soilWetMv`. The app shows success only when that confirmed value arrives (`useCalibrateSoil.ts`).

**Security and reliability (including weaknesses)**

19. *Q: Is MQTT secured?*
    A: Yes: TLS on 8883, a separate username/password for the device and the backend, and the ESP32 verifies the broker certificate against a pinned root CA (`uplink.cpp` line 373; `mqtt_ca.h`). Topic ACLs are documented for EMQX (`docs/setup-emqx.md` §3), but they are console settings, not code.
20. *Q: Can anyone change your thresholds?*
    A: Honestly, yes, if they know the backend URL. The app's REST endpoints and Socket.IO have no login; only reading upload and the test SMS need keys (README "Limits"). *Future work:* user login with JWT or session tokens on every REST route and in the Socket.IO handshake (`io.use` middleware), plus per-user roles.
21. *Q: Your ESP32 HTTPS fallback uses `setInsecure()`. Isn't that a risk?*
    A: Yes. The connection is encrypted but the server is not authenticated, so a man-in-the-middle could capture the device key (`uplink.cpp` line 365). *Future work:* pin Render's root CA with `tls.setCACert(...)`, as the comment in the code describes and as MQTT already does.
22. *Q: What if a reading is lost?*
    A: Telemetry is QoS 0 and the ESP32 has no buffer, so a reading lost in a broken connection is gone. The next one follows in 10 s (or 30 s over HTTPS). *Future work:* buffer readings in flash and send them on reconnect with their `ts`, or switch to an MQTT library that publishes at QoS 1.
23. *Q: What is your single point of failure?*
    A: In production there is one Render instance (free plan, sleeps without HTTP traffic), one EMQX deployment, one Neon database and one textbee phone for SMS. The ESP32's `/health` ping every 10 min keeps Render awake. *Future work:* a paid always-on instance, a second SMS provider as automatic failover (the code already supports Semaphore through `SMS_PROVIDER`), and health monitoring.
24. *Q: How do you stop SMS spam?*
    A: The same sensor and condition is texted at most once per `ALERT_COOLDOWN_MINUTES` (default 30), with at most `SMS_DAILY_CAP` (default 10) real SMS per 24 h. "Back to normal" is sent only after a texted breach. A deadband stops flapping. Every attempt is logged in `SmsAlert` (`sms/notifier.ts` lines 165, 219–231).
25. *Q: What happens to commands if the backend restarts?*
    A: Queued commands are in memory and are lost. They also expire after 120 s (`ingest/commands.ts`). The app then reports that the device did not confirm. *Future work:* persist pending commands in the database.
26. *Q: Can it scale to more greenhouses?*
    A: The topics, the database (`deviceId` on every table) and the API are per device, and devices auto-register on their first reading. The app currently shows only the first device (`LivePoller.tsx`), and the EMQX rules name `gh-01`. *Future work:* a device picker, per-device keys and per-device ACLs.

## 15. Things I could not determine from the code (check manually)

1. **Whether the EMQX authorization rules (ACLs) are actually configured** in the console. The repository only documents them (`docs/setup-emqx.md` §3).
2. **The real EMQX address, region and ports** in use: `secrets.h` and the Render environment are not in the repository. The example uses `asia-southeast1` and 8883.
3. **The live Render environment values:** whether `SMS_DRY_RUN` is false, `ALERT_PHONE_NUMBERS`, `SMS_PROVIDER`, `ALERT_COOLDOWN_MINUTES`, `DEV_TOOLS`, `CORS_ORIGIN`.
4. **TLS for Socket.IO in production:** WSS is inferred from the `https://…onrender.com` URL (Render terminates TLS). This is not configured in the repository.
5. **Whether `mobile/google-services.json` exists** in your EAS build. It is not in the repository, and without it closed-app push does not work.
6. **Windows Firewall:** whether inbound TCP 4000 is allowed on the laptop for local development.
7. **Mosquitto:** your system `PATH` contains `C:\Program Files\Mosquitto`, but no file in the repository configures or uses Mosquitto. The firmware supports plain port 1883 only for "a local test broker" (`uplink.cpp` line 141). If the panel asks, the production broker is EMQX.
8. **The `greenhouse/{deviceId}/sim` topic** mentioned in `CLAUDE.md` does not exist in the code. Simulator scenarios use the command topic. Update `CLAUDE.md` or the paper if they say otherwise.
9. **Measured performance** (end-to-end latency, packet loss, SMS delivery time, uptime). The code sets intervals and timeouts, but no measurements are recorded in the repository.
10. **The PlatformIO build** is marked "NOT VERIFIED" in `firmware/platformio.ini`; only the Arduino IDE build (esp32 core 2.0.17) is documented as tested.
