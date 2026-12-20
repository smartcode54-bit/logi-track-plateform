# LogiTrack Driver App (`logitrack-mobile`)

แอป Flutter ของคนขับ มี 3 flavor: `dev` (Firebase dev), `prod` (Firebase prod, build จาก `main` เท่านั้น) และ `gotest` (ทดสอบ Go API บน branch `mv-go`)

| เรื่อง | ไฟล์ |
| --- | --- |
| รัน / build / ปล่อยเวอร์ชันครบทุก flavor | [`shared-docs/runbook-run-deploy.md`](../shared-docs/runbook-run-deploy.md) หัวข้อ Mobile build & run |
| build APK ละเอียด | [`docs/BUILD_APK.md`](docs/BUILD_APK.md) |
| ต่อมือถือจริง / USB debugging / Google Sign-In | [`docs/RUN_ON_PHYSICAL_DEVICE.md`](docs/RUN_ON_PHYSICAL_DEVICE.md) |
| ปล่อยเวอร์ชัน + บังคับอัปเดต + keystore | [`docs/RELEASE_AND_FORCE_UPDATE.md`](docs/RELEASE_AND_FORCE_UPDATE.md) |

## รันเร็วๆ

### 1. Flavor `gotest` (ต่อ Go Backend — branch `mv-go`)

```powershell
# ต่อ Local Go Backend (Docker ในเครื่อง — ต้องรัน logitrack-api ไว้ก่อน)
node scripts/build-mobile-gotest.mjs --debug --local   # ที่ root (เตรียม env + adb reverse)
cd logitrack-mobile
flutter pub get
flutter run --flavor gotest --dart-define-from-file=.dart-define.gotest.json
```

- ใน VS Code เลือก Launch Config **`GO-TEST → local Go stack (debug)`** (ต่อ Local Docker) หรือ **`GO-TEST → staging (debug)`** (ต่อ `https://logi-api.showkhun.co`) ได้ทันที
- ถ้าต้องการ build Release APK + ติดตั้งลงเครื่องอัตโนมัติ ให้รันที่ root:
  - `pnpm build:mobile:gotest:local` (ต่อ Local Go Backend)
  - `pnpm build:mobile:gotest` (ต่อ Staging Go Backend)
  - ถอดสาย USB แล้วเสียบใหม่: `pnpm gotest:reverse`

### 2. Flavor `dev` (ต่อ Firebase dev)

```bash
pnpm mobile:dev        # ที่ root: copy envs/.env.go.dev.mobile → logitrack-mobile/.env.dev (mv-go: Firebase showkhun-project)
cd logitrack-mobile
flutter pub get
flutter run --flavor dev --dart-define=FLAVOR=dev
```

ต้องใส่ทั้ง `--flavor` และ `--dart-define=FLAVOR=` ทุกครั้งที่รันบน Android — `flutter run` เปล่าๆ build ไม่ผ่านเพราะโปรเจกต์มี productFlavors และต้องมี `android/app/src/<flavor>/google-services.json` (gitignored) กับ `.env.dev` + `.env.prod` อยู่ในเครื่อง

## ทดสอบบน Browser (เมื่อไม่มีอุปกรณ์หรือ Android Studio)

บน web ไม่มี flavor — แอปใช้ค่า dev (`.env.dev`) เสมอ

รันแอปบน Chrome ได้เลย ไม่ต้องมีเครื่อง Android/iOS หรือ Android Studio สำหรับรันเครื่องจำลอง:

### วิธีที่ 1: รันด้วย Chrome (แนะนำ)

```bash
cd logitrack-mobile
flutter pub get
flutter run -d chrome
```

ถ้ามีหลาย device ให้เลือกหมายเลขของ **Chrome** เมื่อ Flutter ถาม

### วิธีที่ 2: รัน Web Server แล้วเปิดใน Browser เอง

```bash
cd logitrack-mobile
flutter run -d web-server --web-port=8080
```

จากนั้นเปิดเบราว์เซอร์ไปที่ **http://localhost:8080**

### สิ่งที่ทำงานบน Web ได้

- Login, หน้า Home, เมนู, โปรไฟล์
- เปลี่ยนภาษา (EN/TH), ธีม
- หน้า Loading Phase: เลือกประเภทงาน, กรอก Trip ID, Origin/Destination, **อัปโหลดรูปจากไฟล์** (แทนกล้อง)
- OCR บน Web จะไม่รัน (มีข้อความแจ้ง); กล้อง/สแกน QR ใช้ได้บน Android/iOS เท่านั้น

### ข้อจำกัดบน Web

- **ตำแหน่ง (GPS)**: บน Browser จะขอ Location จาก browser; ถ้าไม่ให้สิทธิ์ แอปจะแสดงข้อความเกี่ยวกับตำแหน่ง
- **กล้อง / สแกน QR**: ไม่รองรับบน Web — ใช้ปุ่ม "From image" หรืออัปโหลดรูปแทน
- **การแจ้งเตือน (Push)**: อาจทำงานต่างจากบนมือถือ

### ตรวจสอบว่า Flutter รองรับ Web

```bash
flutter devices
```

ควรเห็นรายการที่มี **Chrome** หรือ **Web server** อยู่

ถ้าไม่มี ให้เปิดใช้ Web support:

```bash
flutter config --enable-web
```

---

## รันแบบเครื่องจำลอง Android (เหมือนมือถือ)

ติดตั้ง **Android Emulator** แล้วรันแอปได้เหมือนบนมือถือ: กล้อง (ใช้เว็บแคม), GPS จำลอง, สแกน QR, OCR ฯลฯ

### ขั้นตอนที่ 1: ติดตั้ง Android Studio

1. ดาวน์โหลด: [developer.android.com/studio](https://developer.android.com/studio)
2. ติดตั้ง แล้วเปิด Android Studio
3. ไปที่ **More Actions** → **SDK Manager** (หรือ **Tools** → **SDK Manager**)
   - แท็บ **SDK Platforms**: เลือก **Android 14** (หรือ 13) แล้วติ๊ก **Show Package Details** แล้วเลือก **Google APIs** / **Google Play** image
   - แท็บ **SDK Tools**: ให้ติ๊ก **Android SDK Build-Tools**, **Android Emulator**, **Android SDK Platform-Tools**
4. กด **Apply** / **OK** ให้ติดตั้งครบ

### ขั้นตอนที่ 2: สร้างเครื่องจำลอง (AVD)

1. ใน Android Studio: **More Actions** → **Virtual Device Manager** (หรือ **Tools** → **Device Manager**)
2. กด **Create Device**
3. เลือกมือถือ เช่น **Pixel 6** หรือ **Pixel 7** → **Next**
4. เลือก System Image: **API 34** (Android 14) หรือ **API 33** — ถ้ายังไม่มีให้กด **Download** ข้างๆ แล้วรอโหลดเสร็จ → **Next**
5. ตั้งชื่อ AVD (เช่น `Pixel_6_API_34`) → **Finish**

### ขั้นตอนที่ 3: เปิด Emulator แล้วรัน Flutter

**วิธีที่ 1:** เปิดเครื่องจำลองก่อน แล้วค่อยรันแอป

1. ใน **Device Manager** กดปุ่ม **Play (▶)** ข้างเครื่องที่สร้างไว้
2. รอจนเครื่อง Android เปิดขึ้นมาบนหน้าจอ
3. ในเทอร์มินัลที่โฟลเดอร์ `logitrack-mobile`:

```bash
flutter devices
flutter run --flavor dev --dart-define=FLAVOR=dev
```

ถ้ามีหลาย device (เช่น Chrome + Emulator) Flutter จะถามให้เลือก — เลือกตัวที่ชื่อ **android** / **emulator**

**วิธีที่ 2:** ให้ Flutter เปิด emulator ให้ (ถ้ามี AVD เดียว)

```bash
flutter emulators
flutter emulators --launch <id ของ emulator>
flutter run -d <id ของเครื่องจาก flutter devices> --flavor dev --dart-define=FLAVOR=dev
```

เช่น ถ้า `flutter emulators` แสดง `Pixel_6_API_34`:

```bash
flutter emulators --launch Pixel_6_API_34
flutter run --flavor dev --dart-define=FLAVOR=dev
```

### ใช้กล้อง / GPS บน Emulator

- **กล้อง**: ในเมนู emulator (⋮) → **Camera** → ตั้งค่า Front/Back เป็น **Webcam** หรือ **Virtual scene** จะได้ถ่ายรูปในแอปได้
- **ตำแหน่ง (GPS)**: เมนู emulator → **Location** → ใส่ latitude/longitude (เช่น 13.7563, 100.5018 สำหรับกรุงเทพ) แล้วกด **Send** แอปจะได้ตำแหน่งจำลอง

### ตรวจสอบว่า Flutter เห็น Android

```bash
flutter doctor
```

ต้องมีเครื่องหมายถูกที่ **Android toolchain** และ **Android Studio** (หรือ Android command-line tools) ถ้ายังไม่ติดตั้งครบ `flutter doctor` จะบอกขั้นตอนเพิ่ม — ใช้ JDK 21 (JDK ที่ใหม่กว่า เช่น JBR 25 ทำให้ Gradle 8.14 ล้ม)

---

## ตรวจโค้ดก่อน commit

mobile ยังไม่มี CI — ใน `logitrack-mobile/` ให้รันเอง:

```bash
flutter analyze
flutter test
```
