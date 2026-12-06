#include "nmea.h"

#include <ctype.h>
#include <stdlib.h>
#include <string.h>

namespace {

GnssSystem systemFromTalker(const char *sentence) {
  // sentence เริ่มที่ตัวอักษรหลัง $ เช่น "GPGSV"
  if (strncmp(sentence, "GP", 2) == 0) return GnssSystem::GPS;
  if (strncmp(sentence, "GL", 2) == 0) return GnssSystem::GLONASS;
  if (strncmp(sentence, "GA", 2) == 0) return GnssSystem::Galileo;
  if (strncmp(sentence, "GB", 2) == 0 || strncmp(sentence, "BD", 2) == 0) return GnssSystem::BeiDou;
  if (strncmp(sentence, "GQ", 2) == 0 || strncmp(sentence, "QZ", 2) == 0) return GnssSystem::QZSS;
  return GnssSystem::Unknown;  // "GN" = หลายระบบรวมกัน
}

// NMEA 4.10 System ID ท้าย GSA: 1 GPS, 2 GLONASS, 3 Galileo, 4 BeiDou, 5 QZSS
GnssSystem systemFromId(int id) {
  switch (id) {
    case 1: return GnssSystem::GPS;
    case 2: return GnssSystem::GLONASS;
    case 3: return GnssSystem::Galileo;
    case 4: return GnssSystem::BeiDou;
    case 5: return GnssSystem::QZSS;
    default: return GnssSystem::Unknown;
  }
}

// GSA แบบเก่าไม่มี System ID และ talker เป็น GN — เดาจากช่วงเลข PRN
GnssSystem systemFromPrn(int prn) {
  if (prn >= 1 && prn <= 32) return GnssSystem::GPS;
  if (prn >= 65 && prn <= 96) return GnssSystem::GLONASS;
  if (prn >= 193 && prn <= 202) return GnssSystem::QZSS;
  if (prn >= 201 && prn <= 263) return GnssSystem::BeiDou;
  return GnssSystem::Unknown;
}

int toInt(const char *s, int fallback) { return (s && *s) ? atoi(s) : fallback; }

bool checksumOk(const char *line) {
  const char *star = strchr(line, '*');
  if (!star || strlen(star) < 3) return false;
  // ต้องเป็นเลขฐาน 16 ทั้งสองตัว — strtol("ZZ") = 0 จะผ่านเมื่อ XOR = 0
  if (!isxdigit((unsigned char)star[1]) || !isxdigit((unsigned char)star[2])) return false;
  uint8_t sum = 0;
  for (const char *p = line + 1; p < star; p++) sum ^= (uint8_t)*p;
  char hex[3] = {star[1], star[2], 0};
  return sum == (uint8_t)strtol(hex, nullptr, 16);
}

}  // namespace

const char *gnssSystemName(GnssSystem s) {
  switch (s) {
    case GnssSystem::GPS: return "GPS";
    case GnssSystem::GLONASS: return "GLONASS";
    case GnssSystem::Galileo: return "Galileo";
    case GnssSystem::BeiDou: return "BeiDou";
    case GnssSystem::QZSS: return "QZSS";
    default: return "?";
  }
}

bool SatelliteTracker::feed(const char *line, uint32_t nowMs) {
  if (!line || line[0] != '$' || !checksumOk(line)) return false;

  // คัดลอกส่วนก่อน * แล้วแยกด้วย , (strtok ข้ามช่องว่างติดกัน — เลยแยกเอง)
  char buf[128];
  size_t len = strcspn(line, "*");
  if (len >= sizeof(buf)) return false;
  memcpy(buf, line, len);
  buf[len] = 0;

  static const int MAX_FIELDS = 24;
  char *f[MAX_FIELDS];
  int n = 0;
  f[n++] = buf + 1;  // ข้าม $
  for (char *p = buf + 1; *p && n < MAX_FIELDS; p++) {
    if (*p == ',') {
      *p = 0;
      f[n++] = p + 1;
    }
  }

  if (strlen(f[0]) < 5) return false;  // ประโยคสั้นผิดรูป เช่น "$*00" — ไม่มี talker + ชนิด
  const char *type = f[0] + 2;         // "GSV" / "GSA" / "GGA"
  GnssSystem talker = systemFromTalker(f[0]);
  if (strcmp(type, "GSV") == 0) {
    handleGsv(talker, f, n);
  } else if (strcmp(type, "GSA") == 0) {
    handleGsa(talker, f, n);
  } else if (strcmp(type, "GGA") == 0) {
    handleGga(f, n);
  } else {
    return true;  // NMEA ที่ถูกต้อง แต่ไม่ได้ใช้
  }
  lastUpdateMs_ = nowMs ? nowMs : 1;
  return true;
}

// $GPGSV,<total>,<msgNum>,<inView>,{<prn>,<elev>,<azim>,<snr>}x(1..4)[,<signalId>]
void SatelliteTracker::handleGsv(GnssSystem sys, char **f, int n) {
  if (sys == GnssSystem::Unknown || n < 4) return;
  int total = toInt(f[1], 0), msgNum = toInt(f[2], 0);
  if (total <= 0 || msgNum <= 0) return;

  SystemView &stage = staging_[(int)sys];
  if (msgNum == 1) stage.count = 0;

  for (int i = 4; i + 3 < n; i += 4) {
    if (!*f[i]) continue;  // ช่องว่าง
    if (stage.count >= MAX_PER_SYSTEM) break;
    SatInfo &s = stage.sats[stage.count++];
    s = SatInfo();
    s.system = sys;
    s.prn = (uint16_t)toInt(f[i], 0);
    // ตัวรับหลายรุ่น (รวม A7608) ส่ง QZSS มาใน $GPGSV ด้วย PRN 193-202 — แยกชื่อให้ถูก
    // (ยังเก็บไว้ในถัง GPS เพราะมาในชุดประโยคเดียวกัน; snapshot() เช็ก used ทั้งสองถัง)
    if (sys == GnssSystem::GPS && s.prn >= 193 && s.prn <= 202) s.system = GnssSystem::QZSS;
    s.elevation = (int16_t)toInt(f[i + 1], -1);
    s.azimuth = (int16_t)toInt(f[i + 2], -1);
    s.snr = (int16_t)toInt(f[i + 3], -1);
  }

  if (msgNum == total) current_[(int)sys] = stage;  // ได้ครบทุกประโยคแล้ว
}

// $GNGSA,<mode>,<fixType>,<prn x12>,<pdop>,<hdop>,<vdop>[,<systemId>]
void SatelliteTracker::handleGsa(GnssSystem talker, char **f, int n) {
  if (n < 15) return;
  GnssSystem sys = n >= 19 ? systemFromId(toInt(f[18], 0)) : talker;

  uint16_t prns[12];
  int count = 0;
  for (int i = 3; i <= 14 && i < n; i++) {
    if (*f[i]) prns[count++] = (uint16_t)atoi(f[i]);
  }
  // ประเภท fix + DOP เหมือนกันทุกประโยค GSA ในรอบเดียวกัน (มาประโยคละระบบ)
  fixType_ = toInt(f[2], 0);
  if (n > 17) {
    pdop_ = *f[15] ? (float)atof(f[15]) : -1;
    vdop_ = *f[17] ? (float)atof(f[17]) : -1;
  }

  if (sys == GnssSystem::Unknown && count > 0) sys = systemFromPrn(prns[0]);
  if (sys == GnssSystem::Unknown) return;

  int k = (int)sys;
  usedCount_[k] = count < MAX_USED_PER_SYSTEM ? count : MAX_USED_PER_SYSTEM;
  for (int i = 0; i < usedCount_[k]; i++) used_[k][i] = prns[i];
}

// $GNGGA,<utc>,<lat>,<N/S>,<lon>,<E/W>,<quality>,<numSats>,<hdop>,...
void SatelliteTracker::handleGga(char **f, int n) {
  if (n < 9) return;
  fixQuality_ = toInt(f[6], 0);
  // ช่องว่าง = ไม่รู้ (-1) ไม่ใช่ 0 ดวง — ตั้งแต่ 0.5.1 จุดเส้นทางส่ง 0 ออกไปเป็นตัวเลข และเว็บตัดจุดที่ < 4 ดวง
  satsUsed_ = toInt(f[7], -1);
  hdop_ = *f[8] ? (float)atof(f[8]) : -1;
}

int SatelliteTracker::snapshot(SatInfo *out, int maxOut) const {
  int n = 0;
  for (int k = 0; k < GNSS_SYSTEM_COUNT; k++) {
    for (int i = 0; i < current_[k].count && n < maxOut; i++) {
      SatInfo s = current_[k].sats[i];
      s.used = false;
      for (int u = 0; u < usedCount_[k]; u++) {
        if (used_[k][u] == s.prn) s.used = true;
      }
      // QZSS ที่มาใน $GPGSV: GSA อาจรายงานไว้ใต้ GPS (system ID 1) หรือ QZSS (ID 5)
      int own = (int)s.system;
      if (own != k && own < GNSS_SYSTEM_COUNT) {
        for (int u = 0; u < usedCount_[own]; u++) {
          if (used_[own][u] == s.prn) s.used = true;
        }
      }
      out[n++] = s;
    }
  }
  return n;
}
