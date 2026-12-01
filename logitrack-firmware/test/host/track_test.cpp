// ทดสอบ src/gps_web/track.cpp บน PC (ไม่ต้องมีบอร์ด):
//   g++ -std=c++11 -I src/gps_web test/host/track_test.cpp src/gps_web/track.cpp -o track_test && ./track_test

#include <math.h>
#include <stdio.h>
#include <string.h>

#include "track.h"

static int failures = 0;
#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);           \
      failures++;                                                      \
    }                                                                  \
  } while (0)

// สร้างประโยค RMC พร้อม checksum ที่ถูก
static void rmc(char *out, size_t cap, const char *body) {
  unsigned char sum = 0;
  for (const char *p = body; *p; p++) sum ^= (unsigned char)*p;
  snprintf(out, cap, "$%s*%02X", body, sum);
}

static TrackPoint at(uint32_t t, double lat, double lng, float kmh) {
  return makeTrackPoint(t, lat, lng, kmh, 90, 0.9f, 12);
}

static void testEpoch() {
  CHECK(epochFromUtc(1970, 1, 1, 0, 0, 0) == 0);
  CHECK(epochFromUtc(2024, 1, 1, 0, 0, 0) == 1704067200UL);
  CHECK(epochFromUtc(2024, 2, 29, 12, 0, 0) == 1709208000UL);  // ปีอธิกสุรทิน
  CHECK(epochFromUtc(2026, 12, 1, 10, 0, 0) == 1796119200UL);
  CHECK(epochFromUtc(2026, 13, 1, 0, 0, 0) == 0);
}

static void testRmc() {
  char line[128];
  TrackPoint p;
  rmc(line, sizeof(line), "GNRMC,100000.00,A,1345.37986,N,10030.10590,E,10.0,181.5,011226,,,A");
  CHECK(parseRmc(line, p));
  CHECK(p.t == 1796119200UL);
  CHECK(p.latE6 == 13756331);
  CHECK(p.lngE6 == 100501765);
  CHECK(p.speedX10 == 185);  // 10 knots = 18.52 km/h
  CHECK(p.courseX10 == 1815);

  rmc(line, sizeof(line), "GPRMC,100000.00,V,,,,,,,011226,,,N");
  CHECK(!parseRmc(line, p));  // ยังไม่ fix

  rmc(line, sizeof(line), "GNRMC,100000.00,A,1345.37986,S,10030.10590,W,0.0,,011226,,,A");
  CHECK(parseRmc(line, p));
  CHECK(p.latE6 < 0 && p.lngE6 < 0 && p.courseX10 == 0);

  CHECK(!parseRmc("$GNRMC,100000.00,A,1345.37986,N,10030.10590,E,10.0,181.5,011226,,,A*00", p));
  CHECK(!parseRmc("$GNGGA,100000.00,1345.37986,N,10030.10590,E,1,12,0.9,10,M,,M,,*00", p));

  rmc(line, sizeof(line), "GNRMC,000000.00,A,1345.37986,N,10030.10590,E,0.0,0.0,010114,,,A");
  CHECK(!parseRmc(line, p));  // นาฬิกาเริ่มต้น 2014 = ยังไม่ถูก
}

static void testSamplerMoving() {
  Sampler s;
  const uint32_t T = 1796119200UL;
  int recorded = 0;
  for (uint32_t i = 0; i < 30; i++) {
    if (s.offer(at(T + i, 13.75, 100.5 + i * 0.0001, 40))) recorded++;
  }
  CHECK(recorded == 15);  // ทุก 2 วิ
  CHECK(s.mode() == TrackMode::Moving);
  CHECK(!s.offer(at(T + 29, 13.75, 100.5, 40)));  // เวลาซ้ำ = ข้าม
  CHECK(!s.offer(at(T + 10, 13.75, 100.5, 40)));  // ย้อนหลัง = ข้าม
}

static void testSamplerParkAndWake() {
  Sampler s;
  const uint32_t T = 1796119200UL;
  uint32_t t = T;
  // วิ่ง 10 วิ แล้วหยุดนิ่ง
  for (; t < T + 10; t++) s.offer(at(t, 13.75, 100.5, 40));
  int recordedWhileStopping = 0;
  for (; t < T + 75; t++) {
    if (s.offer(at(t, 13.75, 100.5003, 0.5f))) recordedWhileStopping++;
  }
  CHECK(s.mode() == TrackMode::Parked);  // นิ่ง >= 60 วิ

  // จอด: ทุก 60 วิ — GPS แกว่งเล็กน้อยไม่นับว่าออกตัว
  int parkedRecorded = 0;
  for (uint32_t i = 0; i < 300; i++, t++) {
    double jitter = (i % 2) ? 0.00005 : -0.00005;  // ~5 m
    if (s.offer(at(t, 13.75 + jitter, 100.5003, (i % 7 == 0) ? 6.0f : 0.3f))) parkedRecorded++;
  }
  CHECK(s.mode() == TrackMode::Parked);  // เร็วเกินเกณฑ์ครั้งเดียว (ไม่ติดกัน) = ยังจอด
  CHECK(parkedRecorded == 5);
  CHECK(!s.takeWoke());

  // ออกตัว: เร็ว 2 ครั้งติด
  s.offer(at(t++, 13.75, 100.5003, 12));
  CHECK(s.mode() == TrackMode::Parked);
  CHECK(s.offer(at(t++, 13.75, 100.5004, 12)));  // เปลี่ยนโหมด = บันทึกทันที
  CHECK(s.mode() == TrackMode::Moving);
  CHECK(s.takeWoke());
  CHECK(!s.takeWoke());
}

static void testSamplerCreepDoesNotPark() {
  // รถติด: ช้ากว่า 3 km/h แต่ค่อยๆ ขยับออกนอกรัศมี 30 m เรื่อยๆ -> ไม่ใช่จอด
  Sampler s;
  const uint32_t T = 1796119200UL;
  for (uint32_t i = 0; i < 300; i++) s.offer(at(T + i, 13.75 + i * 0.000006, 100.5, 2.0f));  // ~0.7 m/s
  CHECK(s.mode() == TrackMode::Moving);
}

static void testSamplerWakeByDistance() {
  Sampler s;
  const uint32_t T = 1796119200UL;
  uint32_t t = T;
  for (; t < T + 70; t++) s.offer(at(t, 13.75, 100.5, 0));
  CHECK(s.mode() == TrackMode::Parked);
  CHECK(s.offer(at(t++, 13.7506, 100.5, 1)));  // ~67 m จากจุดจอด แม้ความเร็วต่ำ
  CHECK(s.mode() == TrackMode::Moving);
}

static void testRecordRoundTrip() {
  static TrackBatch b, back;
  b.mode = TrackMode::Parked;
  b.count = 0;
  b.add(makeTrackPoint(1796119200UL, 13.756331, 100.501765, 42.5f, 181.0f, 0.9f, 16));
  b.add(makeTrackPoint(1796119202UL, -33.5, -70.25, 0, 359.9f, -1, -1));
  uint8_t buf[256];
  size_t n = encodeTrackRecord(b, buf, sizeof(buf));
  CHECK(n == 4 + 2 * 18);
  CHECK(trackRecordSizeFromHeader(buf) == n);
  CHECK(decodeTrackRecord(buf, n, back));
  CHECK(back.mode == TrackMode::Parked && back.count == 2);
  CHECK(back.pts[0].latE6 == 13756331 && back.pts[1].lngE6 == -70250000);
  CHECK(back.pts[1].hdopX10 == 0xFF && back.pts[1].sats == 0xFF);
  CHECK(encodeTrackRecord(b, buf, 10) == 0);
  buf[0] = 0;
  CHECK(trackRecordSizeFromHeader(buf) == 0);
}

static void testJson() {
  static TrackBatch b;
  b.mode = TrackMode::Moving;
  b.count = 0;
  b.add(makeTrackPoint(1796119200UL, 13.756331, 100.501765, 42.5f, 181.0f, 0.9f, 16));
  b.add(makeTrackPoint(1796119202UL, -0.000123, 100.5, 0, 0, -1, -1));
  char buf[256];
  int n = appendBatchJson(buf, sizeof(buf), b);
  CHECK(n > 0);
  CHECK(strcmp(buf,
               "{\"mode\":\"moving\",\"pts\":[[1796119200,13.756331,100.501765,42.5,181.0,0.9,16],"
               "[1796119202,-0.000123,100.500000,0.0,0.0,-1,-1]]}") == 0);
  if (n > 0 && strcmp(buf, "") != 0) printf("json: %s\n", buf);
  CHECK(appendBatchJson(buf, 20, b) == -1);
}

int main() {
  testEpoch();
  testRmc();
  testSamplerMoving();
  testSamplerParkAndWake();
  testSamplerCreepDoesNotPark();
  testSamplerWakeByDistance();
  testRecordRoundTrip();
  testJson();
  if (failures) {
    printf("%d check(s) failed\n", failures);
    return 1;
  }
  printf("all track tests passed\n");
  return 0;
}
