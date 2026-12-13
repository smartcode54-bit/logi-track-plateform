# Environment files (envs)

โฟลเดอร์นี้เก็บเทมเพลตและ (ถ้ามี) ค่าจริงของ environment สำหรับ **dev** และ **production** ของแต่ละแอป **ห้าม commit ไฟล์ที่มีค่าจริง**

> ภาพรวมการรันและ deploy ทุก env (local Go stack, staging VM, Firebase dev/prod, mobile ทุก flavor): [`shared-docs/runbook-run-deploy.md`](../shared-docs/runbook-run-deploy.md)

## โครงสร้าง

| ไฟล์ | ใช้กับ | คำอธิบาย |
|------|--------|----------|
| `.env.dev.web.example` | Next.js | เทมเพลต dev web (logi-track-wrt-dev) |
| `.env.dev.web` | Next.js | ค่าจริง dev web (gitignored) |
| `.env.dev.mobile.example` | Flutter | เทมเพลต dev mobile ของ 3.x (`logi-track-wrt-dev`) — ใช้บน `main` |
| `.env.dev.mobile` | Flutter | ค่าจริง dev mobile ของ 3.x (gitignored) — บน `mv-go` ไม่ใช้แล้ว |
| `.env.prod.web.example` | Next.js | เทมเพลต prod web (logitrack-prod) |
| `.env.prod.web` | Next.js | ค่าจริง prod web (gitignored) |
| `.env.prod.mobile` | Flutter | ค่าจริง prod mobile (gitignored; สร้างจาก `.env.dev.mobile.example` แล้วแก้เป็น prod) |
| `.env.gotest.mobile.example` | Flutter | เทมเพลตแอปทดสอบ mv-go (flavor `gotest`) — `API_BASE_URL` (Go staging) + `GOTEST_BUILD`; Firebase ใช้ `.env.go.dev.mobile` |
| `.env.go.dev.mobile.example` | Flutter | เทมเพลต Firebase ของ mv-go (`showkhun-project`) |
| `.env.go.dev.mobile` | Flutter | ค่า Firebase ของ mv-go (gitignored) — บน `mv-go` ใช้กับทุก flavor ยกเว้น prod: `gotest` (`build-mobile-gotest.mjs`) และ `dev` (`pnpm mobile:dev` / `build:mobile:dev`) |
| `.env.gotest.mobile` | Flutter | ค่าจริงแอปทดสอบ mv-go (gitignored) — build ด้วย `pnpm build:mobile:gotest` เท่านั้น ไม่ publish |

ไฟล์ `.env.*` ที่ไม่มี `.example` ถูก ignore ใน `.gitignore` — ใส่ค่าจริงในไฟล์นั้นแล้วอย่า commit

## วิธีใช้

### 1. เตรียมค่าสำหรับ production (ครั้งแรก)

```bash
# จาก root ของ repo
cp envs/.env.prod.web.example   envs/.env.prod.web
cp envs/.env.dev.mobile.example envs/.env.prod.mobile
# แก้ envs/.env.prod.mobile ให้เป็นโปรเจกต์ prod (logitrack-prod) แล้วใส่ค่าจริง
# แก้ envs/.env.prod.web ให้ใส่ค่าจริง (Firebase, API keys ฯลฯ)
```

### 2. Deploy — Web (Next.js): Dev vs Prod

> **branch `mv-go` (TW2):** เว็บเป็น Next.js `output: "standalone"` รันใน container `web` หลัง Caddy (`logitrack-web/Dockerfile`, `logitrack-api/deploy/docker-compose.yml` profile `edge`) — สคริปต์ `deploy:dev` / `deploy:prod` ด้านล่างถูกลบออกจาก `mv-go` แล้ว และ Firebase Hosting เหลือแค่ redirect ไป `WEB_DOMAIN` (developer-spec.md §10.12) ขั้นตอนด้านล่างใช้กับ `main` (production ปัจจุบัน) เท่านั้น

คำสั่ง **`pnpm run deploy:dev` / `deploy:prod` ที่ root ดูแลเฉพาะเว็บ** (Next.js static export + Firebase Hosting + ชุด env `*.web`) — **ไม่รวม** build/deploy แอป Flutter

| สิ่งที่ทำ | คำสั่ง (จาก root) |
|-----------|--------------------|
| **Deploy ไป Dev** (Firebase: logi-track-wrt-dev) | `pnpm run deploy:dev` |
| **Deploy ไป Prod** (Firebase: logitrack-prod) | `pnpm run deploy:prod` |

ครั้งแรกต้องมีไฟล์ env ก่อน:
- Dev: `cp envs/.env.dev.web.example envs/.env.dev.web` แล้วแก้ค่าให้ตรงกับ Firebase project **logi-track-wrt-dev**
- Prod: ใช้ `envs/.env.prod.web` (มีอยู่แล้ว / จาก secret ใน CI)

Next.js อ่าน `.env.production` ตอน build — สคริปต์ `deploy:dev` / `deploy:prod` จะ copy จาก `envs/.env.dev.web` หรือ `envs/.env.prod.web` ให้ก่อน build แล้วค่อย deploy

ถ้ารันจากโฟลเดอร์ `logitrack-web` โดยตรง (`pnpm run deploy:dev` / `deploy:prod`) สคริปต์จะ copy จาก `../envs/.env.*.web` ให้เหมือนกัน **เมื่อมีไฟล์นั้นอยู่** — ถ้า clone แยกไม่มีโฟลเดอร์ `envs` ต้องจัดการ `.env.production` เอง

### 3. Run / Build — Mobile (Flutter)

**Dev (รันแอปคนขับบนเครื่อง/emulator):**  
Flutter โหลด `logitrack-mobile/.env.dev` เมื่อรัน flavor dev. จาก root รันครั้งเดียวเพื่อ sync env จาก envs:

```bash
pnpm run mobile:dev
```

แล้วไปที่ `logitrack-mobile` รัน `flutter run` (หรือเปิด Android Studio แล้ว Run). บน `mv-go` script นี้ copy จาก `envs/.env.go.dev.mobile` (Firebase `showkhun-project`) — ถ้ายังไม่มีให้ copy จากเทมเพลตแล้วใส่ค่า:

```bash
copy envs\.env.go.dev.mobile.example envs\.env.go.dev.mobile
# ใส่ค่าจริงของ Firebase project showkhun-project
```

บน `main` (3.x) ใช้ `envs/.env.dev.mobile` ของ `logi-track-wrt-dev` ตามเดิม

**Build production (APK/iOS):**  
แอปโหลด **`logitrack-mobile/.env.prod`** เมื่อรัน flavor prod (`FLAVOR=prod`) — copy ก่อน build:

```bash
# จาก root (หรือใช้ `pnpm run build:mobile:prod` ที่ copy ให้แล้ว)
cp envs/.env.prod.mobile logitrack-mobile/.env.prod
cd logitrack-mobile && flutter build apk --flavor prod --dart-define=FLAVOR=prod
# หรือ flutter build ios ...
```

ใน CI: copy `envs/.env.prod.mobile` → `logitrack-mobile/.env.prod` แล้วรัน `flutter build ...` พร้อม flavor prod

### 4. Deploy Firebase Storage / Firestore

- **Dev:** `cd logitrack-web && firebase use default && firebase deploy --only storage` (หรือ firestore)
- **Prod:** `firebase use prod && firebase deploy --only storage` (หรือ firestore)

เมื่อ deploy เสร็จแล้ว กลับไปใช้ default ได้: `firebase use default`

### 5. GitHub Actions

| Workflow | Trigger | Project | Secret สำหรับ env |
|----------|---------|---------|---------------------|
| **Deploy Development** | Manual (workflow_dispatch) | logi-track-wrt-dev | `ENV_DEV_WEB` |
| **Deploy Production** | Manual (workflow_dispatch) | logitrack-prod | `ENV_PROD_WEB` |

ทั้งสองใช้ `FIREBASE_TOKEN` สำหรับ deploy — ตั้งใน repo Secrets แล้วรัน workflow จาก Actions tab

## โครงสร้าง monorepo (สรุป)

```
logitrack-platform/
├── envs/
│   ├── .env.dev.web.example     # เทมเพลต Next.js Dev
│   ├── .env.dev.web             # ค่าจริง dev web (gitignored)
│   ├── .env.dev.mobile.example  # เทมเพลต Flutter Dev
│   ├── .env.dev.mobile          # ค่าจริง dev mobile (gitignored)
│   ├── .env.prod.web.example    # เทมเพลต Next.js Prod
│   ├── .env.prod.web            # ค่าจริง prod web (gitignored)
│   └── .env.prod.mobile         # ค่าจริง prod mobile (gitignored)
├── logitrack-web/
└── logitrack-mobile/
```
