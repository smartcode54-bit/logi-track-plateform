#pragma once

// ส่งชุดเส้นทางเข้า LogiTrack — ปลายทางขึ้นกับ URL ที่ตั้งใน /settings (payload และ key แบบเดียวกัน):
//   Go:       https://<api-domain>/public/v1/gps/tracks (ADR 0034)
//   Firebase: Cloud Function ingestGpsTrack (ADR 0033)
//
//   POST <url>?d=<IMEI>   Authorization: Bearer <device key>   body = payload v1 (JSON)
//
// - ส่งของเก่าสุดก่อน หลายชุดต่อครั้ง (ไม่เกิน MAX_BATCHES / MAX_BODY)
// - 200 = server จัดการครบทุกชุดแล้ว (รับ หรือปฏิเสธรายชุด) -> ลบทุกชุดที่ส่งออกจากคิว (ไม่อ่าน accepted/rejected)
// - 400 = รูปแบบผิดทั้งก้อน -> ทิ้งทุกชุดใน request นั้น (ส่งซ้ำก็ผิดเหมือนเดิม)
// - 401/403 = key ผิด / เครื่องถูกปิด -> หยุดส่ง เก็บคิวไว้ ลองใหม่ทุก 15 นาที
// - อื่นๆ (5xx, 7xx ของโมดูล, หมดเวลา) -> รอแล้วลองใหม่ 30 วิ -> 60 -> ... สูงสุด 5 นาที

#include <Arduino.h>

#include "sim7600.h"
#include "track.h"
#include "track_queue.h"

// ค่าที่ main ใส่ให้ทุกครั้งที่ส่ง (status ในแต่ละ request)
struct UplinkStatus {
  float vbat = 0;      // 0 = ไม่รู้
  float vbatMin = 0;
  int gpsGrade = 0;    // 0-4
  int netGrade = 0;    // 0-4
  int rsrp = 0;        // dBm, 0 = ไม่รู้
  int modemDrops = 0;
  uint32_t uptimeS = 0;
  const char *bootReason = "";
  TrackMode mode = TrackMode::Moving;
};

class Uplink {
 public:
  static const int MAX_BATCHES = 30;
  static const size_t MAX_BODY = 24 * 1024;  // ~2 วิบน UART 115200 — NMEA ระหว่างนั้นรอใน RX buffer 16 KB

  bool begin(Sim7600 &modem, TrackQueue &queue, const char *fwVersion);
  void configure(const String &url, const String &key, const String &imei);
  bool configured() const { return url_.length() && key_.length() && imei_.length() == 15; }

  // ปิดชุดแล้ว / ถึงรอบ heartbeat -> ส่งรอบถัดไปที่ทำได้
  void requestSend() { pending_ = true; }
  // เรียกทุก loop — canSend = มีเน็ต และ socket ของโมดูลไม่ถูกใช้ (AGPS / LBS / NTP)
  // makeStatus ถูกเรียกเฉพาะตอนจะส่งจริง
  void tick(bool canSend, UplinkStatus (*makeStatus)());

  // สำหรับหน้าเว็บ / Serial
  String json() const;
  String summary() const;

 private:
  int send(const UplinkStatus &st);
  int buildBody(const UplinkStatus &st, int batches);
  void scheduleRetry(uint32_t now);

  Sim7600 *modem_ = nullptr;
  TrackQueue *queue_ = nullptr;
  const char *fw_ = "";
  TrackBatch *batches_ = nullptr;
  char *body_ = nullptr;

  String url_, key_, imei_;
  bool pending_ = false;
  bool authBlocked_ = false;
  uint32_t nextAttemptMs_ = 0;
  uint32_t backoffMs_ = 0;
  uint32_t lastAttemptMs_ = 0;
  uint32_t lastOkMs_ = 0;
  int lastStatus_ = 0;
  String lastError_;
  uint32_t requests_ = 0;
  uint32_t failures_ = 0;
  uint32_t batchesSent_ = 0;
  uint32_t pointsSent_ = 0;
  uint32_t bytesUp_ = 0;  // body + header โดยประมาณ — ไม่รวม TLS (ยอดจริงดูจากแพ็กเกจซิม)
  uint32_t batchesDropped400_ = 0;
  int unreadable_ = 0;  // อ่านหัวคิวไม่ได้ติดกันกี่รอบ
};
