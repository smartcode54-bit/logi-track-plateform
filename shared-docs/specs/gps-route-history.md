# Spec: ประวัติการเดินทาง (route history) จากเครื่อง GPS

> **Status:** ✅ Done — code complete 2026-12-01 (uncommitted, undeployed); real-data checks (AC1, AC3–AC6, AC9, AC10) pending on dev
> **Owner:** Samart Kas
> **Created:** 2026-12-01
> **Domain:** fleet / GPS (web only)
> **Related:** [ADR 0032](../adr/0033-gps-tracker-telemetry-ingest.md) · [spec gps-tracker-telemetry-upload](gps-tracker-telemetry-upload.md) (out-of-scope ข้อ "route replay" → spec นี้) · `features/dashboard/components/DashboardVehicleMapClient.tsx` (Leaflet pattern) · `firestore.rules` `canReadSecurityEvents` (capability-in-rules pattern)

---

> **mv-go (ADR 0034, 2026-12-04):** the reads are Go — `GET /v1/gps/tracks?truckId&date` (raw points of one truck for one Bangkok day, `fleet:view_gps_history`, catalog row 88, TA MG OS) and `GET /v1/gps-devices` (tracker badge). `lib/gpsHistory.ts` and its tests are kept as on main (the browser computes the route). The map is the shared Google map instead of Leaflet: direction arrows are Google's repeated polyline symbol (`utils/arrows.ts` is not ported), the truck picker is the server-searched `TruckSelect` with the trucks that carry a tracker as quick picks, and stop names come from the `['hubs']` cache.

## 1. Problem & Goal (ทำไมต้องทำ)
เครื่อง GPS ส่งเส้นทางเข้า `gps_tracks` แล้ว (จุดทุก 2 วิ ขณะวิ่ง / 60 วิ ขณะจอด) แต่ยังไม่มีที่ให้ดู — แผนที่ dashboard มีแค่ตำแหน่งล่าสุด.
**เป้าหมาย:** เลือกรถ + วัน → เห็นเส้นทางทั้งวันบนแผนที่, กม.ที่วิ่ง, เวลาวิ่ง, จุดจอดแต่ละจุด (ที่ไหน กี่โมง นานเท่าไร) และเลื่อนดูได้ว่า ณ เวลาหนึ่งรถอยู่ตรงไหน.

## 2. Scope
**In scope:**
- หน้าใหม่ `/app/gps-history` (เมนู Fleet) — เลือก **รถ + วัน (เวลาไทย)** + ช่วงเวลาภายในวัน (ไม่บังคับ)
- เส้นทางบนแผนที่ (Leaflet), จุดเริ่ม/จบ, ช่วงข้อมูลขาด (เส้นประ), จุดจอด (หมุดเลขลำดับ)
- สรุป: ระยะทาง, เวลาวิ่ง, เวลาจอด, ความเร็วสูงสุด, จำนวนจุดจอด, ช่วงข้อมูลขาด
- รายการจุดจอด (เวลาเริ่ม–จบ, นาน, ชื่อสถานที่ใกล้สุดจาก hubs ถ้าอยู่ในรัศมี) — คลิกแล้วซูมไปที่จุด
- แถบเลื่อนเวลา (slider) — หมุดรถเลื่อนตาม + แสดงเวลา/ความเร็ว ณ จุดนั้น
- capability ใหม่ `fleet_view_gps_history` + rules ให้อ่าน `gps_tracks` / `gps_devices` ตาม capability
- i18n en + th

**Out of scope (ทำทีหลัง / ไม่ทำ):**
- ซ้อนเที่ยวงาน (`trip_records` / tasks) บนแผนที่ — รอบถัดไป
- ช่วงหลายวัน (เลือกได้ทีละวัน)
- เล่นอัตโนมัติ (play/pause animation) — มีแค่ slider ลากเอง
- export (CSV/KML/GPX), km ต่อเที่ยวเข้า P&L (ADR 0031)
- แก้ไข/ลบข้อมูลเส้นทาง, mobile app, Cloud Function ใหม่ (คำนวณในเบราว์เซอร์ทั้งหมด)
- ข้อมูลจาก Cartrack (Cartrack ไม่เก็บประวัติใน `vehicle_locations`)

## 3. Requirements

**Functional**
- **R1. เลือกรถ:** combobox ค้นหาทะเบียนจาก fleet (`trucks`) — รถที่ผูกเครื่อง GPS อยู่ตอนนี้ (`gps_devices.truckId`, status ใดก็ได้) แสดงไอคอน/ป้าย "มีเครื่อง GPS" และเรียงขึ้นก่อน. ค้นตาม `gps_tracks.truckId` (ตรึงตอนรับ — ADR 0032) ดังนั้นประวัติของรถยังเห็นแม้ย้ายเครื่องออกไปแล้ว.
- **R2. เลือกวัน:** date picker วันเดียว ค่าเริ่มต้น = วันนี้ (เวลาไทย); ช่วงเวลา from–to (HH:mm) ไม่บังคับ ค่าเริ่มต้น 00:00–23:59. วันในอนาคตเลือกไม่ได้.
- **R3. โหลดข้อมูล:** query `gps_tracks where truckId == X and firstAt >= วันเริ่ม − 10 นาที and firstAt < วันจบ orderBy firstAt` (index `truckId ASC, firstAt ASC` มีแล้ว) แล้วกรองจุดรายจุดตามช่วงเวลาที่เลือก (ชุดที่เริ่มก่อนเที่ยงคืนแต่มีจุดหลังเที่ยงคืนต้องไม่หาย). เรียงจุดตามเวลา, ตัดจุดเวลาซ้ำ.
- **R4. เส้นทาง:** polyline ต่อเนื่องระหว่างจุดที่ห่างกัน ≤ 5 นาที; ห่าง > 5 นาที = **ช่วงข้อมูลขาด** วาดเป็นเส้นประบาง + ไม่นับระยะ. หมุดเริ่ม (เขียว) / จบ (แดง). แผนที่ fit bounds ตามเส้นทาง. *(เพิ่ม 2026-12-01 ตามที่เจ้าของขอ)* **ลูกศรทิศทางการวิ่ง** บนเส้นทาง ห่างกัน ~90 px บนจอ (วางใหม่ทุกครั้งที่ซูม/เลื่อนแผนที่), ไม่วางช่วงรถนิ่ง และไม่ข้ามช่วงข้อมูลขาด — `features/gps-history/utils/arrows.ts` (+5 tests).
- **R5. ระยะทาง:** ผลรวม haversine ของช่วงที่ต่อเนื่อง โดย**ไม่นับการแกว่งขณะนิ่ง** (ข้ามช่วงที่ทั้งสองจุด speed < 3 km/h และห่าง < 15 m). ช่วงข้อมูลขาดแสดงแยก "ระยะตรงระหว่างข้อมูลขาด X กม. (ไม่รวม)".
- **R5a. กรองจุดคลาดเคลื่อน (เพิ่ม 2026-12-04):** ก่อนคำนวณทุกอย่าง ตัดจุด HDOP > 5 หรือดาวเทียม < 4 ดวง (ไม่รู้ค่า = เก็บ), จุดกระโดด > 200 km/h และจุดแหลมไป-กลับ (ห่างทั้งสองข้าง > 30 m แต่สองข้างอยู่ใกล้กัน และสองขาห่างกันไม่เกิน 10 วิ — หรือ 150 วิ ถ้าทั้งสามจุดนิ่ง; ช่วงที่ยาวกว่านั้นอาจเป็นการวกกลับจริง). เส้นบนแผนที่วาดจาก `path` — จุดนิ่ง (< 3 km/h) ที่ต่อกันในรัศมี 50 m วาดที่ค่ากลาง (median) และจุดในจุดจอดวาดที่หมุดจอด; ระยะทางวัดตาม `path`. จุดจอดยังหาจากพิกัดที่วัดได้ และวางหมุดที่ค่ากลาง (median); ระยะตรงช่วงข้อมูลขาดวัดตาม `path` (ช่วงขาดในจุดจอด = 0). หน้าสรุปบอกจำนวนจุดที่กรองออก (ไม่ซ่อนเงียบ)
- **R6. จุดจอด:** ลำดับจุดที่ speed < 3 km/h และอยู่ในรัศมี 50 m จากจุดแรกของช่วง นานรวม **≥ 3 นาที** = 1 จุดจอด. ช่วงข้อมูลขาดที่ตำแหน่งก่อน–หลังห่างกัน ≤ 100 m นับรวมเป็นจุดจอดเดียวกัน (เครื่องดับ/ไม่มีสัญญาณขณะจอด). แต่ละจุด: ลำดับ, เวลาเริ่ม–จบ, ระยะเวลา, พิกัดเฉลี่ย, ชื่อสถานที่.
- **R7. ชื่อสถานที่ของจุดจอด:** hub/SOC ใน `hubs` ที่ใกล้ที่สุดภายใน **300 m** → ใช้ป้ายจาก `primaryHubLabelFromFirestoreData` (`lib/hubDisplay.ts`); ไม่มี = แสดงพิกัด + ลิงก์ Google Maps.
- **R8. สรุปวัน:** ระยะทาง (กม., ทศนิยม 1), เวลาวิ่ง (ผลรวมช่วงต่อเนื่องที่ไม่ใช่จุดจอด), เวลาจอดรวม, ความเร็วสูงสุด, จำนวนจุดจอด, เวลาเริ่ม/จบของข้อมูล, ช่วงข้อมูลขาด (จำนวน + รวมกี่นาที), จำนวนจุดข้อมูล.
- **R9. Slider เวลา:** ลากได้ตลอดช่วงข้อมูล → หมุดรถบนแผนที่อยู่ที่จุดใกล้เวลานั้นที่สุด + แสดง เวลา, ความเร็ว, ทิศ. คลิกจุดบนเส้นทาง = slider กระโดดไปเวลานั้น.
- **R10. รายการจุดจอด:** ตารางใต้แผนที่; คลิกแถว = ซูมแผนที่ไปจุดจอด + slider ไปเวลาเริ่มจอด.
- **R11. สถานะว่าง/ผิดพลาด:** ไม่มีข้อมูลวันนั้น → ข้อความ "ไม่มีข้อมูลเส้นทางของรถคันนี้ในวันที่เลือก" (+ คำใบ้ถ้ารถไม่ผูกเครื่อง GPS); query ล้ม → แสดงข้อความ error จริง (ไม่กลืน).
- **R12. URL จำค่าที่เลือก:** `?truck=<truckId>&date=YYYY-MM-DD&from=HH:mm&to=HH:mm` — refresh/แชร์ลิงก์แล้วได้หน้าเดิม.
- **R13. เข้าถึงจากที่อื่น:** ในหน้า เครื่อง GPS (Security Center) เมนู ⋯ ของเครื่องที่ผูกรถ มี "ดูประวัติการเดินทาง" → เปิดหน้านี้พร้อมรถ + วันนี้.

**Non-functional**
- **N1.** i18n ครบ `en` + `th` (namespace ใหม่ `gpsHistory`, จำนวนคีย์เท่ากัน); วันเวลาแสดงเวลาไทย.
- **N2. Performance:** วันวิ่งเต็ม (≈ 2,900 docs / 43,000 จุด) โหลด + คำนวณ + วาด ≤ 5 วิ บนเครื่องทั่วไป; วาด polyline ด้วย Leaflet canvas renderer; slider ไม่ re-render ทั้งแผนที่ (ย้ายแค่ marker).
- **N3. ต้นทุน:** 1 วัน = อ่าน ≤ ~2,900 docs (~฿0.06); ไม่มี listener (`getDocs` ครั้งเดียวต่อการกดดู).
- **N4. Pure compute:** การตัดช่วง/ระยะ/จุดจอด อยู่ใน `lib/gpsHistory.ts` (ไม่พึ่ง Firestore/React) + unit test — หน้าเว็บห้ามคำนวณซ้ำเอง.
- **N5. Security:** ไม่อ่าน `gps_device_keys`; rules ให้อ่าน `gps_tracks`/`gps_devices` เฉพาะ Admin หรือ role ที่มี `fleet_view_gps_history` ใน `permissions_config`.

## 4. Design

**Data model (Firestore)** — ไม่เพิ่ม collection/field ใหม่
- อ่าน `gps_tracks` (`truckId`, `firstAt`, `lastAt`, `points[{t,lat,lng,spd,crs,hdop,sats}]`, `mode`) — schema จาก ADR 0032
- อ่าน `gps_devices` (`truckId`, `label`, `status`) เพื่อป้าย "มีเครื่อง GPS" ใน R1
- อ่าน `trucks` (มีอยู่แล้ว, auth read) และ `hubs` (auth read) สำหรับ R7
- Index: ใช้ `gps_tracks (truckId ASC, firstAt ASC)` ที่ deploy ไปแล้ว — ไม่ต้องเพิ่ม

**Cloud Functions / billing**
- ไม่มี callable ใหม่; **ไม่แตะ billing** — ไม่ต้อง sync `billingCompute.ts`

**Pure logic — `lib/gpsHistory.ts` (+ `lib/gpsHistory.test.ts`)**
- `flattenTrackDocs(docs, fromMs, toMs): HistoryPoint[]` — รวมจุด, กรองช่วง, เรียง, ตัดซ้ำ (+ `flattenTrackDocsWithStats` ตัดจุดแม่นต่ำ/กระโดดและนับ)
- `removeSpikes(points)` — ตัดจุดแหลมไป-กลับ (R5a)
- `buildDrawPath(points, stops)` — ตำแหน่งที่วาดต่อจุด (index เดียวกับ `points`) (R5a)
- `splitSegments(points, maxGapMs = 5 min): { segments: HistoryPoint[][]; gaps: Gap[] }`
- `segmentDistanceM(points)` — haversine ข้ามการแกว่งขณะนิ่ง (R5)
- `detectStops(points, gaps, { speedKmh: 3, radiusM: 50, minDurationMs: 3 min, gapMergeM: 100 })` (R6)
- `summarizeDay(points, segments, gaps, stops)` (R8)
- `nearestPlace(lat, lng, places, maxM = 300)` (R7)
- `pointAtTime(points, tMs)` — binary search (R9)
- ค่าคงที่ทั้งหมด export เป็น constant ตัวเดียว (ปรับที่เดียว)

**Web (Next.js)**
- `app/app/gps-history/page.tsx` (ใหม่) — wrap `PagePermissionGuard` (`fleet_view_gps_history`); อ่าน/เขียน query string (R12)
- `features/gps-history/api/gpsHistory.ts` (ใหม่) — `fetchTrackDocsForDay(truckId, dateStr)`, `fetchGpsDeviceTruckIds()`
- `features/gps-history/hooks/useRouteHistory.ts` (ใหม่) — โหลด + เรียก `lib/gpsHistory.ts`
- `features/gps-history/components/` (ใหม่):
  - `RouteHistoryFilters.tsx` — truck combobox (pattern เดียวกับ `TruckPlateField` แต่ไม่ผูก FormItem) + date picker + time from/to
  - `RouteHistoryMap.tsx` + `RouteHistoryMapClient.tsx` — `next/dynamic` `ssr:false` แบบ `DashboardVehicleMap`; Leaflet `preferCanvas`, polyline ต่อช่วง, เส้นประช่วงขาด, หมุดจอดเลขลำดับ, marker slider
  - `RouteSummaryCards.tsx`, `StopsTable.tsx`, `TimeSlider.tsx`
- `features/gps-devices/components/GpsDeviceTable.tsx` — เพิ่มเมนู "ดูประวัติการเดินทาง" (R13)
- `lib/capabilities.ts` — `fleet_view_gps_history: "fleet:view_gps_history"` + label (module Fleet) + `ROUTE_CAPABILITIES["/app/gps-history"]`
- `app/app/security-center/roles/page.tsx` — แถว matrix (default ADMIN true, MANAGER true, OPERATION_STAFF true, อื่น false)
- `lib/roles.ts` — เพิ่มให้ `manager` และ `operation_staff` (ถ้า role นั้นใช้ list ไม่ใช่ `"*"`)
- `components/app-sidebar.tsx` — เมนู Fleet: "ประวัติการเดินทาง" (`nav.gpsHistory`)
- i18n: `context/locales/{en,th}/gpsHistory.ts` (ใหม่) + ลงทะเบียน `context/locales/index.ts`; `nav.gpsHistory` ใน `common.ts`; capability title/description ใน `securityCenter.ts`; `gpsDevices.actions.viewHistory`

**Mobile (Flutter)** — ไม่แตะ, ไม่ bump `pubspec.yaml`. Web bump patch (3.7.4) ตาม `project_version_bump_scope`.

**Firestore Rules**
```
function canViewGpsHistory() {
  return isWebAdmin() || (
    exists(/databases/$(database)/documents/permissions_config/$(request.auth.token.get('role', ''))) &&
    get(/databases/$(database)/documents/permissions_config/$(request.auth.token.get('role', '')))
      .data.get('capabilities', {}).get('fleet_view_gps_history', false) == true
  );
}
match /gps_devices/{imei}   { allow read: if request.auth != null && canViewGpsHistory(); allow write: if false; }
match /gps_tracks/{trackId} { allow read: if request.auth != null && canViewGpsHistory(); allow write: if false; }
// gps_device_keys: ไม่เปลี่ยน (read, write: false)
```
(หน้า Security Center → เครื่อง GPS ยัง guard ด้วย `security_manage_gps_devices` ที่ระดับหน้า; rules อ่าน `gps_devices` กว้างขึ้นได้เพราะ doc ไม่มี key)

## 5. Affected files
**ใหม่:** `lib/gpsHistory.ts`, `lib/gpsHistory.test.ts`, `app/app/gps-history/page.tsx`, `features/gps-history/{api,hooks,components}/**`, `context/locales/{en,th}/gpsHistory.ts`
**แก้:** `firestore.rules`, `lib/capabilities.ts`, `lib/roles.ts`, `app/app/security-center/roles/page.tsx`, `components/app-sidebar.tsx`, `features/gps-devices/components/GpsDeviceTable.tsx` (+ `app/app/security-center/gps-devices/page.tsx` ถ้าต้องส่ง handler), `context/locales/index.ts`, `context/locales/{en,th}/{common,securityCenter,gpsDevices}.ts`, web package versions ×5
**Docs:** `.vibe-rules.md` (Change Log + collections table แถว `gps_tracks`/`gps_devices` read + Confirmed Pattern), `CLAUDE.md` handover, ADR 0032 §Follow-ups (route replay ✓)

## 6. Task breakdown
- [x] T1. `lib/gpsHistory.ts` + tests (กรองข้ามเที่ยงคืน, ช่วงขาด, ระยะไม่นับการแกว่ง, จุดจอด รวมจุดจอดข้ามช่วงขาด, สถานที่ใกล้สุด, pointAtTime)
- [x] T2. `firestore.rules` `canViewGpsHistory` + capability (constants, label, route, roles, matrix, sidebar)
- [x] T3. `features/gps-history/api` + hook
- [x] T4. หน้า + ตัวกรอง + URL state (R1, R2, R11, R12)
- [x] T5. แผนที่ + slider + summary + ตารางจุดจอด (R4–R10)
- [x] T6. ลิงก์จากหน้า เครื่อง GPS (R13)
- [x] T7. i18n en + th (นับคีย์เท่ากัน)
- [ ] T8. verify: `tsc --noEmit` ✓, eslint 0 errors ✓, vitest 508/508 ✓; **ทดสอบกับข้อมูลจริงบน dev — ยังไม่ได้ทำ** (ต้องรัน web + เครื่องส่งอยู่)
- [x] T9. bump web 3.7.4, `.vibe-rules.md` Change Log, `CLAUDE.md` handover

## 7. Acceptance criteria (ตรวจรับ)
- [ ] AC1. (R1–R3) เลือกรถที่มีเครื่อง + วันนี้ → เส้นทางขึ้นตรงกับที่ขับจริง; รถที่ผูกเครื่องอยู่ขึ้นก่อนพร้อมป้าย
- [x] AC2. (R3) ข้อมูลที่ข้ามเที่ยงคืน: วันที่ D แสดงจุด 00:00:00–23:59:59 ของ D ครบ ไม่มีจุดของวันอื่น (unit test + ข้อมูลจริงถ้ามี)
- [ ] AC3. (R4, R5) ปิดเน็ต/ถอดไฟเครื่อง > 5 นาทีระหว่างวิ่ง → เห็นเส้นประช่วงนั้น และระยะทางไม่รวมช่วงนั้น; จอดนิ่ง 30 นาทีไม่เพิ่มระยะเกิน 0.1 กม.
- [ ] AC4. (R6, R7) จอดที่ hub ≥ 3 นาที → มีแถวจุดจอดพร้อมชื่อ hub; ติดไฟแดง 1 นาทีไม่นับเป็นจุดจอด
- [ ] AC5. (R8) ระยะทางรวมของวันทดสอบต่างจากเลขไมล์หน้าปัดไม่เกิน 5%
- [ ] AC6. (R9, R10) ลาก slider แล้วหมุดเลื่อนตาม + เวลา/ความเร็วเปลี่ยน; คลิกแถวจุดจอดแล้วแผนที่ซูมไป
- [ ] AC7. (R11, R12) วันไม่มีข้อมูล → ข้อความว่าง ไม่ error; copy URL ไปเปิดแท็บใหม่ได้หน้าเดิม
- [ ] AC8. (R13) จากหน้า เครื่อง GPS เมนู "ดูประวัติการเดินทาง" เปิดหน้านี้พร้อมรถของเครื่องนั้น
- [ ] AC9. (N5) role ที่ไม่มี `fleet_view_gps_history` เข้า URL ไม่ได้ และ query `gps_tracks` ตรงๆ โดน permission-denied; Manager (ให้สิทธิ์แล้ว) ดูได้
- [ ] AC10. (N2) วันที่วิ่งเต็มวันโหลดเสร็จ ≤ 5 วิ, ลาก slider ลื่น
- [x] AC11. (N1) คีย์ `gpsHistory` en = th; `tsc --noEmit` / eslint 0 errors / vitest ผ่าน

> **สถานะการตรวจ (2026-12-01):** AC2 ผ่านระดับ unit (batch ข้ามเที่ยงคืน), AC11 ผ่าน (gpsHistory 49 = 49 คีย์, tsc / eslint 0 errors / vitest 508). ตรรกะของ AC3 / AC4 (ช่วงขาด, ไม่นับการแกว่ง, ไฟแดง 1 นาทีไม่ใช่จุดจอด, จุดจอดข้ามช่วงขาด) ผ่านระดับ unit; ที่เหลือต้องลองบน dev กับข้อมูลจริง.
>
> **As built:** ชื่อสถานที่ใช้เฉพาะ `hubs` (ไม่รวม SOC master ที่ไม่มีพิกัด); ตัวกรองจุดกระโดด (> 200 km/h) จาก §8 ใส่ไว้แล้ว; `lib/roles.ts` ได้ capability ใน `manager` + `operation_staff`. **Deploy note:** `usePermission` อ่าน `permissions_config` ด้วย key `fleet:view_gps_history` แต่ Role Matrix + rules ใช้ row id `fleet_view_gps_history` (ความไม่ตรงกันเดิมของระบบ) — หน้าเปิดตาม default ของ role แต่ rules ต้องมีแถวใน `permissions_config` → หลัง deploy ให้เปิด Role Matrix กด Save หนึ่งครั้ง.

## 8. Risks & rollback
| Risk | Mitigation / rollback |
|------|----------------------|
| ระยะทางเพี้ยนจาก GPS แกว่ง/จุดกระโดด | ข้ามการแกว่งขณะนิ่ง (R5); ตัดจุดกระโดด > 200 km/h, จุด HDOP/ดาวเทียมแย่ และจุดแหลม + วาด/วัดระยะจาก `path` ที่ยุบจุดนิ่ง (R5a, 2026-12-04 — เส้นจริงบน dev พันกันตรงจุดจอดใกล้อาคาร); AC5 เทียบเลขไมล์ |
| ตัวกรองแรงเกิน | รถขยับช้ากว่า 3 km/h ในลานจอดถูกยุบเป็นช่วงละ ≤ 50 m; ค่าเกณฑ์อยู่ใน `GPS_HISTORY` ปรับได้ที่เดียว; ข้อมูลดิบใน `gps_tracks` ไม่ถูกแก้ |
| วันวิ่งเต็มอ่านเยอะ/ช้า | 1 query ต่อการกดดู, canvas renderer; ถ้าช้าเกิน → ลดจุดที่วาด (Douglas–Peucker) โดยคำนวณสรุปจากจุดเต็ม |
| rules `get(permissions_config)` เพิ่ม 1 read ต่อ query | ยอมรับได้ (pattern เดียวกับ `canReadSecurityEvents`) |
| ขยาย read ของ `gps_devices` | doc ไม่มี key (key อยู่ `gps_device_keys` ที่ `if false`) — ข้อมูลที่เห็นเพิ่มคือ label/IMEI/สถานะเครื่อง |
| Rollback | ลบเมนู/route + revert rules เป็น `isWebAdmin()` — ไม่มีข้อมูลถูกเขียน |

## 9. Open questions / follow-ups
- ค่าจุดจอด 3 นาที / รัศมี 50 m / ชื่อสถานที่ 300 m — ปรับหลังดูข้อมูลจริงได้ (ค่าคงที่ที่เดียว)
- ค่ากรอง R5a (HDOP 5, ดาวเทียม 4, จุดแหลม 30 m / 0.5 / 10 วิ / 150 วิตอนนิ่ง, รัศมีจุดนิ่ง 50 m) เป็นค่าตั้งต้น — ปรับหลังดูข้อมูลจริง; ถ้าต้องการตัดจุดแย่มากตั้งแต่ที่เครื่อง (firmware) เป็นงานแยก
- **ช่องโหว่ข้ามระบบ (รีวิว Gemini 2026-12-04):** firmware ≤ 0.5.0 เก็บ HDOP ≥ 25.4 และดาวเทียม 0 ดวงเป็น "ไม่รู้ค่า" (`0xFF` → `-1` → `null`) จุดที่แย่ที่สุดจึงผ่าน `isLowQuality` — **แก้แล้วใน firmware 0.5.1** (`encodeHdopX10` / `encodeSats`): HDOP ≥ 25.4 ส่งเป็น 25.4, ดาวเทียม 0 ส่งเป็น 0 (server ไม่ต้องแก้); ข้อมูลจากเครื่องที่ยังเป็น ≤ 0.5.0 ยังมีช่องโหว่นี้. ยังไม่ได้ยืนยันกับข้อมูลจริง (รอ 4G — spec telemetry T9)
- **มีอยู่ก่อน:** ตัวกรองจุดกระโดดยึดจุดที่เก็บล่าสุดเป็นจุดอ้างอิง — ถ้าจุดแรกของวันเพี้ยนไกลแต่ HDOP ผ่าน จุดจริงถัดไปถูกตัดเป็น jump จนเวลาผ่านไปพอ (10 กม. ≈ 3 นาที)
- รอบถัดไป: ซ้อน `trip_records` (เช็คอิน/รับ/ส่ง) บนเส้นทาง, km ต่อเที่ยวเข้า P&L, export GPX/CSV, ช่วงหลายวัน, เล่นอัตโนมัติ
- Multi-tenant (ADR 0026): ถ้า TTP ใช้เครื่อง ต้องกรองตาม tenant ทั้ง rules และ query
