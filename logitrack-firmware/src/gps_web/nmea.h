#pragma once

// อ่านประโยค NMEA เพื่อรู้ว่ามองเห็นดาวเทียมดวงไหน (GSV) และใช้ดวงไหนคำนวณพิกัด (GSA)
// ไม่พึ่ง Arduino — ทดสอบบน PC ได้

#include <stddef.h>
#include <stdint.h>

enum class GnssSystem : uint8_t { GPS, GLONASS, Galileo, BeiDou, QZSS, Unknown };
static const int GNSS_SYSTEM_COUNT = 5;  // ไม่นับ Unknown

const char *gnssSystemName(GnssSystem s);

struct SatInfo {
  GnssSystem system = GnssSystem::Unknown;
  uint16_t prn = 0;
  int16_t elevation = -1;  // องศา, -1 = ไม่รู้ (เช่นหลังรีสตาร์ต ยังไม่มีข้อมูลวงโคจร)
  int16_t azimuth = -1;    // องศา, -1 = ไม่รู้
  int16_t snr = -1;        // dB-Hz, -1 = มองเห็นแต่ยังจับสัญญาณไม่ได้
  bool used = false;       // ใช้คำนวณพิกัดอยู่ (จาก GSA)
};

class SatelliteTracker {
 public:
  static const int MAX_PER_SYSTEM = 32;
  static const int MAX_USED_PER_SYSTEM = 16;

  // ป้อนทีละบรรทัด (ขึ้นต้นด้วย $) — คืน false ถ้า checksum ผิด / ไม่ใช่ NMEA
  bool feed(const char *line, uint32_t nowMs);

  // รวมทุกระบบ ใส่ลง out (สูงสุด maxOut) พร้อมตั้ง used — คืนจำนวนดวง
  int snapshot(SatInfo *out, int maxOut) const;

  int fixQuality() const { return fixQuality_; }  // จาก GGA: 0 = ไม่มีพิกัด
  int satsUsed() const { return satsUsed_; }      // จาก GGA, < 0 = ไม่รู้ (ช่องว่าง — ไม่ใช่ 0 ดวง)
  float hdop() const { return hdop_; }            // จาก GGA, < 0 = ไม่รู้
  int fixType() const { return fixType_; }        // จาก GSA: 1 = ไม่มี, 2 = 2D, 3 = 3D (0 = ไม่รู้)
  float pdop() const { return pdop_; }            // จาก GSA, < 0 = ไม่รู้ (รวมแนวราบ + ความสูง)
  float vdop() const { return vdop_; }            // จาก GSA, < 0 = ไม่รู้ (ความสูง)
  uint32_t lastUpdateMs() const { return lastUpdateMs_; }
  bool hasData() const { return lastUpdateMs_ != 0; }

 private:
  struct SystemView {
    SatInfo sats[MAX_PER_SYSTEM];
    int count = 0;
  };
  void handleGsv(GnssSystem sys, char **f, int n);
  void handleGsa(GnssSystem talker, char **f, int n);
  void handleGga(char **f, int n);

  SystemView current_[GNSS_SYSTEM_COUNT];
  SystemView staging_[GNSS_SYSTEM_COUNT];  // GSV มาเป็นหลายประโยค — รวมให้ครบก่อนค่อยแทน current_
  uint16_t used_[GNSS_SYSTEM_COUNT][MAX_USED_PER_SYSTEM] = {};
  int usedCount_[GNSS_SYSTEM_COUNT] = {};
  int fixQuality_ = 0;
  int satsUsed_ = -1;
  float hdop_ = -1;
  int fixType_ = 0;
  float pdop_ = -1;
  float vdop_ = -1;
  uint32_t lastUpdateMs_ = 0;
};
