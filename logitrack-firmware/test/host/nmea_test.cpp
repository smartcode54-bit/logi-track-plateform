// ทดสอบ src/gps_web/nmea.cpp บน PC (ไม่ต้องมีบอร์ด):
//   g++ -std=c++11 -Wall -Wextra -ftrapv -I src/gps_web test/host/nmea_test.cpp src/gps_web/nmea.cpp -o nmea_test && ./nmea_test

#include <stdio.h>
#include <string.h>

#include "nmea.h"

static int failures = 0;
#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);           \
      failures++;                                                      \
    }                                                                  \
  } while (0)

// สร้างประโยคพร้อม checksum ที่ถูก
static void nmea(char *out, size_t cap, const char *body) {
  unsigned char sum = 0;
  for (const char *p = body; *p; p++) sum ^= (unsigned char)*p;
  snprintf(out, cap, "$%s*%02X", body, sum);
}

// checksum ไม่ใช่เลขฐาน 16 แต่ strtol อ่านส่วนต้นได้ค่าเท่ากับ XOR — false = หาตัวอักษรที่พิมพ์ได้ไม่เจอ
static bool nonHexChecksum(char *out, size_t cap, const char *body) {
  unsigned char sum = 0;
  for (const char *p = body; *p; p++) sum ^= (unsigned char)*p;
  for (int target = 0; target < 16; target++) {
    unsigned char c = (unsigned char)(sum ^ ',' ^ target);
    if (c < 0x21 || c > 0x7e || c == '*' || c == ',' || c == '$') continue;
    snprintf(out, cap, "$%s,%c*%cZ", body, c, "0123456789ABCDEF"[target]);
    return true;
  }
  return false;
}

static void testMalformed() {
  SatelliteTracker s;
  CHECK(!s.feed("$*00", 1));   // ไม่มี talker + ชนิด (เดิมอ่านไบต์ที่ยังไม่ตั้งค่าใน buf)
  CHECK(!s.feed("$A*41", 1));  // checksum ถูกแต่สั้นเกิน
  CHECK(!s.feed("$GPGSV*00", 1));
  CHECK(!s.feed("GPGSV,1,1,01,01,45,120,40*00", 1));  // ไม่ขึ้นต้นด้วย $
  CHECK(!s.feed("$GPGSV,1,1,01,01,45,120,40", 1));    // ไม่มี checksum
  CHECK(!s.hasData());

  char line[160];
  const char *gga = "GNGGA,100000.00,1345.37986,N,10030.10590,E,1,08,0.9,10,M,,M,,";
  CHECK(nonHexChecksum(line, sizeof(line), gga));
  CHECK(!s.feed(line, 1));
  CHECK(!s.hasData());

  nmea(line, sizeof(line), gga);
  CHECK(s.feed(line, 5));
  CHECK(s.hasData() && s.lastUpdateMs() == 5);
  CHECK(s.fixQuality() == 1 && s.satsUsed() == 8);
  CHECK(s.hdop() > 0.89f && s.hdop() < 0.91f);
}

static void testSatellites() {
  SatelliteTracker s;
  char line[160];
  // QZSS (PRN 195) มาใน $GPGSV
  nmea(line, sizeof(line), "GPGSV,1,1,02,01,45,120,40,195,30,200,35");
  CHECK(s.feed(line, 1));
  // GSA แบบ NMEA 4.10 (มี System ID 1 = GPS): ใช้ PRN 1 และ 195
  nmea(line, sizeof(line), "GNGSA,A,3,01,195,,,,,,,,,,,1.5,0.9,1.2,1");
  CHECK(s.feed(line, 2));
  CHECK(s.fixType() == 3);
  CHECK(s.pdop() > 1.49f && s.pdop() < 1.51f);

  SatInfo list[8];
  int n = s.snapshot(list, 8);
  CHECK(n == 2);
  if (n == 2) {
    CHECK(list[0].system == GnssSystem::GPS && list[0].prn == 1 && list[0].used && list[0].snr == 40);
    CHECK(list[1].system == GnssSystem::QZSS && list[1].prn == 195 && list[1].used);
  }

  // GSV หลายประโยค: แทนค่าเมื่อได้ครบเท่านั้น
  nmea(line, sizeof(line), "GLGSV,2,1,01,65,10,20,30");
  CHECK(s.feed(line, 3));
  CHECK(s.snapshot(list, 8) == 2);
  nmea(line, sizeof(line), "GLGSV,2,2,01,66,11,21,31");
  CHECK(s.feed(line, 4));
  CHECK(s.snapshot(list, 8) == 4);
}

// 0.5.1: ช่องจำนวนดาวเทียมว่าง = ไม่รู้ (-1) — ต้องไม่กลายเป็น 0 ดวง (จุดเส้นทางส่ง 0 ออกไปและเว็บตัดทิ้ง)
static void testGgaSatsField() {
  SatelliteTracker s;
  CHECK(s.satsUsed() < 0);  // ยังไม่เคยได้ GGA
  char line[160];
  nmea(line, sizeof(line), "GNGGA,100000.00,1345.37986,N,10030.10590,E,1,,0.9,10,M,,M,,");
  CHECK(s.feed(line, 1));
  CHECK(s.fixQuality() == 1 && s.satsUsed() == -1);
  nmea(line, sizeof(line), "GNGGA,100001.00,1345.37986,N,10030.10590,E,1,00,99.9,10,M,,M,,");
  CHECK(s.feed(line, 2));
  CHECK(s.satsUsed() == 0);
  CHECK(s.hdop() > 99.8f);
  nmea(line, sizeof(line), "GNGGA,100002.00,1345.37986,N,10030.10590,E,1,12,,10,M,,M,,");
  CHECK(s.feed(line, 3));
  CHECK(s.satsUsed() == 12 && s.hdop() < 0);
}

int main() {
  testMalformed();
  testSatellites();
  testGgaSatsField();
  if (failures) {
    printf("%d check(s) failed\n", failures);
    return 1;
  }
  printf("all nmea tests passed\n");
  return 0;
}
