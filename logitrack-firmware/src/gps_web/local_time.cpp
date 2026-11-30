#include "local_time.h"

#include <stdint.h>
#include <stdio.h>

namespace {

// แปลงวันที่ <-> จำนวนวันนับจาก 1970-01-01 (อัลกอริทึม days_from_civil ของ Howard Hinnant)
// ใช้แทน mktime/timegm เพื่อไม่ต้องพึ่ง timezone ของระบบ
long daysFromCivil(int y, unsigned m, unsigned d) {
  y -= m <= 2;
  const long era = (y >= 0 ? y : y - 399) / 400;
  const unsigned yoe = (unsigned)(y - era * 400);
  const unsigned doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
  const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (long)doe - 719468;
}

void civilFromDays(long z, int &y, unsigned &m, unsigned &d) {
  z += 719468;
  const long era = (z >= 0 ? z : z - 146096) / 146097;
  const unsigned doe = (unsigned)(z - era * 146097);
  const unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  const unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  const unsigned mp = (5 * doy + 2) / 153;
  d = doy - (153 * mp + 2) / 5 + 1;
  m = mp < 10 ? mp + 3 : mp - 9;
  y = (int)yoe + (int)(era * 400) + (m <= 2);
}

}  // namespace

bool formatLocalTime(const char *dateYmd, const char *utcHms, int offsetMinutes, char *out,
                     size_t outSize) {
  int y;
  unsigned mo, d, h, mi, s;
  if (sscanf(dateYmd, "%d-%u-%u", &y, &mo, &d) != 3) return false;
  if (sscanf(utcHms, "%u:%u:%u", &h, &mi, &s) != 3) return false;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return false;

  int64_t t = (int64_t)daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s;
  t += (int64_t)offsetMinutes * 60;

  long days = (long)(t / 86400);
  long secs = (long)(t % 86400);
  if (secs < 0) {
    secs += 86400;
    days -= 1;
  }
  civilFromDays(days, y, mo, d);

  snprintf(out, outSize, "%04d-%02u-%02u %02ld:%02ld:%02ld", y, mo, d, secs / 3600,
           (secs / 60) % 60, secs % 60);
  return true;
}
