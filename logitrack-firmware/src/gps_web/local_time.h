#pragma once

#include <stddef.h>

// แปลงเวลา GPS (UTC) เป็นเวลาท้องถิ่น — รองรับข้ามวัน / เดือน / ปี / ปีอธิกสุรทิน
//   dateYmd  "YYYY-MM-DD"   (จาก GnssFix::date)
//   utcHms   "HH:MM:SS"     (จาก GnssFix::utc)
//   out      "YYYY-MM-DD HH:MM:SS" (ต้องมีที่อย่างน้อย 20 ตัวอักษร)
// คืนค่า false ถ้าอ่านวันที่/เวลาไม่ได้ (เช่นยังไม่ fix -> สตริงว่าง)
bool formatLocalTime(const char *dateYmd, const char *utcHms, int offsetMinutes, char *out,
                     size_t outSize);
