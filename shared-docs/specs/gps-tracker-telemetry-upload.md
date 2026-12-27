# Spec: GPS tracker telemetry upload — sample every 2 s, send a batch every 30 s

> **Status:** ✅ Done — code complete 2026-12-01 (uncommitted, undeployed); **on-truck verification T9 still pending** (AC1–AC4, AC6 device side, AC11)
> **Owner:** Samart Kas
> **Created:** 2026-12-01
> **Domain:** fleet / GPS (logitrack-firmware + Cloud Functions + Security Center)
> **Related:** [ADR 0033](../adr/0033-gps-tracker-telemetry-ingest.md) (ฝั่ง Firebase) · [ADR 0034](../adr/0034-gps-tracker-on-the-go-stack.md) (บน `mv-go`: Go `POST /public/v1/gps/tracks?d={imei}`) · firmware 0.4.0 · web 3.7.3 · `logitrack-firmware` v0.3.0 (`fdb20378`, `4b3a4708`) · `functions/src/cartrack.ts` (`vehicle_locations` pattern) · `functions/src/tripEvidence.ts` (public `onRequest` + token pattern) · `database-migration-plan.md` (`vehicle_locations` stays in Firestore) · ADR 0007 (mobile release / version pattern) · ADR 0031 (P&L km — future consumer)

---

## 1. Problem & Goal (ทำไมต้องทำ)
เครื่อง GPS ในรถ (ESP32-S3 + SIMCom A7608SA-H, ซิม AIS) จับพิกัดได้แล้ว แต่**ยังส่งเข้า LogiTrack ไม่ได้เลย** — ตอนนี้ดูได้แค่ผ่าน WiFi หน้าเครื่อง. ตำแหน่งรถในระบบมีจาก Cartrack อย่างเดียว (ทุก 3 นาที เก็บแค่ตำแหน่งล่าสุด ไม่มีประวัติเส้นทาง).

**เป้าหมาย:** เครื่องเก็บพิกัด **ทุก 2 วินาที** และส่งเป็นชุด **ทุก 30 วินาที** ผ่านเน็ตมือถือ → platform เก็บ **ประวัติเส้นทางครบ** (เป็นฐานของ route replay และ km จริงใน P&L ในรอบถัดไป) และแสดง**ตำแหน่งล่าสุดบนแผนที่ dashboard เดิม**. เน็ตหาย/ไฟดับต้องไม่ทำให้ข้อมูลหาย.

## 2. Scope
**In scope:**
- **Firmware:** sampler 2 s, โหมดจอด (ลดอัตรา), ส่งชุดทุก 30 s ผ่าน HTTPS, คิวค้างส่งที่รอดไฟดับ (LittleFS), device id = IMEI, ตั้ง key/URL ผ่านหน้าเว็บในเครื่อง, ส่งสถานะเครื่องไปกับทุกชุด, bump เป็น **0.4.0**
- **Cloud Function** `ingestGpsTrack` (HTTP `onRequest`) — ตรวจ device key, validate, เขียนประวัติแบบ idempotent, อัปเดตตำแหน่งล่าสุด
- **Firestore:** `gps_devices`, `gps_device_keys`, `gps_tracks` (ใหม่) + เขียน `vehicle_locations` (เดิม) ด้วย doc ของเราเอง
- **Web admin:** หน้า Security Center → **GPS Devices** (ลงทะเบียนเครื่อง, ผูกรถ, ออก/หมุน key, ปิด/เปิด, ดูสถานะ) + callables 3 ตัว
- แผนที่ dashboard แสดงรถจากเครื่องเราได้ทันที (ใช้ field ชุดเดียวกับ Cartrack) + ป้ายแหล่งที่มา

**Out of scope (ทำทีหลัง / ไม่ทำ):**
- หน้า **route replay** (เลือกรถ + วัน → เส้นทาง) — ข้อมูลและ index พร้อมแล้วในรอบนี้
- **km จริงต่อเที่ยว** เข้า P&L / ผูกจุดกับ `trip_records` (ADR 0031 ยังใช้ fill-to-fill)
- geofence / แจ้งเตือนถึงจุด, ส่งทันทีตาม event (ถึง/ออก), โหมด Live ตามคำขอ
- ignition sense (ต่อสาย ACC) — รอบนี้ใช้ "เคลื่อนที่/จอด" จาก GPS แทน
- OTA firmware update, retention/TTL ของ `gps_tracks`, multi-tenant (`tenantId`) — ดู §9
- MQTT / broker — ใช้ HTTPS ตรงเข้า Cloud Function (ไม่มี infra ใหม่)
- แอปมือถือ — ไม่แตะ

## 3. Requirements

**Functional — Firmware**
- **R1. Sampling (moving):** ขณะเคลื่อนที่ บันทึก 1 จุดทุก **2 s** เฉพาะเมื่อ GNSS fix valid. จุด = `{t, lat, lng, speedKmh, courseDeg, hdop, sats}`; `t` = เวลา **UTC จาก GNSS** (ไม่ใช้ `millis()` / นาฬิกาโมดูล). ไม่มี fix หรือวันที่ GNSS ไม่ valid → ไม่บันทึกจุด (ไม่ใช้พิกัดจากเสา CLBS เป็นจุดเส้นทาง).
- **R2. โหมดจอด:** เข้า **parked** เมื่อ speed < 3 km/h **และ** ระยะจากจุด anchor < 30 m ต่อเนื่อง **60 s** → บันทึก 1 จุด/**60 s**, ส่งทุก **5 นาที**. กลับเป็น **moving** ทันทีเมื่อ speed ≥ 5 km/h หรือห่าง anchor > 50 m → กลับเป็น 2 s และรอบส่งถัดไปห่างไม่เกิน 30 s (ไม่รอครบ 5 นาที). ค่า threshold ทั้งหมดเป็นค่าคงที่ตัวเดียวในโค้ด.
- **R3. ส่งเป็นชุด:** ทุก **30 s** (moving) / **300 s** (parked) ปิดชุดปัจจุบันเข้าคิวแล้วส่ง. ชุดที่ไม่มีจุดเลย (ไม่มี fix) ยังส่งเพื่อรายงานสถานะ (heartbeat) แต่**ไม่**ถูกเก็บเป็นประวัติ. *(as built: รอบ 30 s ใช้เมื่ออยู่โหมด moving **และ** มีจุดบันทึกภายใน 60 s ล่าสุด นอกนั้น (จอด หรือไม่มีพิกัด) ใช้ 5 นาที; ออกตัวจากจอด → ปิดชุดและส่งภายใน 30 s; ชุดที่ใกล้เต็ม (≥ 60 จาก 64 จุด) ปิดก่อนเวลาได้)*
- **R4. ส่งระหว่างเก็บต้องไม่ทำให้จุดหาย:** การส่ง (ที่อาจบล็อก AT หลายวินาที) ต้องไม่ทำให้ช่องว่างระหว่างจุดเกิน 1 รอบ sample (≤ 4 s ขณะ moving มี fix).
- **R5. คิวค้างส่ง:** ชุดที่ปิดแล้ว (ทุก 30 s / 5 นาที) ลง **LittleFS ทันที** — ไฟดับ/รีบูตแล้วส่งต่อได้; เฉพาะชุดที่กำลังเก็บอยู่ใน RAM (ปกติ ≤ 30 s ขณะวิ่ง; ได้ถึง 5 นาทีเมื่อจอด/ไม่มีพิกัด — ไฟดับ = ช่วงนั้นหาย). ความจุ ≥ **72 ชม.** ของการวิ่งต่อเนื่อง (cap `2600*1024` = 2,662,400 bytes). คิวเต็ม → ทิ้ง**ชุดเก่าสุด** (ทีละ segment) และนับ `droppedBatches`. *(as built: ไม่ mirror ใน PSRAM — flash เป็นคิวตัวเดียว ง่ายกว่าและทนไฟดับเท่ากัน)*
- **R6. ส่งของค้าง:** เมื่อเน็ตกลับ ส่ง oldest-first หลายชุดต่อ request (≤ **30** ชุด และ body ≤ **24 KB** — as built: ลดจาก 40 / 48 KB เพื่อให้ NMEA ที่ไหลเข้าระหว่างเขียน body ~2 วิพอดี RX buffer 16 KB), ลบออกจากคิวเมื่อ server ตอบ 200 (= จัดการครบทุกชุดใน request). 5xx / timeout / ไม่มีเน็ต → backoff (30 s → 60 s → … สูงสุด 5 นาที). `400` → ทิ้ง**ทุกชุดใน request นั้น**และ log (กันวนส่งซ้ำไม่จบ). `401/403` → หยุดส่ง (เก็บคิวไว้) และแสดงบนหน้าเว็บในเครื่อง, ลองใหม่ทุก 15 นาที.
- **R7. ตัวตนเครื่อง:** `deviceId` = IMEI จาก `AT+CGSN` (อ่านครั้งแรกหลังโมดูลตอบ, เก็บใน NVS).
- **R8. Provisioning:** หน้าเว็บในเครื่อง (WiFi hotspot เดิม) `/settings` มีฟอร์มตั้ง **device key** และ **ingest URL** → เก็บใน NVS (`Preferences`, namespace `uplink`). key **ไม่แสดงเต็ม** ทั้งบน Serial และหน้าเว็บ (โชว์ 4 ตัวท้าย). ค่า default ของ URL มาจาก build flag (`secrets.h` สำหรับเครื่อง dev บนโต๊ะ). กฎของฟอร์ม (as built):
  - **URL:** ต้องขึ้นต้นด้วย `https://` และยาวไม่เกิน 200 ตัวอักษร (เว้นว่าง = ล้าง URL เครื่องหยุดส่ง).
  - **key:** ยาว 16–256 ตัวอักษร; เว้นว่าง = ใช้ key เดิม. ทั้ง URL และ key ใช้ได้เฉพาะ ASCII ที่พิมพ์ได้ ไม่มีช่องว่าง, `"` หรือ `\`.
  - **เปลี่ยน URL** ขณะเคยตั้ง key ไว้ ต้องกรอก key ในครั้งเดียวกัน (key ที่กรอกจะแทนของเดิม ไม่ได้นำไปเทียบ จึงไม่มีการส่ง key เดิมไปยัง URL ใหม่). การล้าง URL ไม่ต้องกรอก.
  - **สวิตช์ 4G เปิด/ปิด** (ฟอร์มแยกในหน้าเดียวกัน): ปิดต้องกรอก key ให้ตรงถ้าตั้งไว้แล้ว, เปิดไม่ต้อง, จำค่าข้ามรีบูต. ปิดแล้วเครื่องยังเก็บจุดลงคิว แต่ไม่ส่ง และไม่มี A-GNSS / เวลาเครือข่าย / พิกัดจากเสา.
  - การถาม key เป็นการกันกดพลาด ไม่ใช่ขอบเขตความปลอดภัย: ผู้ที่เข้า hotspot ได้ยังล้าง URL หรือกรอก key อื่นทับได้.
- **R9. สถานะเครื่องในทุก request:** `fw` (`FW_VERSION_FULL`), `vbat`, `vbatMin`, เกรด GPS/4G (0–4), `rsrp`, `modemDrops`, `backlog` (จำนวนชุดค้าง), `droppedBatches`, `mode` (moving/parked), `uptimeS`, `bootReason`.
- **R10. หน้าเว็บในเครื่อง + Serial** แสดงสถานะ upload: ส่งสำเร็จล่าสุดเมื่อไร, backlog, HTTP status/ข้อผิดพลาดล่าสุด, โหมด.

**Functional — Platform**
- **R11. Auth:** `ingestGpsTrack` ต้องมี device id (`X-Device-Id` header **หรือ** `?d=<imei>` — as built: firmware ใช้ query เพราะ `AT+HTTPPARA="USERDATA"` รับ header เดียวได้แน่นอน) + `Authorization: Bearer <key>`; เทียบ `sha256(key)` กับ `gps_device_keys/{imei}.keyHash` แบบ `timingSafeEqual`. ไม่พบ/ไม่ตรง → `401`; `gps_devices.status == "disabled"` → `403`. ไม่ใช้ App Check (อุปกรณ์ไม่มี) — key คือ access control (pattern เดียวกับ `tripEvidence`).
- **R12. Validate:** payload `v == 1`; ทุกจุด lat ∈ [-90,90], lng ∈ [-180,180], `t` ∈ [now − 30 วัน, now + 5 นาที], จุดในชุดเรียงตามเวลา, ≤ 300 จุด/ชุด; ชุดที่ไม่ผ่าน → ปฏิเสธ**เฉพาะชุดนั้น** (อยู่ใน `rejected[]` พร้อมเหตุผล) ชุดอื่นใน request ยังรับ.
- **R13. Idempotent:** แต่ละชุดเป็น 1 doc ใน `gps_tracks` id = `{imei}_{tFirstSeconds}` ใช้ `create()`; ถ้ามีอยู่แล้วถือว่า accepted (ส่งซ้ำหลัง timeout ไม่สร้างข้อมูลซ้ำ).
- **R14. truckId ตรึงตอนรับ:** `gps_tracks.truckId` = `gps_devices.truckId` ณ เวลารับ (ย้ายเครื่องไปรถอื่นภายหลังไม่เปลี่ยนประวัติเดิม). เครื่องที่ยังไม่ผูกรถ → เก็บ `truckId: null` ได้ แต่ไม่อัปเดต `vehicle_locations`.
- **R15. ตำแหน่งล่าสุด:** อัปเดต `vehicle_locations/lt_{imei}` (shape เดียวกับ Cartrack: `lat, lng, speed, heading, engineOn, licensePlate, truckId, lastGPSTime, updatedAt` + `source: "logitrack_gps"`, `deviceId`, `moving`) **เฉพาะเมื่อจุดใหม่สุดใหม่กว่า `lastGPSTime` ที่เก็บอยู่** (ส่งของค้างย้อนหลังต้องไม่ดึงหมุดถอยหลัง) — ทำใน transaction. `engineOn` = `moving` (proxy จนกว่าจะมี ignition sense).
- **R16. สถานะเครื่อง:** ทุก request ที่ auth ผ่าน (รวม heartbeat) อัปเดต `gps_devices/{imei}`: `lastSeenAt`, `fwVersion`, `lastStatus{…R9}`.
- **R17. Response:** `200 {ok, accepted:[docId], rejected:[{index, reason}], serverTime}`. firmware ดูแค่ HTTP status ไม่อ่าน body: `200` = server จัดการครบทุกชุดแล้ว เครื่องจึงลบ**ทุกชุดที่ส่งใน request** ทั้งที่ accepted และ rejected (R6). `accepted` / `rejected` เป็นข้อมูลรายงานผล; ชุด rejected คือไม่ผ่าน validation (R12) และถูกบันทึกใน log ฝั่ง server — ไม่ส่งซ้ำ. บน `mv-go` (ADR 0034) เขียนใน DB transaction เดียว: เขียนไม่สำเร็จจะไม่ตอบ `200` และเครื่องส่งชุดเดิมใหม่.
- **R18. หน้า GPS Devices** (`/app/security-center/gps-devices`, capability `security_manage_gps_devices`, Admin): ตาราง IMEI / ชื่อเรียก / ทะเบียนรถ / fw / last seen (badge **stale** เมื่อ > 10 นาที) / vbat / เกรดสัญญาณ / backlog / สถานะ; ปุ่ม **ลงทะเบียน** (IMEI + ชื่อ + รถจาก fleet) → แสดง key **ครั้งเดียว** พร้อมปุ่มคัดลอก; **หมุน key**; **เปลี่ยนรถ**; **ปิด/เปิด** เครื่อง.
- **R19. Callables (admin; as built: `enforceAppCheck: false` + ตรวจ auth/admin claim เอง — pattern เดียวกับ admin callables อื่นที่เว็บเรียก เช่น `renameTripRecord`):** `registerGpsDevice`, `rotateGpsDeviceKey` (คืน key ใหม่ครั้งเดียว, key เดิมใช้ไม่ได้ทันที), `updateGpsDevice` (label / truckId / status). key = 32 byte สุ่ม (`crypto.randomBytes`) base64url; เก็บแค่ hash.
- **R20. แผนที่ dashboard:** รถจากเครื่องเราขึ้นบน `DashboardVehicleMapClient` โดยไม่ต้องแก้ query; popup แสดงป้ายแหล่งที่มา (LogiTrack GPS / Cartrack).

**Non-functional**
- **N1. i18n:** ทุกข้อความบนหน้า GPS Devices + ป้ายแผนที่ มีทั้ง `en` และ `th` จำนวนคีย์เท่ากัน.
- **N2. ความปลอดภัย:** key ไม่ถูกเก็บ plaintext ที่ใดใน Firestore/log; `gps_device_keys` อ่าน/เขียนจาก client ไม่ได้ (`if false`); repo เป็น public → key/URL prod ห้ามอยู่ในไฟล์ที่ track (เฉพาะ `secrets.h` ที่ gitignore หรือ NVS).
- **N3. Data budget:** วัดจริงจากยอดใช้เน็ตของซิม (แอป/USSD ของ AIS) ช่วงทดสอบ 1 วัน — firmware นับได้แค่ byte ระดับแอป (`bytesUp` บน `/api/uplink`, ไม่รวม TLS) — แล้วรายงานต่อเครื่อง/เดือน (ขณะ 10 ชม. วิ่ง + 14 ชม. จอด/วัน). เป้า **≤ 300 MB/เครื่อง/เดือน**; ถ้าเกิน → เปลี่ยนเป็น TLS socket ค้าง (`AT+CCH*` + HTTP keep-alive) แทน `AT+HTTP*` (ดู §8).
- **N4. ต้นทุน Firestore:** ≈ 3 writes ต่อ request (1 track doc + `vehicle_locations` + `gps_devices`) → ≈ 125k writes/เครื่อง/เดือน (~$0.25). ไม่มี listener บน `gps_tracks`.
- **N5. Latency:** จุดล่าสุดขึ้นแผนที่ภายใน ≤ 45 s หลังเกิด (moving, เน็ตปกติ).
- **N6. ความทนทาน:** ถอดไฟเครื่องขณะมีของค้าง แล้วเสียบใหม่ → ของค้างส่งครบ ไม่มีชุดซ้ำใน `gps_tracks`.

## 4. Design

**Wire contract — `POST https://asia-southeast1-<project>.cloudfunctions.net/ingestGpsTrack`** (payload v1; เปลี่ยนจนของเก่าใช้ไม่ได้ = bump major ของ firmware ตาม `platformio.ini`)

> **ปลายทางบน Go (`mv-go`, [ADR 0034](../adr/0034-gps-tracker-on-the-go-stack.md)):** `POST /public/v1/gps/tracks?d={imei}` — payload v1 และ device key ชุดเดิม เปลี่ยนแค่ URL ใน NVS. ส่วน Cloud Function / Firestore ในเอกสารนี้คงไว้เป็นประวัติฝั่ง Firebase.

```
Headers: Content-Type: application/json
         X-Device-Id: 861234567890123
         Authorization: Bearer <deviceKey>
Body:
{
  "v": 1,
  "fw": "0.4.0+1a2b3c4d",
  "status": { "vbat": 3.75, "vbatMin": 3.71, "gps": 4, "net": 3, "rsrp": -88,
              "modemDrops": 0, "backlog": 0, "droppedBatches": 0,
              "mode": "moving", "uptimeS": 5421, "bootReason": "power-on" },
  "batches": [
    { "mode": "moving",
      "pts": [[1764583201, 13.756331, 100.501765, 42.5, 181.0, 0.9, 16], ...] }
  ]                       // pts = [tUnixSec, lat, lng, speedKmh, courseDeg, hdop, sats]
}
Response 200:
{ "ok": true, "accepted": ["861234567890123_1764583201"], "rejected": [], "serverTime": 1764583232 }
```
ใช้ array แบบ compact บนสาย (ลด byte); server แปลงเป็น map ตอนเก็บ.

**Data model (Firestore)** — ทั้งหมดเขียนโดย Admin SDK เท่านั้น
- `gps_devices/{imei}` (ใหม่): `imei`, `label`, `truckId: string|null`, `truckLicensePlate` (denormalized), `status: "active"|"disabled"`, `createdAt`, `createdBy`, `keyRotatedAt`, `lastSeenAt`, `fwVersion`, `lastStatus{…R9}`
- `gps_device_keys/{imei}` (ใหม่, แยกเพื่อไม่ให้ hash หลุดไปกับ list): `keyHash` (sha256 hex), `updatedAt`
- `gps_tracks/{imei}_{tFirstSec}` (ใหม่): `deviceId`, `truckId|null` (ตรึง), `truckLicensePlate`, `dateStr` (`YYYY-MM-DD` เวลาไทยของจุดแรก), `firstAt`, `lastAt` (Timestamp), `pointCount`, `mode`, `fwVersion`, `receivedAt`, `points: [{t: Timestamp, lat, lng, spd, crs, hdop, sats}]`
- `vehicle_locations/lt_{imei}` (collection เดิม, doc ใหม่): ดู R15 — prefix `lt_` กันชนกับ doc id ตัวเลขของ Cartrack
- **Index** (`firestore.indexes.json`): `gps_tracks` — `truckId ASC, firstAt ASC` และ `deviceId ASC, firstAt ASC` (สำหรับ replay รอบหน้า; เพิ่มตอนนี้เพราะ query ทีหลังจะล้มเงียบถ้าไม่มี index — บทเรียน #48)

**Cloud Functions**
- `functions/src/gpsIngest.ts` (ใหม่): `ingestGpsTrack = onRequest({ region: "asia-southeast1", memory: "256MiB", timeoutSeconds: 30 })` — method POST เท่านั้น, body ≤ 64 KB, auth (R11) → validate (R12) → `create()` ต่อชุด (R13) → transaction `vehicle_locations` (R15) → update `gps_devices` (R16)
- `functions/src/gpsDevices.ts` (ใหม่): callables `registerGpsDevice`, `rotateGpsDeviceKey`, `updateGpsDevice` (`onCall`, region asia-southeast1, ตรวจ admin เหมือน callable admin ตัวอื่น); register ตรวจรูปแบบ IMEI (15 หลัก + Luhn), ซ้ำ → error; เปลี่ยนรถ → อัปเดต `truckLicensePlate` + ลบ `vehicle_locations/lt_{imei}` เพื่อไม่ให้หมุดเก่าค้างชื่อรถเดิม
- `functions/src/core/gpsTrack.ts` (ใหม่, pure + test): `parseIngestBody`, `validateBatch`, `trackDocId`, `bangkokDateStr`, `hashDeviceKey`
- **ไม่แตะ billing** — ไม่ต้อง sync `billingCompute.ts`
- DB อยู่ asia-southeast3 ไม่มี Firestore trigger — ทุกอย่างทำใน request เดียว (ตรงกับข้อจำกัดเดิม)

**Firmware (`logitrack-firmware`)**
*(as built — แยก `track_buffer` ที่วางไว้เป็น 2 ไฟล์ เพื่อให้ส่วน pure ทดสอบบน PC ได้)*
- `src/gps_web/track.{h,cpp}` (ใหม่, ไม่พึ่ง Arduino): `TrackPoint` (จำนวนเต็ม, 18 B/จุดบน flash), `epochFromUtc`, `parseRmc`, `Sampler` (moving/parked, R1–R2; ออกตัว = เร็ว ≥ 5 km/h **2 ครั้งติด** หรือห่าง > 50 m — กัน GPS แกว่งครั้งเดียว), `TrackBatch` (≤ 64 จุด), encode/decode record, `appendBatchJson` — test: `test/host/track_test.cpp` (g++ บน PC)
- `src/gps_web/track_queue.{h,cpp}` (ใหม่): คิว segment บน LittleFS (`/q/NNNNNNNN.bin` ≤ 32 KB ต่อไฟล์ + `/q/head`), `push` / `peek` / `commit`, cap 2.6 MB ทิ้ง segment เก่าสุด, scan ตอนบูตหยุดที่เศษเสีย
- `src/gps_web/uplink.{h,cpp}` (ใหม่): สร้าง JSON (status + ชุด), ส่ง, ตีความ status (R6), backoff, สถานะสำหรับหน้าเว็บ (`json()`) / Serial (`summary()`); นับ byte ระดับแอป (N3)
- `src/gps_web/sim7600.{h,cpp}`: `imei()` (`AT+CGSN`), `httpPost()` (`AT+HTTPINIT/HTTPPARA URL,CONTENT,USERDATA,SSLCFG/HTTPDATA/HTTPACTION/HTTPREAD/HTTPTERM` + `AT+CSSLCFG` sslversion/authmode 0/SNI), `waitLine()`; UART RX buffer 4 KB → 16 KB; key ไม่ลง `lastFailure()`
- **แหล่งจุด (R4):** NMEA `RMC` (ไหลเข้า handler ระหว่างรอทุกคำสั่ง AT รวมตอน `httpPost`) + `AT+CGPSINFO` ทุก 2 s เป็นแหล่งสำรอง — sampler ข้ามเวลาซ้ำ; HDOP/ดาวเทียมจาก GGA ล่าสุด (`SatelliteTracker`). handler แตะแค่ sampler + ชุดใน RAM; ปิดชุด/เขียน flash ทำใน `loop()` เท่านั้น
- `src/gps_web/main.cpp`: `recordPoint` / `closeBatch` / `trackTick` / `canUpload` (เน็ตพร้อม + socket ไม่ถูก AGPS/LBS/NTP ใช้), หน้า `/settings` (R8), `/api/uplink` + แถว "ส่งเข้า LogiTrack" บนหน้า index (R10), log `[uplink]` / `[status] track` บน Serial
- `include/secrets.example.h`: `INGEST_URL_DEFAULT`, `DEVICE_KEY_DEFAULT` (ว่าง)
- `platformio.ini`: `custom_fw_version = 0.4.0`; `board_build.partitions = default_16MB.csv` (มี LittleFS ~3 MB) + `board_build.filesystem = littlefs`
- ความจุ R5: 72 ชม. × 120 ชุด/ชม. × (4 + 15 × 18 B) ≈ 2.4 MB → cap 2.6 MB ใน partition LittleFS 3.375 MB (`default_16MB.csv`)

**Web (Next.js)**
- `app/app/security-center/gps-devices/page.tsx` (ใหม่) — wrap `PagePermissionGuard`
- `features/gps-devices/api/gpsDevices.ts` (ใหม่) — อ่าน `gps_devices` + เรียก callables
- `features/gps-devices/components/{GpsDeviceTable,RegisterGpsDeviceDialog,DeviceKeyRevealDialog}.tsx` (ใหม่) — เลือกรถใช้ `TruckPlateField` เดิม; Select ใน Dialog ใช้ `z-[1005]` + `position="popper"`; ฟอร์มผูก shared `onInvalid` (ADR 0004)
- `lib/collections.ts`: `GPS_DEVICES`, `GPS_TRACKS` (ไม่ export `gps_device_keys` ให้ client)
- `features/dashboard/components/DashboardVehicleMapClient.tsx`: อ่าน `source` → ป้ายในป๊อปอัป (R20)
- capability `security_manage_gps_devices` (Admin): `lib/capabilities.ts` (นิยาม + label + ROUTE_CAPABILITIES), `lib/roles.ts`, `components/security-center-sidebar.tsx`, roles matrix page
- i18n: namespace ใหม่ `context/locales/{en,th}/gpsDevices.ts` + ลงทะเบียนใน `context/locales/index.ts`; `securityCenter.gpsDevices` (เมนู) + capability label; `dashboard.vehicleMap.source.{logitrackGps,cartrack}`

**Mobile (Flutter):** ไม่แตะ — ไม่ bump `pubspec.yaml`. Web bump **3.7.2 → 3.7.3** (5 ไฟล์ web; as built: patch ตามแนวเดียวกับ 3.7.1/3.7.2 ที่เป็นฟีเจอร์ web-only — minor = รุ่นร่วม web+mobile)

**Firestore Rules**
```
match /gps_devices/{imei}      { allow read: if isWebAdmin(); allow write: if false; }
match /gps_device_keys/{imei}  { allow read, write: if false; }
match /gps_tracks/{trackId}    { allow read: if isWebAdmin(); allow write: if false; }
// vehicle_locations: ไม่เปลี่ยน (Admin SDK ข้าม rules)
```

## 5. Affected files
**Firmware:** `platformio.ini`, `include/secrets.example.h`, `src/gps_web/main.cpp`, `src/gps_web/sim7600.{h,cpp}`, ใหม่ `src/gps_web/track.{h,cpp}`, `src/gps_web/track_queue.{h,cpp}`, `src/gps_web/uplink.{h,cpp}`, `test/host/track_test.cpp`
**Functions:** ใหม่ `functions/src/gpsIngest.ts`, `functions/src/gpsDevices.ts`, `functions/src/core/gpsTrack.ts` (+ `gpsTrack.test.ts`); `functions/src/index.ts`
**Web:** ใหม่ `app/app/security-center/gps-devices/page.tsx`, `features/gps-devices/**`, `validate/gpsDeviceSchema.ts` (+ test), `context/locales/{en,th}/gpsDevices.ts`; แก้ `lib/collections.ts`, `lib/capabilities.ts`, `components/security-center-sidebar.tsx` (as built: `lib/roles.ts` ไม่ต้องแก้ — admin = `"*"`), `app/app/security-center/roles/page.tsx`, `context/locales/index.ts`, `context/locales/{en,th}/securityCenter.ts`, `context/locales/{en,th}/dashboard*.ts`, `features/dashboard/components/DashboardVehicleMapClient.tsx`, `firestore.rules`, `firestore.indexes.json`, web `package.json` ×n (version)
**Docs:** ADR ใหม่ (device key + wire contract + 2 s/30 s/parked), `.vibe-rules.md` (collections table + Change Log + Confirmed Pattern), `CLAUDE.md` handover

## 6. Task breakdown
- [x] T1. ADR 0033 [`0033-gps-tracker-telemetry-ingest.md`](../adr/0033-gps-tracker-telemetry-ingest.md) (เลขเดิมบน main คือ 0032; 0030 ถูกใช้บน branch อื่น) + index ใน `adr/README.md`
- [x] T2. `functions/src/core/gpsTrack.ts` + `gpsTrack.test.ts` (19 tests)
- [x] T3. `gpsIngest.ts` (R11–R17) + `gpsDevices.ts` callables (R19) + export ใน `index.ts`; functions `tsc` + build ผ่าน
- [x] T4. `firestore.rules` + `firestore.indexes.json` (+2 index); `lib/collections.ts`
- [x] T5. Web: capability (constants + label + route + roles matrix + sidebar + i18n label) + หน้า GPS Devices + dialogs (R18) + ป้ายแหล่งที่มา/วิ่ง-จอดบนแผนที่ (R20)
- [x] T6. i18n en + th — `gpsDevices` 62 = 62 คีย์, `securityCenter` +3, `dashboard` +4
- [x] T7. Firmware: `imei()`, partition + LittleFS, `track` + `track_queue` (R1, R2, R5) — state machine ทดสอบบน PC (`test/host/track_test.cpp`)
- [x] T8. Firmware: `uplink` (R3, R6, R9) + `/settings` + `/api/uplink` + แถวสถานะ (R8, R10); fw → 0.4.0; `pio run` gps-web + board-test ผ่าน
- [ ] T9. ทดสอบบนเครื่องจริงกับ **dev project**: R4 gap, N3 byte count, N5 latency, N6 ถอดไฟ — **ยังไม่ได้ทำ (ต้องมีบอร์ด + deploy dev)**
- [x] T10. bump web 3.7.3, `.vibe-rules.md` (Change Log + collections table + Confirmed Pattern), `CLAUDE.md` handover

## 7. Acceptance criteria (ตรวจรับ)
- [ ] AC1. (R1, R4) วิ่งจริง 10 นาทีมี fix → `gps_tracks` มีจุดห่างกัน 2 s ± 1 s, ไม่มีช่องว่าง > 4 s รวมช่วงที่กำลังส่ง
- [ ] AC2. (R2) จอด > 60 s → จุดห่าง 60 s และ request ห่าง 5 นาที; ออกตัว → กลับเป็น 2 s และ request ถัดไป ≤ 30 s
- [ ] AC3. (R3, R16) ในอาคารไม่มี fix → ไม่มี doc ใหม่ใน `gps_tracks` แต่ `gps_devices.lastSeenAt` เดินทุก ≤ 5 นาที
- [ ] AC4. (R5, R6, N6) ปิดวิทยุ 4G 15 นาทีระหว่างวิ่ง + ถอดไฟ 1 ครั้งระหว่างนั้น → เปิดคืนแล้วจุดของช่วงนั้นเข้าครบ (เทียบจำนวนกับ log), ไม่มี doc ซ้ำ
- [ ] AC5. (R13) ยิง request เดิมซ้ำ 2 ครั้ง → doc เดียว, response ครั้งที่ 2 ยัง `accepted`
- [ ] AC6. (R11) key ผิด → 401; เครื่อง disabled → 403; หมุน key แล้ว key เดิม → 401; firmware แสดงสถานะ auth error บนหน้าเว็บในเครื่อง
- [ ] AC7. (R12) request มี 3 ชุด โดยชุดที่ 2 มี lat = 95 → `accepted` 2, `rejected` 1 พร้อมเหตุผล
- [ ] AC8. (R14, R15) ส่งของค้างย้อนหลังหลังตำแหน่งปัจจุบัน → หมุดบนแผนที่ไม่ถอยหลัง; ย้ายเครื่องไปรถอื่น → track เก่ายังเป็น `truckId` เดิม
- [ ] AC9. (R18–R20) Admin ลงทะเบียนเครื่อง → เห็น key ครั้งเดียว (ปิด dialog แล้วดูอีกไม่ได้) → ใส่ในเครื่อง → รถขึ้นแผนที่ dashboard พร้อมป้าย "LogiTrack GPS" ภายใน N5; role อื่นเข้า URL หน้า GPS Devices ไม่ได้
- [ ] AC10. (N2) ค้นใน Firestore / Cloud Logging / Serial log ไม่พบ key แบบเต็ม
- [ ] AC11. (N3) รายงานตัวเลข MB/เครื่อง/วัน จากตัวนับจริง แนบใน Change Log
- [x] AC12. (N1) คีย์ `gpsDevices` en = th (62/62); web `tsc --noEmit` ผ่าน, eslint 0 errors (3 warnings แบบเดียวกับไฟล์เดิม), vitest 494/494; functions `tsc` + build ผ่าน; `pio run` gps-web + board-test ผ่าน; host test `track_test` ผ่าน

> **สถานะการตรวจ (2026-12-01):** AC12 ผ่าน. AC5 / AC7 / AC10 ฝั่ง server ตรวจระดับ unit แล้ว (`validateBatch`, `trackDocId`, `deviceKeyMatches`, ไม่มี key ใน log ของ functions) แต่ยังไม่ได้ยิงจริง. AC1–AC4, AC6 (ฝั่งเครื่อง), AC8, AC9, AC11 ต้อง deploy dev + บอร์ดจริง (T9).

## 8. Risks & rollback
| Risk | Mitigation / rollback |
|------|----------------------|
| `AT+HTTP*` ทำ TLS handshake ใหม่ทุก request → data เกินงบ (ประเมิน ~6 KB/ครั้ง ≈ 200+ MB/เดือน) | วัดจริงใน T9 (N3); เกินงบ → เปลี่ยน `uplink` เป็น TLS socket ค้าง `AT+CCH*` + HTTP/1.1 keep-alive (contract ไม่เปลี่ยน, server ไม่ต้องแก้) |
| NMEA ไหลปนคำตอบ `AT+HTTPREAD` บน UART เดียวกัน → parse ack ผิด / จุดหาย (R4) | `Sim7600` แยก NMEA ออกจาก AT อยู่แล้ว — ทดสอบด้วยเครื่องจริง; ถ้ายังปน → ปิด NMEA output ระหว่างส่ง แล้วเติมจุดจาก `AT+CGPSINFO` หรือเพิ่ม UART RX buffer |
| ESP32 loop บล็อกระหว่างส่ง → web server ในเครื่องค้างชั่วคราว | ยอมรับได้ (หน้าเว็บใช้ตอนติดตั้ง); ถ้าเป็นปัญหาย้าย uplink ไป FreeRTOS task แยก |
| Flash สึกจากการเขียนคิวทุก 30 s | LittleFS มี wear leveling; เขียนต่อชุด (~2,880 ครั้ง/วันสูงสุด) บน partition ~3 MB อยู่ในงบของ NOR flash หลายปี; ลดได้ด้วยการ persist เฉพาะเมื่อ backlog > 1 |
| Endpoint เปิด public → ถูกยิงมั่ว | ตรวจ header ก่อนอ่าน Firestore (ไม่มี/รูปแบบผิด → 401 ทันที), body ≤ 64 KB, `maxInstances` จำกัด; หมุน/ปิด key รายเครื่องได้ |
| รถที่มีทั้ง Cartrack และเครื่องเรา → 2 หมุด | ช่วง pilot ยอมรับได้ มีป้ายแหล่งที่มา; ตัดสินใจเรื่อง merge ทีหลัง (§9) |
| TLS ไม่ตรวจ cert ของ server (`authmode 0`) → ถ้ามี MITM บนเครือข่ายมือถือ key ของเครื่องนั้นหลุดได้ | key ใช้ได้แค่เขียนจุด GPS ของเครื่องนั้น + หมุนรหัส/ปิดรายเครื่องได้; follow-up: ฝัง root CA ของ Google (GTS Root R1/R4) ผ่าน `AT+CCERTDOWN` แล้วตั้ง `authmode 1` |
| `TrackQueue` (LittleFS) และ `httpPost` ยังไม่เคยรันบนบอร์ด — ตรวจแค่ compile | T9 ทดสอบ AC4 (ตัดเน็ต + ถอดไฟ); log `[track]`/`[uplink]` บน Serial บอกจำนวนคิว/ข้อผิดพลาดทุก 10 วิ |
| เปลี่ยน partition เป็น `default_16MB.csv` | NVS / app offset เดิม (WiFi + ค่าที่ตั้งไม่หาย) แต่ต้อง flash ผ่านสาย USB ครั้งแรก; LittleFS ถูก format อัตโนมัติตอนบูตแรก |
| Rollback | ปิดเครื่องรายตัวด้วย status `disabled` (firmware เก็บคิวไว้ ไม่หาย); ลบ export `ingestGpsTrack` แล้ว deploy functions; collection ใหม่ไม่กระทบของเดิม; `vehicle_locations/lt_*` ลบได้โดยไม่กระทบ Cartrack |

## 9. Open questions / follow-ups
- แพ็กเกจเน็ตของซิม AIS ที่ใช้จริง (MB/เดือน) — ใช้ตั้งงบ N3 ให้ตรง
- เครื่องได้ไฟแบบต่อตรงแบต (ติดตลอด) หรือผ่านกุญแจ (ดับเมื่อดับเครื่อง)? กระทบว่า "จอด" ส่วนใหญ่จะเป็น parked mode หรือเครื่องดับ — ไม่เปลี่ยน design (คิวรอดไฟดับอยู่แล้ว)
- Retention ของ `gps_tracks` (เก็บถาวร หรือ TTL เช่น 13 เดือน) — ตัดสินก่อนมีหลายเดือน
- รอบถัดไป: route replay → km ต่อเที่ยวเข้า P&L (ADR 0031) → ผูกกับ `trip_records` / geofence
- Multi-tenant (ADR 0026): ถ้า TTP ใช้เครื่อง ต้องตรึง `tenantId` บน `gps_devices` + `gps_tracks` ตอนรับ (เพิ่ม field ได้โดยไม่เปลี่ยน contract)
- ignition sense (สาย ACC เข้า GPIO) เพื่อให้ `engineOn` จริง
- สาขา `origin/mv-go` (Go + PostgreSQL): ย้าย ingest แล้วตาม [ADR 0034](../adr/0034-gps-tracker-on-the-go-stack.md) — wire contract v1 ใช้ต่อ เปลี่ยนแค่ URL ใน NVS
- **(ยังไม่ตัดสิน)** หลังช่วงไม่มีพิกัดในโหมด moving รอบปิดชุดถูกตั้งไว้ 5 นาที เมื่อ fix กลับมา ชุดแรกจะปิดเมื่อครบ 60 จุด (~2 นาที) ไม่ใช่ 30 s — เกิน N5 (≤ 45 s) ชั่วคราว: ยอมรับ หรือเปิดงานแก้ firmware?
- ตรวจ cert ของ server บนเครื่อง (ดู §8)
- หลัง deploy ต้องให้ role Admin ใน `permissions_config` มี `security_manage_gps_devices` (admin ได้ `"*"` อยู่แล้ว — role อื่นตั้งผ่าน Role Matrix)
