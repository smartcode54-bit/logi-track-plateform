# Spec: เก็บจุด GPS ของเครื่องเราทีละจุด + บีบอัดด้วย TimescaleDB columnstore

> **Status:** ✅ Done (2026-12-22, local checks; CI and the page check on a running stack pending — AC2, AC8)
> **Owner:** Samart Kas
> **Created:** 2026-12-22
> **Domain:** fleet / gps (`logitrack-api/internal/fleet/gps`, `internal/etl`, หน้าประวัติการเดินทาง)
> **Related:** ADR 0033, ADR 0034 (ข้อ 2 Storage และ follow-up 0034), migration `0032`, `0034`, `0037` · spec [gps-history-capacity](gps-history-capacity.md) (ข้อเสนอเดิม: คงชุด JSON) · evidence [gps-fixes-columnstore](../../evidence/gps-fixes-columnstore/run.sh) · อ้างอิงโค้ด `378d099d`

---

## 1. Problem & Goal

`gps_tracks` เก็บชุดละ 1–300 จุดเป็น JSON ในแถวเดียว (hypertable ตั้งแต่ 0034) ใช้พื้นที่ราว **88.6 B/จุด** หรือ **114 GiB** สำหรับรถ 1,000 คัน 90 วัน ซึ่งเกินดิสก์ว่างของ VM (~83 GiB) ส่วน `gps-history-capacity` วัดเฉพาะแบบที่ยังไม่บีบอัด จึงแนะนำให้คง JSON ไว้

เป้าหมาย: เก็บเป็น **แถวละหนึ่งจุด** แล้วบีบอัดด้วย TimescaleDB columnstore ให้เหลือราว **8.6 B/จุด (≈11 GiB ต่อรถ 1,000 คัน 90 วัน)** โดยไม่เปลี่ยน firmware, wire contract v1 หรือหน้าจอ และยังกั้นข้อมูลข้าม tenant ได้ในระดับฐานข้อมูลเหมือนเดิม

## 2. Scope

**In scope:**
- ตารางใหม่ `gps_fixes` แทน `gps_tracks` (ย้ายข้อมูลเดิมแล้ว drop ใน migration เดียว)
- columnstore + policy บีบอัด chunk ที่อายุเกิน 3 วัน (เฉพาะเมื่อมี TimescaleDB รุ่น Community)
- ด่าน tenant แบบใหม่: `SECURITY DEFINER` function อ่าน (แทน RLS ที่ใช้กับ columnstore ไม่ได้)
- ingest `POST /public/v1/gps/tracks`, `GET /v1/gps/tracks` (source tracker/auto), ETL `gps_tracks` collection → `gps_fixes`
- ปรับ type ของหน้าเว็บ 1 จุด (`TrackDTO.mode`)
- ADR ใหม่ + เอกสาร A/B/C + `.vibe-rules.md` Change Log

**Out of scope (ทำทีหลัง / ไม่ทำ):**
- `cartrack_fixes` (ใช้ pattern เดียวกันได้ใน spec ถัดไป)
- retention / ลบข้อมูลอัตโนมัติ (ยังไม่ตกลงอายุเก็บ)
- continuous aggregate / ตารางสรุปรายวัน
- CI job ที่รันบน image TimescaleDB (ทำได้ในเครื่องด้วย `PGTEST_IMAGE` ตาม T7)
- firmware, wire contract v1, หน้าเครื่อง GPS, หน้าประวัติ (UI/i18n ไม่เปลี่ยน)

## 3. Requirements

**Functional**
- R1. ทุกจุดที่ ingest รับ (batch ผ่าน `ValidateBatch`) เก็บเป็นหนึ่งแถว `gps_fixes` คีย์ `(device_id, recorded_at)`; ส่งซ้ำ (retry, batch ซ้อนกัน, จุดซ้ำในคำขอเดียว) ไม่สร้างแถวที่สอง และไม่ทับค่าเดิม
- R2. คำตอบ ingest เหมือนเดิมทุกประการ: `accepted` ยังเป็น `{imei}_{tFirstSec}` ต่อ batch, `rejected`, status code 200/400/401/403/413/503, transaction เดียว (ล้ม = rollback ทั้งคำขอ)
- R3. `GET /v1/gps/tracks?truckId&date&source` ให้ผลเส้นทางเดิม: จุดของรถใน `[00:00, 24:00)` ของวันกรุงเทพ เรียงตามเวลา ในรูป tuple `[t, lat, lng, spd, crs, hdop|null, sats|null]`; `source=auto` ยังเลือก tracker เมื่อมีจุดในวันนั้น ไม่งั้น Cartrack
- R4. ผู้ใช้เห็นเฉพาะจุดของ tenant ที่ตนเข้าถึงได้ ตามกฎเดียวกับ G-tenant RLS (`p_bypass`, `p_tenant_staff`, `p_not_quarantine`): staff ของ tenant/subtenant ในขอบเขตเห็น, role อื่น (driver, customer scope, dispatcher) ไม่เห็น, tenant กักกันไม่เห็น, bypass เห็นทั้งหมด
- R5. ไม่มี role ใด (app, etl, readonly) `SELECT` ตาราง, chunk หรือ compressed chunk ได้โดยตรง ยกเว้นสิ่งที่ R9 ระบุ; ไม่มีใคร `UPDATE`/`DELETE` ได้ (append only)
- R6. ข้อมูล `gps_tracks` เดิมทุกจุดย้ายเข้า `gps_fixes` ใน Up; Down สร้าง `gps_tracks` คืน (schema เท่า 0037) พร้อมจุดทั้งหมด
- R7. ETL โหลด Firestore `gps_tracks/{imei}_{tFirst}` เป็นแถว `gps_fixes` (idempotent); reconcile ตรวจว่าจุดแรกของแต่ละเอกสารมีอยู่จริงด้วย PK lookup
- R8. บน TimescaleDB รุ่น Community: `gps_fixes` เป็น hypertable 1 วัน/chunk ใน schema `gps_chunks`, columnstore `segmentby tenant_id, device_id, truck_id` `orderby recorded_at`, policy บีบอัดหลัง 3 วัน; จุดที่มาช้าและลง chunk ที่บีบแล้วยังรับได้และกันซ้ำได้ บน PostgreSQL ธรรมดา (CI) หรือรุ่น Apache เป็นตารางธรรมดา/hypertable ที่ไม่บีบอัด โดยพฤติกรรม R1–R7 เหมือนกัน
- R9. สิทธิ์: `logitrack_app` INSERT; `logitrack_etl` SELECT, INSERT (โหลดและ reconcile ใน `WithETL` ซึ่ง bypass อยู่แล้ว); `logitrack_rls_definer` SELECT; `logitrack_readonly` ไม่มีสิทธิ์ตาราง แต่ EXECUTE function อ่านได้ (เห็นข้อมูลเมื่อตั้ง bypass เท่านั้น เท่ากับกฎ "RLS tables only after a logged bypass")

**Non-functional**
- N1. i18n: ไม่มีข้อความใหม่ (ไม่แตะ `context/locales`)
- N2. พื้นที่: chunk ที่บีบแล้ว ≤ 15 B/จุด บนชุดทดสอบ evidence (วัดได้ 8.6)
- N3. อ่านรถ 1 คัน 1 วัน (15,360 จุด) จาก chunk ที่บีบแล้ว ใน DB ≤ 10 ms บนเครื่องทดสอบ (วัดได้ ~1.2 ms); ingest คำขอสูงสุด 40 × 300 จุด เป็น INSERT เดียว
- N4. ความละเอียด: lat/lng 1e-7° (≤ 1.1 ซม.), ความเร็ว 0.1 km/h, ทิศ 0.1°, HDOP 0.1 — ไม่ต่ำกว่าที่ firmware 0.5.x ส่ง (1e-6°, 0.1)

## 4. Design

### 4.1 ทำไมไม่ใช่ RLS (ผลทดลอง)

TimescaleDB 2.32.3 (รุ่นเดียวกับ VM) ตอบ `ERROR: columnstore cannot be used on table with row security` เมื่อเปิด columnstore บนตารางที่ `ENABLE`/`FORCE ROW LEVEL SECURITY` (evidence `rls.sql`) ทางเลือกที่ยังกั้นระดับ DB คือไม่ให้ใครอ่านตารางตรง แล้วอ่านผ่าน definer function ที่ใส่เงื่อนไขเดียวกับ policy — แบบเดียวกับ `driver_directory()` (0003) และ helper ของ 0022 ซึ่งเป็นของ `logitrack_rls_definer` (BYPASSRLS)

| แบบ (ข้อมูลจำลอง 1 วัน, 1,536,000 จุด) | B/จุด | GiB 1,000 คัน × 90 วัน | อ่าน 1 คัน 1 วัน |
|---|---:|---:|---:|
| A. ชุด JSON (ตอนนี้, 0034) | 88.6 | 114.0 | ~2 ms |
| B. ชุด JSON + lz4 | 89.8 | 115.6 | — (ไม่ช่วย: JSON ต่อชุดสั้นเกิน) |
| C. รายจุด rowstore + RLS | 245.9 | 316.7 | ~25 ms |
| **D. รายจุด columnstore (spec นี้)** | **8.6** | **11.1** | **~1.2 ms** |

ข้อจำกัดของตัวเลข: ข้อมูลสังเคราะห์ (พิกัดเลื่อนเป็นเส้น + noise สุ่ม), Docker ARM64 2 CPU / 2 GiB, ยังไม่รวม WAL/backup; จุดจริงที่จอดนิ่งหรือวิ่งเป็นเส้นควรบีบได้ใกล้เคียงหรือดีกว่า รันซ้ำ: `bash shared-docs/evidence/gps-fixes-columnstore/run.sh`

### 4.2 Data model (PostgreSQL) — migration `0038_gps_fixes.sql`

```sql
CREATE TABLE gps_fixes (
  device_id    uuid NOT NULL REFERENCES gps_devices(id),
  recorded_at  timestamptz NOT NULL,                  -- point t (วินาทีเต็ม, UTC)
  tenant_id    uuid NOT NULL REFERENCES tenants(id),  -- tenant ของเครื่อง ณ ingest
  truck_id     uuid REFERENCES trucks(id),            -- ตรึง ณ ingest (เดิม gps_tracks.truck_id)
  received_at  timestamptz NOT NULL DEFAULT now(),
  lat_e7       integer  NOT NULL CHECK (lat_e7 BETWEEN -900000000 AND 900000000),
  lng_e7       integer  NOT NULL CHECK (lng_e7 BETWEEN -1800000000 AND 1800000000),
  speed_dkmh   smallint NOT NULL CHECK (speed_dkmh BETWEEN 0 AND 4000),   -- wire 0..400 km/h
  heading_ddeg smallint NOT NULL CHECK (heading_ddeg BETWEEN 0 AND 3600), -- wire 0..360
  hdop_x10     smallint CHECK (hdop_x10 BETWEEN 0 AND 9999),              -- NULL = ไม่ทราบ (-1 บน wire)
  sats         smallint CHECK (sats BETWEEN 0 AND 255),                   -- NULL = ไม่ทราบ
  PRIMARY KEY (device_id, recorded_at)
);
CREATE INDEX gps_fixes_truck ON gps_fixes (truck_id, recorded_at);
```

- คอลัมน์ที่เลิกเก็บ (มีอยู่แค่ระดับชุด): `track_key` (คำนวณได้), `mode`, `fw_version` (อยู่บน `gps_devices.fw_version`), `point_count`, `bangkok_date`, `truck_license_plate` (หน้าเว็บใช้ทะเบียนปัจจุบันจาก `trucks` แบบเดียวกับ Cartrack)
- แปลงค่า: `round(x × 1e7)`, `round(spd × 10)`, `round(crs × 10)`; HDOP และดาวเทียมที่เกินช่วงถูก clamp (HDOP > 999.9 → 9999, sats > 255 → 255) — wire รับทุกค่า ≥ 0 และหน้าเว็บตัดที่ HDOP > 5 อยู่แล้ว
- TimescaleDB (เมื่อมี extension และ `current_setting('timescaledb.license') = 'timescale'`; ไม่งั้น `RAISE NOTICE` แล้วข้ามเฉพาะส่วนที่บีบอัด):
  - `create_hypertable('public.gps_fixes', 'recorded_at', associated_schema_name => 'gps_chunks', chunk_time_interval => '1 day', create_default_indexes => false)` — `gps_chunks` มีอยู่แล้วจาก 0034 (`CREATE SCHEMA IF NOT EXISTS` แบบ 0037)
  - `ALTER TABLE gps_fixes SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'tenant_id,device_id,truck_id', timescaledb.orderby = 'recorded_at')`
  - `CALL add_columnstore_policy('gps_fixes', after => interval '3 days')` — job รันเป็น owner (`logitrack_migrator`)
- ย้ายข้อมูล (Up): ล็อกตามลำดับ 0034 (`tenants, trucks, gps_devices` แล้ว `gps_tracks`), `INSERT INTO gps_fixes SELECT … FROM gps_tracks, json_array_elements(points) … ON CONFLICT DO NOTHING` (ตั้ง `received_at` = ของชุด), ตรวจนับ `count(DISTINCT (device_id, t))` เท่ากันก่อน `DROP TABLE gps_tracks`
- Down: สร้าง `gps_tracks` ตาม 0032 + 0034 (JSON, คีย์ `(id, first_at)`, `gps_tracks_key_time`, hypertable เมื่อมี extension, RLS + grants เดิม) แล้วรวมจุดกลับเป็นชุดละช่วง 10 นาทีต่อเครื่อง (≤ 300 จุดที่ 2 วินาที/จุด) `track_key = {imei}_{tFirst}`; **lossy**: `mode` = `moving`, `fw_version` / ทะเบียนต่อชุดหายไป (บันทึกในหัวไฟล์ migration)

### 4.3 ด่าน tenant (แทน RLS)

```sql
CREATE FUNCTION gps_truck_fixes(p_truck uuid, p_from timestamptz, p_to timestamptz)
  RETURNS TABLE (recorded_at timestamptz, lat_e7 int, lng_e7 int, speed_dkmh smallint,
                 heading_ddeg smallint, hdop_x10 smallint, sats smallint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT f.recorded_at, f.lat_e7, f.lng_e7, f.speed_dkmh, f.heading_ddeg, f.hdop_x10, f.sats
    FROM gps_fixes f
   WHERE f.truck_id = p_truck AND f.recorded_at >= p_from AND f.recorded_at < p_to
     AND (app_bypass() OR (app_is_staff() AND app_tenant_in_reach(f.tenant_id)))     -- p_bypass / p_tenant_staff
     AND (app_bypass() OR f.tenant_id IS DISTINCT FROM app_quarantine_tenant_id())   -- p_not_quarantine
   ORDER BY f.recorded_at, f.device_id
$$;
```

- hand-over แบบ 0022: ACL ก่อน (`REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO logitrack_app, logitrack_readonly`) แล้ว `ALTER FUNCTION … OWNER TO logitrack_rls_definer` ภายใน `GRANT/REVOKE CREATE ON SCHEMA public TO logitrack_rls_definer`; Down ใช้ `CALL app_drop_definer_function(...)`
- function อ่าน GUC เท่านั้น (`app.*`) ซึ่ง `WithPrincipal` ตั้งใน transaction เดียวกัน — ไม่ขึ้นกับ `current_user`
- ตาราง: ไม่มี `ENABLE ROW LEVEL SECURITY`; `REVOKE ALL ON gps_fixes FROM PUBLIC`; grants ตาม R9; `gps_chunks` ไม่ให้ USAGE ใคร (compressed chunk อยู่ใน schema นี้ด้วย — ยืนยันแล้วใน `gate.sql`)
- C.3.0/C.3.2 ไม่ได้แก้ตารางเดิม (frozen): เพิ่ม `gps_fixes` แบบ "exempt-definer" ในโค้ด catalog test เหมือนตารางหลัง 0010 (ดู T6) และเขียนเหตุผลใน ADR

### 4.4 Go — `internal/fleet/gps`

- `queries/gps.sql`:
  - ลบ `InsertTrack`, `TruckTracks`
  - เพิ่ม `InsertFixes :exec` — `INSERT INTO gps_fixes (…) SELECT … FROM (SELECT unnest(@recorded_at::timestamptz[]) …, unnest(@sats::int2[])) f ON CONFLICT DO NOTHING` หนึ่งครั้งต่อคำขอ (`-1` = ไม่ทราบ → `nullif`; `received_at` NULL = `now()`)
  - แล้ว `sqlc generate` (`gpsdb/`; `batch.go` หายเพราะไม่มี `:batchexec` แล้ว)
  - ตอนทำ: sqlc ไม่รู้คอลัมน์ของ table function (`SELECT * FROM gps_truck_fixes(…)` ได้ `interface{}`) จึงอ่านด้วย pgx ตรงใน `history.go` แบบ `driver_directory()`
- `wire.go`: `gps.Fixes` + `(*Fixes).Add(Point)` แปลงหน่วยและ clamp ตาม §4.2 (แทน `Point.MarshalJSON` / `marshalPoints` / `BangkokDate` ที่ไม่มีใครใช้แล้ว); `gps.InsertFixes(ctx, q, device, tenant, truck, receivedAt, fixes)` ใช้ร่วม ingest + ETL
- `ingest.go`: รวมจุดของทุก batch ที่ผ่านเป็น `Fixes` แล้ว INSERT ครั้งเดียว; `accepted`/`newest`/`TouchDevice` เหมือนเดิม
- `history.go`: tracker source = `gps_truck_fixes(truck, dayStart, dayEnd)` ผ่าน pgx; คืน `[]Track` ยาว 0 หรือ 1 ตัว (`Mode: "tracker"`, `FirstAt/LastAt` = จุดแรก/สุดท้าย, ทะเบียนจาก `TruckOf`); `auto` เลือก tracker เมื่อมีอย่างน้อยหนึ่งจุด; ลบ `BatchLookback` (อ่านช่วงวันตรงๆ ได้แล้ว); ใช้ตัวเขียน JSON ตัวเดียวกับ `cartrackPoints` (ขยายให้รับ HDOP/ดาวเทียมที่เป็น NULL)
- `gps.go` doc comment + `TrackKey` คงไว้ (ใช้ใน ack)

### 4.5 ETL — `internal/etl`

- `map_gps.go` `loadGPSTrack`: ตรวจเดิมทั้งหมด แล้ว INSERT จุดเข้า `gps_fixes` (`received_at` = `receivedAt` ของเอกสาร ถ้ามี) `ON CONFLICT DO NOTHING`; `c.done("gps_fixes", deviceID + "/" + tFirst)`
- `reconcile.go`: `gps_fixes` ตรวจด้วย `(device_id, recorded_at) IN (…)` จาก target ids (ใช้ PK) แทน expression ของ `targetKeys` ที่ต้องสแกนทั้งตาราง
- `report.go` `tenantStamped`: `"gps_tracks": false` → `"gps_fixes": false`
- `registry.go`, `coexist.go`: ชื่อ collection `gps_tracks` เดิม (ฝั่ง Firestore ไม่เปลี่ยน)

### 4.6 Web (Next.js)

- `features/gps-history/api/gpsHistory.ts`: `TrackDTO.mode` เพิ่ม `"tracker"` และแก้ doc comment ("one track per day"); ตรรกะ `source` (`mode === "snapshot"`) และ `lib/gpsHistory.ts` ไม่เปลี่ยน
- i18n: ไม่มี key ใหม่

### 4.7 Mobile / Firestore Rules / billing

- ไม่แตะ mobile, Firestore rules และ billing (`billingCompute.ts` ไม่เกี่ยว)

## 5. Affected files

- `logitrack-api/migrations/0038_gps_fixes.sql` (ใหม่)
- `logitrack-api/migrations/gps_integration_test.go`, `logitrack-api/migrations/schema_integration_test.go`
- `logitrack-api/internal/fleet/gps/{queries/gps.sql,gpsdb/*,ingest.go,history.go,gps.go,gps_integration_test.go,benchmark_test.go}`
- `logitrack-api/internal/etl/{map_gps.go,reconcile.go,report.go,gps_integration_test.go}`
- `logitrack-api/internal/platform/db/rls_catalog_test.go`, `logitrack-api/internal/platform/migrate/migrate_integration_test.go` (definer functions), `logitrack-api/migrations/index_integration_test.go` (FK reason), `logitrack-api/cmd/seed/main_integration_test.go` (37 role-played tenant tables)
- `logitrack-api/sqlc.yaml` + `internal/scope/testdata/vetcheck/sqlc.yaml` + `internal/scope/vet_test.go` (scope vet rule knows `gps_fixes`)
- `logitrack-api/internal/platform/db/pgtest/pgtest.go` (`PGTEST_IMAGE`)
- `logitrack-api/deploy/vm/README.md`, `logitrack-api/deploy/vm/kit_test.go` (ถ้าอ้าง `gps_tracks`)
- `logitrack-web/features/gps-history/api/gpsHistory.ts` (+ test ถ้ามี fixture `mode`)
- `shared-docs/adr/0036-gps-fixes-columnstore-definer-gate.md` (ใหม่), `shared-docs/specs/mv-go/{A-data-model,B-api-catalog,C-auth-rbac}.md`, `shared-docs/.vibe-rules.md`

## 6. Task breakdown

- [x] T1. ADR 0036: รายจุด + columnstore + ด่าน definer แทน RLS (อ้างผล §4.1, supersede ADR 0034 ข้อ 2 ส่วน storage)
- [x] T2. Migration `0038_gps_fixes.sql` (Up: ตาราง, grants, function + hand-over, Timescale/License guard, ย้ายข้อมูล + ตรวจนับ, drop; Down: lossy rebuild ตาม §4.2) — `make migrate-check`, `make migrate-roundtrip`
- [x] T3. Go ingest + history + sqlc ตาม §4.4
- [x] T4. ETL ตาม §4.5
- [x] T5. Web `TrackDTO.mode` ตาม §4.6
- [x] T6. Tests: catalog test (`gps_fixes` ไม่มี RLS, app = `INSERT` เท่านั้น, `nRLS` ลด 1), migration test (ย้าย JSON → จุด ครบ/ปัด/clamp/null, Down คืนจุดครบ), isolation matrix ของ `gps_truck_fixes` (staff tenant A, staff ที่มี subtenant reach, tenant B, driver, customer scope, quarantine, bypass, readonly), ingest (retry, batch ซ้อน, จุดซ้ำในคำขอ, ack เหมือนเดิม), history (ขอบเที่ยงคืนกรุงเทพ, auto → Cartrack เมื่อไม่มีจุด)
- [x] T7. `pgtest`: อ่าน `PGTEST_IMAGE` (ค่าเริ่ม `postgres:18-alpine`) และ `CREATE EXTENSION timescaledb` เมื่อ image มี — รัน migration + `fleet/gps` + `etl` integration tests บน `timescale/timescaledb-ha:pg18` ในเครื่อง
- [x] T8. เอกสาร: A-data-model (แทนย่อหน้า `gps_tracks`), B-api-catalog (`GET /v1/gps/tracks`), C-auth-rbac (note exempt-definer + `WithSystem` ของ `internal/fleet/gps` เขียน `gps_fixes`), VM README (ตรวจ `SHOW timescaledb.license` = `timescale`, ดู job/compression stats)
- [x] T9. i18n en + th — ไม่มีงาน (ไม่มีข้อความใหม่) ยืนยันใน PR
- [x] T10. `.vibe-rules.md` Change Log + Confirmed Patterns "🛰️ GPS fixes: columnstore ห้ามมี RLS — อ่านผ่าน definer"

## 7. Acceptance criteria

- [x] AC1. (R1, R2) Integration: ส่งคำขอเดิมซ้ำ 2 ครั้ง + batch ที่ซ้อนเวลา → จำนวนแถว = จำนวน `t` ไม่ซ้ำ, คำตอบทั้งสองครั้งเท่ากันและ `accepted` เป็น `{imei}_{tFirst}`
- [~] AC2. (R3) `GET /v1/gps/tracks` ของวันที่มีจุดคร่อมเที่ยงคืนกรุงเทพ คืนเฉพาะจุดในวัน เรียงเวลา tuple ตรงกับที่ส่งเข้า (lat/lng/spd/crs/hdop/sats หลังปัด) และหน้า `/app/gps-history` แสดงเส้นทาง/ระยะ/จุดจอดเท่าก่อนย้าย บนข้อมูลชุดเดียวกัน — ส่วน API ผ่าน (`TestDeviceIngest` route history); หน้าเว็บยังไม่ได้เปิดดูบน stack จริง (`lib/gpsHistory.ts` ไม่เปลี่ยน และรวมจุดจากทุก track ก่อนคำนวณอยู่แล้ว)
- [x] AC3. (R4) Isolation matrix ของ T6 ผ่านทุกกรณี และให้ผลเท่ากับการมองเห็นแถว `gps_devices` (G-tenant RLS) ของ principal เดียวกัน
- [x] AC4. (R5, R9) Catalog test: `gps_fixes` ไม่มี RLS; `has_table_privilege` ของ app = `INSERT`, etl = `INSERT SELECT`, readonly = ไม่มี, definer = `SELECT`; ไม่มี role ใดมี USAGE บน `gps_chunks`; readonly EXECUTE `gps_truck_fixes` ได้แต่เห็น 0 แถวเมื่อไม่ bypass
- [x] AC5. (R6) Migration test: `gps_tracks` ที่มี null HDOP/ดาวเทียม, HDOP > 999.9, batch ซ้อนกัน → `gps_fixes` ตรงตามกฎ §4.2; Down → จุดกลับครบ; `migrate-roundtrip` ผ่าน
- [x] AC6. (R7) ETL test: เอกสาร `gps_tracks` → จุดครบ, โหลดซ้ำไม่เพิ่มแถว, reconcile `targets` ตรง, เอกสารที่มาก่อน device ยัง reapply ได้
- [x] AC7. (R8, N2, N3) บน `timescale/timescaledb-ha:pg18` (T7): hypertable + columnstore + job `after 3 days` มีอยู่; หลัง `run_job` chunk เก่าถูกบีบและ insert ซ้ำ/ใหม่ลง chunk นั้นได้; ชุด evidence ได้ ≤ 15 B/จุด
- [~] AC8. `make lint` (รวม `withsystem` analyzer), `go test ./...` (unit + integration บน postgres:18-alpine), `sqlc` diff สะอาด, web `tsc --noEmit` + vitest ผ่าน, go-ci + CI เขียว — ผ่านในเครื่อง: gofmt, `go vet -tags=integration ./...`, withsystem, golangci-lint ทั้ง module (0 issues), unit ทั้ง module, integration ของ migrations / platform/migrate (round-trip) / platform/db / fleet / etl / cmd/seed / internal/app, `sqlc diff` + `sqlc vet`, web tsc + eslint + vitest 3399; ยังไม่ได้รัน govulncheck (ไม่มี dependency ใหม่) และ go-ci/CI (ยังไม่ push). บน `PGTEST_IMAGE=timescale/timescaledb-ha:pg18` ทุก package ผ่าน ยกเว้นเช็ค extension ของ `TestSchemaCatalog` ที่ fail โดยธรรมชาติของ image

## 8. Risks & rollback

| Risk | Mitigation / rollback |
|------|----------------------|
| function อ่านกับ policy ของ G-tenant ไม่ตรงกันในอนาคต (มีคนแก้ `app_rls_tenant_table`) | AC3 เทียบกับ `gps_devices` ทุกครั้งที่ test รัน; ADR ระบุว่าแก้ generator ต้องแก้ function นี้ด้วย |
| VM เป็น TimescaleDB รุ่น Apache (ไม่มี columnstore) | guard ตรวจ `timescaledb.license` → ข้ามแค่การบีบ ระบบยังทำงาน; T8 ให้ตรวจก่อน deploy (packagecloud `timescaledb-2-postgresql-18` เป็น Community) |
| ข้อมูลมาช้าจำนวนมากลง chunk ที่บีบแล้ว ทำให้ ingest ช้า | บีบหลัง 3 วัน (คิว firmware ~72 ชม.); ถ้าช้าจริงเลื่อน policy ด้วย `remove_columnstore_policy` + `add_columnstore_policy` โดยไม่ต้องแก้ schema |
| ตาราง exempt หลุดหลัก "ทุกตาราง tenant มี RLS" | ไม่มีใครอ่านตรงได้ (AC4); มีทางอ่านทางเดียวคือ function; ADR บันทึกข้อยกเว้น |
| backup/restore hypertable ที่บีบอัด | kit ใช้ `timescaledb_pre_restore()/post_restore()` อยู่แล้ว (PR #273) — ทดสอบ restore หนึ่งครั้งบน staging หลัง deploy |
| ต้องถอย | `goose down` 1 ขั้น สร้าง `gps_tracks` คืนพร้อมจุด (lossy เฉพาะ `mode`/`fw_version`/ทะเบียนต่อชุด) + deploy Go รุ่นก่อน; ระหว่างนั้นเครื่อง retry คำขอที่ได้ 503 เอง |

## 9. Open questions / follow-ups

- `cartrack_fixes` ใช้ pattern เดียวกัน (241 B/จุด ตอนนี้) — spec แยก
- อายุเก็บ (retention) และตารางสรุปรายวันสำหรับรายงานช่วงยาว
- CI job บน image TimescaleDB เพื่อไม่ต้องพึ่งการรันในเครื่อง (T7)
- ตรวจ `SHOW timescaledb.license` บน VM ก่อน deploy (ยังไม่ได้ตรวจใน session นี้)
