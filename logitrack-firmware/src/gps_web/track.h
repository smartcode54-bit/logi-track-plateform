#pragma once

// เก็บเส้นทาง: จุดทุก 2 วินาทีขณะวิ่ง / ทุก 60 วินาทีขณะจอด แล้วรวมเป็นชุดส่งเข้า LogiTrack
// (ADR 0033 / 0034, spec shared-docs/specs/gps-tracker-telemetry-upload.md)
//
// ไม่พึ่ง Arduino — ทดสอบบน PC ได้ (test/host/track_test.cpp)

#include <stddef.h>
#include <stdint.h>

// ---------- จุด ----------
// เก็บเป็นจำนวนเต็ม: ประหยัดที่ในคิว (18 byte/จุดบน flash) และไม่มีปัญหาทศนิยมเพี้ยน
struct TrackPoint {
  uint32_t t = 0;          // Unix seconds (UTC) จาก GNSS — ไม่ใช่ millis() / นาฬิกาโมดูล
  int32_t latE6 = 0;       // องศา x 1e6 (~0.11 m)
  int32_t lngE6 = 0;
  uint16_t speedX10 = 0;   // km/h x 10
  uint16_t courseX10 = 0;  // องศา x 10 (0-3600)
  uint8_t hdopX10 = 0xFF;  // HDOP x 10, 0xFF = ไม่รู้
  uint8_t sats = 0xFF;     // ดาวเทียมที่ใช้คำนวณ, 0xFF = ไม่รู้
};

// จุดที่เวลาเก่ากว่านี้ = นาฬิกา GNSS ยังไม่ถูก (เช่นเพิ่งบูต) — ไม่บันทึก
static const uint32_t TRACK_MIN_VALID_T = 1704067200UL;  // 2024-01-01T00:00:00Z

// วันที่/เวลา UTC -> Unix seconds (Howard Hinnant days_from_civil) — 0 ถ้าค่าผิดช่วง
uint32_t epochFromUtc(int year, int month, int day, int hour, int minute, int second);

// lat/lng นอกช่วง (|lat| > 90, |lng| > 180) หรือ NaN -> จุดที่ trackPointInRange() ไม่รับ
TrackPoint makeTrackPoint(uint32_t t, double lat, double lng, float speedKmh, float courseDeg,
                          float hdop, int sats);

// คุณภาพ fix -> ค่าที่เก็บในจุด; 0xFF = ไม่รู้ค่า (JSON -1 -> server null -> เว็บไม่ตัดจุดนี้)
// HDOP >= 25.4 เก็บเป็น 254 (25.4) และดาวเทียม 0 ดวงเก็บเป็น 0 — ส่งเป็นตัวเลขจริง ไม่ใช่ "ไม่รู้"
// เพื่อให้หน้าประวัติการเดินทางตัดจุดที่แย่ที่สุดได้ (0.5.1; เดิมกลายเป็น null แล้วหลุดตัวกรอง)
uint8_t encodeHdopX10(float hdop);  // < 0 หรือ NaN = ไม่รู้
uint8_t encodeSats(int sats);       // < 0 = ไม่รู้, เกิน 254 = 254

// เวลาไม่เก่ากว่า TRACK_MIN_VALID_T และพิกัดอยู่ในช่วงที่ server รับ (Go: wire.go, Firebase: gpsTrack.ts) — Sampler ไม่รับจุดอื่น
bool trackPointInRange(const TrackPoint &p);

// ระยะทางบนผิวโลก (เมตร)
double trackDistanceM(const TrackPoint &a, const TrackPoint &b);

// ---------- NMEA RMC ----------
// $GNRMC,hhmmss.ss,A,ddmm.mmmm,N,dddmm.mmmm,E,knots,course,ddmmyy,,,A*hh
// คืน true เมื่อเป็น RMC ที่ checksum ถูก (เลขฐาน 16), status A (มีพิกัด), วันเวลาอ่านได้
// และพิกัดถูกรูป (ทิศ N/S, E/W, ลิปดา < 60, |lat| <= 90, |lng| <= 180)
bool parseRmc(const char *line, TrackPoint &out);

// ---------- โหมดเคลื่อนที่ / จอด ----------
enum class TrackMode : uint8_t { Moving = 0, Parked = 1 };

const char *trackModeName(TrackMode m);  // "moving" / "parked"

struct SamplerConfig {
  uint32_t movingIntervalS = 2;  // ขณะวิ่ง: 1 จุดทุก 2 วิ
  uint32_t parkedIntervalS = 60; // ขณะจอด: 1 จุดทุก 60 วิ
  float parkSpeedKmh = 3;        // ช้ากว่านี้ ...
  float parkRadiusM = 30;        // ... และอยู่ในรัศมีนี้ ...
  uint32_t parkAfterS = 60;      // ... ต่อเนื่องนานเท่านี้ = จอด
  float wakeSpeedKmh = 5;        // จอดอยู่แล้วเร็วถึงนี้ 2 ครั้งติด ...
  float wakeRadiusM = 50;        // ... หรือห่างจุดจอดเกินนี้ = ออกตัว
};

class Sampler {
 public:
  explicit Sampler(const SamplerConfig &cfg = SamplerConfig()) : cfg_(cfg) {}

  // ป้อนพิกัดทุกครั้งที่ได้ (RMC 1 Hz และ/หรือ AT+CGPSINFO) — จุดเวลาซ้ำ/ย้อนหลังถูกข้าม
  // คืน true เมื่อควรบันทึกจุดนี้ลงชุด (ตามรอบ 2 วิ / 60 วิ หรือเพิ่งเปลี่ยนโหมด)
  bool offer(const TrackPoint &p);

  TrackMode mode() const { return mode_; }
  // true ครั้งเดียวหลังเปลี่ยนจากจอด -> วิ่ง (ให้ส่งชุดถัดไปเร็วขึ้น ไม่ต้องรอครบ 5 นาที)
  bool takeWoke() {
    bool w = woke_;
    woke_ = false;
    return w;
  }
  uint32_t intervalS() const { return mode_ == TrackMode::Moving ? cfg_.movingIntervalS : cfg_.parkedIntervalS; }

 private:
  SamplerConfig cfg_;
  TrackMode mode_ = TrackMode::Moving;
  bool haveSeen_ = false;
  uint32_t lastSeenT_ = 0;
  bool haveRecorded_ = false;
  uint32_t lastRecordedT_ = 0;
  bool slow_ = false;         // ขณะวิ่ง: อยู่ในช่วงช้า/นิ่ง
  uint32_t slowSinceT_ = 0;
  TrackPoint anchor_;         // จุดอ้างอิงของการนิ่ง / จุดจอด
  int fastCount_ = 0;         // ขณะจอด: เร็วเกินเกณฑ์ติดกันกี่ครั้ง
  bool woke_ = false;
};

// ---------- ชุด ----------
// วิ่ง 30 วิ = 15 จุด; เผื่อการส่งที่บล็อกนานจนปิดชุดช้า
static const int TRACK_BATCH_MAX_POINTS = 64;

struct TrackBatch {
  TrackMode mode = TrackMode::Moving;
  uint16_t count = 0;
  TrackPoint pts[TRACK_BATCH_MAX_POINTS];

  bool full() const { return count >= TRACK_BATCH_MAX_POINTS; }
  bool add(const TrackPoint &p) {
    if (full()) return false;
    pts[count++] = p;
    return true;
  }
  void clear() { count = 0; }
};

// รูปแบบบน flash: [0xB7][mode][count u16 LE][count x 18 byte]
static const uint8_t TRACK_RECORD_MAGIC = 0xB7;
static const size_t TRACK_POINT_BYTES = 18;
static const size_t TRACK_RECORD_HEADER = 4;
inline size_t trackRecordSize(uint16_t count) { return TRACK_RECORD_HEADER + count * TRACK_POINT_BYTES; }

// คืนจำนวน byte ที่เขียน, 0 = ที่ไม่พอ / ชุดว่าง
size_t encodeTrackRecord(const TrackBatch &b, uint8_t *buf, size_t cap);
// อ่านหัว record: คืนขนาดทั้ง record, 0 = ไม่ใช่ record (magic ผิด / count เกิน)
size_t trackRecordSizeFromHeader(const uint8_t *header);
bool decodeTrackRecord(const uint8_t *buf, size_t len, TrackBatch &out);

// ---------- JSON (payload v1) ----------
// {"mode":"moving","pts":[[t,lat,lng,spd,crs,hdop,sats],...]} — hdop/sats ไม่รู้ = -1
// คืนจำนวนตัวอักษรที่เขียน (ไม่รวม \0), -1 = ไม่พอ (buf ไม่ถูกแก้ความยาวที่ใช้แล้ว)
int appendBatchJson(char *buf, size_t cap, const TrackBatch &b);
