#include "track.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

uint32_t epochFromUtc(int year, int month, int day, int hour, int minute, int second) {
  if (year < 1970 || year > 2105 || month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 ||
      hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60) {
    return 0;
  }
  // days_from_civil: นับวันจาก 1970-01-01 (ปฏิทินเกรกอเรียน, รองรับปีอธิกสุรทิน)
  int y = year - (month <= 2 ? 1 : 0);
  int era = y / 400;
  int yoe = y - era * 400;
  int mp = (month + 9) % 12;
  int doy = (153 * mp + 2) / 5 + day - 1;
  int doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  long days = (long)era * 146097L + doe - 719468L;
  return (uint32_t)(days * 86400L + hour * 3600L + minute * 60L + second);
}

static uint16_t clampU16(double v, double max) {
  if (!(v > 0)) return 0;  // รวม NaN
  if (v > max) v = max;
  return (uint16_t)(v + 0.5);
}

TrackPoint makeTrackPoint(uint32_t t, double lat, double lng, float speedKmh, float courseDeg,
                          float hdop, int sats) {
  TrackPoint p;
  p.t = t;
  p.latE6 = (int32_t)lround(lat * 1e6);
  p.lngE6 = (int32_t)lround(lng * 1e6);
  p.speedX10 = clampU16(speedKmh * 10.0, 4000);  // 400 km/h = เพดานที่ server รับ
  double c = fmod((double)courseDeg, 360.0);
  if (c < 0) c += 360.0;
  p.courseX10 = clampU16(c * 10.0, 3600);
  p.hdopX10 = (hdop >= 0 && hdop < 25.4f) ? (uint8_t)lroundf(hdop * 10) : 0xFF;
  p.sats = (sats >= 0 && sats < 255) ? (uint8_t)sats : 0xFF;
  return p;
}

double trackDistanceM(const TrackPoint &a, const TrackPoint &b) {
  const double R = 6371000.0, D2R = 3.14159265358979323846 / 180.0;
  double lat1 = a.latE6 * 1e-6 * D2R, lat2 = b.latE6 * 1e-6 * D2R;
  double dLat = lat2 - lat1, dLng = (b.lngE6 - a.lngE6) * 1e-6 * D2R;
  double h = sin(dLat / 2) * sin(dLat / 2) + cos(lat1) * cos(lat2) * sin(dLng / 2) * sin(dLng / 2);
  return 2 * R * asin(sqrt(h < 1 ? h : 1));
}

// ---------- NMEA RMC ----------
namespace {

bool nmeaChecksumOk(const char *line) {
  const char *star = strchr(line, '*');
  if (!star || strlen(star) < 3 || line[0] != '$') return false;
  uint8_t sum = 0;
  for (const char *p = line + 1; p < star; p++) sum ^= (uint8_t)*p;
  char hex[3] = {star[1], star[2], 0};
  return sum == (uint8_t)strtol(hex, nullptr, 16);
}

double nmeaCoord(const char *v, const char *hemi) {
  double raw = atof(v);
  int deg = (int)(raw / 100);
  double d = deg + (raw - deg * 100.0) / 60.0;
  return (hemi[0] == 'S' || hemi[0] == 'W') ? -d : d;
}

int twoDigits(const char *s) { return (s[0] - '0') * 10 + (s[1] - '0'); }

bool allDigits(const char *s, int n) {
  for (int i = 0; i < n; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
  }
  return true;
}

}  // namespace

bool parseRmc(const char *line, TrackPoint &out) {
  // $xxRMC — talker ได้ทุกแบบ (GP / GN / GL / GA / GB)
  if (!line || strlen(line) < 7 || line[0] != '$' || strncmp(line + 3, "RMC,", 4) != 0) return false;
  if (!nmeaChecksumOk(line)) return false;

  char buf[128];
  size_t len = strcspn(line, "*");
  if (len >= sizeof(buf)) return false;
  memcpy(buf, line, len);
  buf[len] = 0;

  // แยกช่อง (ช่องว่างติดกันต้องได้สตริงว่าง จึงไม่ใช้ strtok)
  const int MAX_F = 14;
  const char *f[MAX_F] = {};
  int n = 0;
  char *p = buf;
  while (n < MAX_F) {
    f[n++] = p;
    char *comma = strchr(p, ',');
    if (!comma) break;
    *comma = 0;
    p = comma + 1;
  }
  // 0 $xxRMC, 1 time, 2 status, 3 lat, 4 N/S, 5 lon, 6 E/W, 7 knots, 8 course, 9 date
  if (n < 10) return false;
  if (f[2][0] != 'A') return false;  // V = ยังไม่มีพิกัด
  if (strlen(f[1]) < 6 || !allDigits(f[1], 6) || strlen(f[9]) != 6 || !allDigits(f[9], 6)) return false;
  if (!f[3][0] || !f[5][0] || !f[4][0] || !f[6][0]) return false;

  uint32_t t = epochFromUtc(2000 + twoDigits(f[9] + 4), twoDigits(f[9] + 2), twoDigits(f[9]),
                            twoDigits(f[1]), twoDigits(f[1] + 2), twoDigits(f[1] + 4));
  if (t < TRACK_MIN_VALID_T) return false;

  out = makeTrackPoint(t, nmeaCoord(f[3], f[4]), nmeaCoord(f[5], f[6]), (float)(atof(f[7]) * 1.852),
                       f[8][0] ? (float)atof(f[8]) : 0.0f, -1, -1);
  return true;
}

// ---------- Sampler ----------
const char *trackModeName(TrackMode m) { return m == TrackMode::Parked ? "parked" : "moving"; }

bool Sampler::offer(const TrackPoint &p) {
  if (p.t < TRACK_MIN_VALID_T) return false;
  if (haveSeen_ && p.t <= lastSeenT_) return false;  // RMC กับ CGPSINFO วินาทีเดียวกัน / ย้อนหลัง
  haveSeen_ = true;
  lastSeenT_ = p.t;

  float speed = p.speedX10 / 10.0f;
  bool changed = false;

  if (mode_ == TrackMode::Moving) {
    if (speed < cfg_.parkSpeedKmh) {
      if (!slow_ || trackDistanceM(anchor_, p) > cfg_.parkRadiusM) {
        // เริ่มนิ่ง หรือยังค่อยๆ เคลื่อนออกนอกรัศมี -> นับใหม่จากจุดนี้
        slow_ = true;
        slowSinceT_ = p.t;
        anchor_ = p;
      } else if (p.t - slowSinceT_ >= cfg_.parkAfterS) {
        mode_ = TrackMode::Parked;
        fastCount_ = 0;
        changed = true;
      }
    } else {
      slow_ = false;
    }
  } else {
    fastCount_ = speed >= cfg_.wakeSpeedKmh ? fastCount_ + 1 : 0;
    if (fastCount_ >= 2 || trackDistanceM(anchor_, p) > cfg_.wakeRadiusM) {
      mode_ = TrackMode::Moving;
      slow_ = false;
      woke_ = true;
      changed = true;
    }
  }

  if (changed || !haveRecorded_ || p.t - lastRecordedT_ >= intervalS()) {
    haveRecorded_ = true;
    lastRecordedT_ = p.t;
    return true;
  }
  return false;
}

// ---------- record บน flash ----------
static void putU16(uint8_t *b, uint16_t v) {
  b[0] = (uint8_t)v;
  b[1] = (uint8_t)(v >> 8);
}
static void putU32(uint8_t *b, uint32_t v) {
  for (int i = 0; i < 4; i++) b[i] = (uint8_t)(v >> (8 * i));
}
static uint16_t getU16(const uint8_t *b) { return (uint16_t)(b[0] | (b[1] << 8)); }
static uint32_t getU32(const uint8_t *b) {
  return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
}

size_t encodeTrackRecord(const TrackBatch &b, uint8_t *buf, size_t cap) {
  size_t need = trackRecordSize(b.count);
  if (b.count == 0 || need > cap) return 0;
  buf[0] = TRACK_RECORD_MAGIC;
  buf[1] = (uint8_t)b.mode;
  putU16(buf + 2, b.count);
  uint8_t *o = buf + TRACK_RECORD_HEADER;
  for (uint16_t i = 0; i < b.count; i++, o += TRACK_POINT_BYTES) {
    const TrackPoint &p = b.pts[i];
    putU32(o, p.t);
    putU32(o + 4, (uint32_t)p.latE6);
    putU32(o + 8, (uint32_t)p.lngE6);
    putU16(o + 12, p.speedX10);
    putU16(o + 14, p.courseX10);
    o[16] = p.hdopX10;
    o[17] = p.sats;
  }
  return need;
}

size_t trackRecordSizeFromHeader(const uint8_t *h) {
  if (h[0] != TRACK_RECORD_MAGIC || h[1] > 1) return 0;
  uint16_t count = getU16(h + 2);
  if (count == 0 || count > TRACK_BATCH_MAX_POINTS) return 0;
  return trackRecordSize(count);
}

bool decodeTrackRecord(const uint8_t *buf, size_t len, TrackBatch &out) {
  if (len < TRACK_RECORD_HEADER) return false;
  size_t size = trackRecordSizeFromHeader(buf);
  if (size == 0 || size > len) return false;
  out.mode = buf[1] == 1 ? TrackMode::Parked : TrackMode::Moving;
  out.count = getU16(buf + 2);
  const uint8_t *i = buf + TRACK_RECORD_HEADER;
  for (uint16_t k = 0; k < out.count; k++, i += TRACK_POINT_BYTES) {
    TrackPoint &p = out.pts[k];
    p.t = getU32(i);
    p.latE6 = (int32_t)getU32(i + 4);
    p.lngE6 = (int32_t)getU32(i + 8);
    p.speedX10 = getU16(i + 12);
    p.courseX10 = getU16(i + 14);
    p.hdopX10 = i[16];
    p.sats = i[17];
  }
  return true;
}

// ---------- JSON ----------
// องศา x 1e6 -> "13.756331" / "-0.000123" (ไม่ใช้ %f เพื่อไม่ให้ทศนิยมเพี้ยน)
static int fmtE6(char *o, size_t cap, int32_t v) {
  long a = v < 0 ? -(long)v : (long)v;
  return snprintf(o, cap, "%s%ld.%06ld", v < 0 ? "-" : "", a / 1000000L, a % 1000000L);
}

int appendBatchJson(char *buf, size_t cap, const TrackBatch &b) {
  size_t used = 0;
  auto put = [&](int n) -> bool {
    if (n < 0 || (size_t)n >= cap - used) return false;
    used += (size_t)n;
    return true;
  };
  if (cap == 0) return -1;
  if (!put(snprintf(buf, cap, "{\"mode\":\"%s\",\"pts\":[", trackModeName(b.mode)))) return -1;
  for (uint16_t i = 0; i < b.count; i++) {
    const TrackPoint &p = b.pts[i];
    char lat[16], lng[16];
    fmtE6(lat, sizeof(lat), p.latE6);
    fmtE6(lng, sizeof(lng), p.lngE6);
    int hdop10 = p.hdopX10 == 0xFF ? -1 : p.hdopX10;
    int sats = p.sats == 0xFF ? -1 : p.sats;
    char hdop[8];
    if (hdop10 < 0) {
      snprintf(hdop, sizeof(hdop), "-1");
    } else {
      snprintf(hdop, sizeof(hdop), "%d.%d", hdop10 / 10, hdop10 % 10);
    }
    if (!put(snprintf(buf + used, cap - used, "%s[%lu,%s,%s,%u.%u,%u.%u,%s,%d]", i ? "," : "",
                      (unsigned long)p.t, lat, lng, p.speedX10 / 10, p.speedX10 % 10,
                      p.courseX10 / 10, p.courseX10 % 10, hdop, sats))) {
      return -1;
    }
  }
  if (!put(snprintf(buf + used, cap - used, "]}"))) return -1;
  return (int)used;
}
