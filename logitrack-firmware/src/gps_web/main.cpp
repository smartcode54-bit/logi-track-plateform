// อ่านพิกัด GPS จากโมดูล SIMCom (SIM7600 หรือ A76xx — ตัวที่ใช้จริงคือ A7608SA-H) แล้วเปิดหน้าเว็บดูผ่าน WiFi
//
// การต่อสาย (ESP32-S3 <-> บอร์ดโมดูล):
//   GPIO17 (TX)  ->  RXD ของ SIM7600
//   GPIO18 (RX)  <-  TXD ของ SIM7600
//   GND          --  GND   (ต้องต่อร่วมกันเสมอ)
//   ไฟเลี้ยง SIM7600 ใช้แหล่งจ่ายของมันเอง (กินกระแสพีค ~2A) ห้ามดึงจากขา 3V3 ของ ESP32
//
// หน้าเว็บ:   http://<IP ที่พิมพ์ใน Serial Monitor>/   หรือ   http://logitrack-gps.local/
// JSON:      /api/location   /api/uplink
// ตั้งค่า:     /settings  (รหัสเครื่อง + URL ส่งข้อมูลเข้า LogiTrack)
//
// ส่งเส้นทางเข้า LogiTrack (ADR 0032): จุดทุก 2 วิขณะวิ่ง / 60 วิขณะจอด, ส่งเป็นชุดทุก 30 วิ / 5 นาที
// ชุดที่ยังส่งไม่ได้เก็บบน flash (LittleFS) — ดู track.h, track_queue.h, uplink.h
//
// ไฟ RGB บนบอร์ด:  แดง = SIM7600 ไม่ตอบ, เหลือง = กำลังหาดาวเทียม, เขียว = ได้พิกัดแล้ว

#include <Arduino.h>
#include <ESPmDNS.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>

#include "local_time.h"
#include "nmea.h"
#include "sim7600.h"
#include "track.h"
#include "track_queue.h"
#include "uplink.h"
#include "check_page.h"

// เวอร์ชันมาจาก scripts/fw_version.py ตอน build — ค่าสำรองไว้กรณีคอมไพล์นอก PlatformIO
#ifndef FW_VERSION
#define FW_VERSION "0.0.0"
#define FW_BUILD "unknown"
#define FW_VERSION_FULL "0.0.0+unknown"
#endif

#if __has_include("secrets.h")
#include "secrets.h"
#else
#warning "include/secrets.h not found - using secrets.example.h (hotspot only). Copy it to secrets.h and set your WiFi."
#include "secrets.example.h"
#endif

// ค่าเริ่มต้นของการส่งข้อมูล — ใช้เมื่อยังไม่เคยตั้งในหน้า /settings (ค่าที่ตั้งแล้วเก็บใน NVS)
// secrets.h รุ่นเก่าไม่มีสองตัวนี้ -> ว่าง = ต้องตั้งผ่านหน้าเว็บ
#ifndef INGEST_URL_DEFAULT
#define INGEST_URL_DEFAULT ""
#endif
#ifndef DEVICE_KEY_DEFAULT
#define DEVICE_KEY_DEFAULT ""
#endif
// ---------- ตั้งค่าการต่อสาย ----------
static const int SIM_RX_PIN = 18;  // ESP32 RX  <- SIM7600 TXD
static const int SIM_TX_PIN = 17;  // ESP32 TX  -> SIM7600 RXD
static const uint32_t SIM_BAUD = 115200;
// ขา PWRKEY: -1 = ไม่ได้ต่อ (บอร์ดเปิดเครื่องเองหรือกดปุ่มบนบอร์ด)
static const int SIM_PWRKEY_PIN = -1;
static const bool SIM_PWRKEY_ACTIVE_HIGH = true;  // ต่อผ่านทรานซิสเตอร์ = true

static const char *HOSTNAME = "logitrack-gps";
// เวลาท้องถิ่นที่แสดง — GPS ให้มาเป็น UTC เสมอ (ไทย = UTC+7)
static const int TZ_OFFSET_MINUTES = 7 * 60;
static const char *TZ_LABEL = "UTC+7";

static const uint32_t POLL_INTERVAL_MS = 2000;
static const uint32_t PWRKEY_RETRY_MS = 30000;
static const int MAX_POLL_FAILURES = 3;

// ---------- สถานะ ----------
enum class ModemState { NoResponse, GnssOff, Searching, Fix };

static Sim7600 modem(Serial1, SIM_PWRKEY_PIN, SIM_PWRKEY_ACTIVE_HIGH);
static WebServer server(80);

static const char *bootReason = "unknown";  // สาเหตุรีบูตครั้งล่าสุด (ตั้งใน setup)
static ModemState modemState = ModemState::NoResponse;
static GnssFix lastFix;            // พิกัดล่าสุดที่ valid
static uint32_t lastFixAtMs = 0;   // 0 = ยังไม่เคยได้พิกัด
static uint32_t lastPollMs = 0;
static uint32_t lastPwrKeyMs = 0;
static uint32_t lastLogMs = 0;
static int pollFailures = 0;
// หลังสั่งเปิด GNSS (A76xx) ต้องรอบูตหลายวินาที ระหว่างนั้น AT+CGPSINFO ตอบ ERROR — อย่าสั่งเปิดซ้ำ
static const uint32_t GNSS_BOOT_GRACE_MS = 30000;
static uint32_t lastGnssStartMs = 0;
static bool gnssAnswering = false;  // AT+CGPSINFO ตอบ OK แล้ว = GNSS บูตเสร็จ (AT+CAGPS ใช้ได้)

// ไฟเลี้ยงโมดูล (AT+CBC) — อ่านทุกรอบ poll ไว้จับว่าไฟตกก่อนโมดูลดับหรือเปล่า
static const float VBAT_LOW = 3.5f;  // ต่ำกว่านี้ = แบตอ่อน / แหล่งจ่ายไม่พอ (โมดูลรีเซ็ตที่ ~3.4 V)
static float vbat = 0;               // ค่าล่าสุด, 0 = ยังไม่เคยอ่านได้
static float vbatMin = 0;            // ต่ำสุดตั้งแต่ ESP32 บูต
static uint32_t vbatAtMs = 0;
static int modemDrops = 0;           // โมดูลหยุดตอบกี่ครั้งตั้งแต่บูต
static const int VBAT_HIST_LEN = 60; // ~2 นาทีล่าสุด (poll ทุก 2 วิ)
static uint16_t vbatHist[VBAT_HIST_LEN];
static int vbatHistHead = 0;
static int vbatHistCount = 0;

static void readSupply() {
  float v = modem.supplyVoltage();
  if (v <= 0) return;
  static uint32_t lastLowLogMs = 0;
  if (v < VBAT_LOW && (lastLowLogMs == 0 || millis() - lastLowLogMs > 10000)) {
    lastLowLogMs = millis();
    Serial.printf("[power] LOW module supply %.3f V - weak battery / adapter can't deliver ~2 A peaks\n", v);
  }
  vbat = v;
  vbatAtMs = millis();
  if (vbatMin == 0 || v < vbatMin) vbatMin = v;
  vbatHist[vbatHistHead] = (uint16_t)lroundf(v * 1000.0f);
  vbatHistHead = (vbatHistHead + 1) % VBAT_HIST_LEN;
  if (vbatHistCount < VBAT_HIST_LEN) vbatHistCount++;
}

// เวลาจากเครือข่ายมือถือ (AT+CCLK?) — แสดงแทนเวลา GPS ระหว่างยังไม่ fix
static char netTime[24] = "";  // "YYYY-MM-DD HH:MM:SS" ในเขต TZ_OFFSET_MINUTES
static uint32_t netTimeAtMs = 0;
static const uint32_t NET_TIME_STALE_MS = 10000;

// ดาวเทียมรายดวง (จาก NMEA GSV/GSA ที่โมดูลส่งออกมาตลอด)
static SatelliteTracker satellites;
static bool nmeaOutput = false;

// ---------- เส้นทาง: เก็บจุด -> ชุด -> คิวบน flash -> ส่ง (ADR 0032) ----------
static const uint32_t SEND_MOVING_MS = 30000;          // วิ่ง: ส่งทุก 30 วิ
static const uint32_t SEND_PARKED_MS = 5 * 60000UL;    // จอด / ไม่มีพิกัด: ทุก 5 นาที (heartbeat)
static const uint32_t MOVING_RECENT_MS = 60000;        // บันทึกจุดล่าสุดไม่เกินนี้ = ยังถือว่าวิ่งอยู่
static const size_t QUEUE_CAP_BYTES = 2600 * 1024UL;   // ~72 ชม. ของการวิ่ง (partition LittleFS 3.4 MB)
static const char *PREFS_NS = "uplink";

static Sampler sampler;
static TrackBatch openBatch;          // ชุดที่กำลังเก็บ (RAM) — ปิดทุก 30 วิ / 5 นาที แล้วลง flash
static uint32_t nextCloseMs = 30000;
static uint32_t lastPointMs = 0;      // บันทึกจุดลงชุดล่าสุด (millis)
static uint32_t droppedPoints = 0;    // ชุดเต็มก่อนถึงรอบปิด (ไม่ควรเกิด)
static TrackQueue trackQueue;
static Uplink uplink;
static bool fsReady = false;
static String deviceImei;             // จาก AT+CGSN (จำไว้ใน NVS)
static String ingestUrl;
static String deviceKey;
// 4G เปิด/ปิดจากหน้า /settings (NVS "cell", จำข้ามการรีบูต) — ปิด = AT+CFUN=4 แม้มีซิม
// จุดยังลงคิวตามปกติ แล้วส่งตามหลังเมื่อเปิดคืน (คิว ~72 ชม.)
static bool cellularEnabled = true;
static bool radioPolicyDirty = false;  // เพิ่งเปลี่ยนในหน้า /settings -> loop สั่งโมดูลรอบถัดไป (handler ไม่คุยกับโมดูลเอง)

// เรียกได้ทั้งจาก loop และจาก NMEA handler (ซึ่งทำงานระหว่างรอคำสั่ง AT รวมถึงตอนกำลังส่ง)
// — แตะแค่ sampler + openBatch เท่านั้น การปิดชุด/เขียน flash ทำใน loop
static void recordPoint(TrackPoint p) {
  if (satellites.fixQuality() > 0) {  // RMC ไม่มี HDOP / จำนวนดาวเทียม — เอาจาก GGA รอบล่าสุด
    // HDOP แย่มาก / ดาวเทียม 0 ส่งเป็นตัวเลขจริง ไม่ใช่ "ไม่รู้" — เว็บตัดจุดเหล่านี้ได้ (0.5.1)
    p.hdopX10 = encodeHdopX10(satellites.hdop());
    p.sats = encodeSats(satellites.satsUsed());
  }
  if (!sampler.offer(p)) return;
  if (!openBatch.add(p)) {
    droppedPoints++;
    return;
  }
  lastPointMs = millis();
}

static void onNmeaLine(const char *line) {
  satellites.feed(line, millis());
  TrackPoint p;
  if (parseRmc(line, p)) recordPoint(p);
}

// AT+CGPSINFO (ทุก 2 วิ) เป็นแหล่งสำรองเผื่อโมดูลไม่ส่ง RMC — จุดเวลาซ้ำกับ RMC ถูก sampler ข้ามเอง
// พิกัดนอกช่วง (ค่าขยะ) ไม่ผ่าน parseRmc — ทางนี้ Sampler::offer ตรวจด้วย trackPointInRange()
static void recordGnssFix(const GnssFix &fix) {
  int y, mo, d, h, mi, s;
  if (sscanf(fix.date, "%d-%d-%d", &y, &mo, &d) != 3 || sscanf(fix.utc, "%d:%d:%d", &h, &mi, &s) != 3) return;
  uint32_t t = epochFromUtc(y, mo, d, h, mi, s);
  if (t < TRACK_MIN_VALID_T) return;
  recordPoint(makeTrackPoint(t, fix.lat, fix.lon, fix.speedKmh, fix.courseDeg, -1, -1));
}

// ค่าการส่ง: NVS ก่อน แล้วค่อยค่าเริ่มต้นจาก secrets.h — key ไม่พิมพ์ลง Serial เด็ดขาด
static void loadUplinkConfig() {
  Preferences p;
  p.begin(PREFS_NS, true);
  ingestUrl = p.getString("url", INGEST_URL_DEFAULT);
  deviceKey = p.getString("key", DEVICE_KEY_DEFAULT);
  deviceImei = p.getString("imei", "");
  cellularEnabled = p.getBool("cell", true);
  p.end();
}

static void applyUplinkConfig() { uplink.configure(ingestUrl, deviceKey, deviceImei); }

// ชื่อ hotspot = AP_SSID + 4 ตัวท้ายของ IMEI (กันสับสนเมื่อมีหลายเครื่องใกล้กัน)
// เครื่องใหม่ที่ยังไม่เคยอ่าน IMEI ใช้ AP_SSID เฉยๆ จนกว่าโมดูลจะตอบ
static String apName() {
  String name = AP_SSID;
  if (deviceImei.length() == 15) name += "-" + deviceImei.substring(11);
  return name;
}

static void readImei() {
  String imei = modem.imei();
  if (imei.length() != 15) {
    Serial.println("[uplink] could not read IMEI (AT+CGSN) - will retry when the module restarts");
    return;
  }
  if (imei != deviceImei) {
    deviceImei = imei;
    Preferences p;
    p.begin(PREFS_NS, false);
    p.putString("imei", imei);
    p.end();
    applyUplinkConfig();
    // IMEI เพิ่งรู้ / เปลี่ยนโมดูล -> ตั้งชื่อ hotspot ใหม่ (เครื่องที่ต่ออยู่จะหลุดครั้งเดียว)
    if (WiFi.getMode() == WIFI_AP && WiFi.softAP(apName().c_str(), AP_PASSWORD)) {
      Serial.printf("[wifi] hotspot renamed to \"%s\"\n", apName().c_str());
    }
  }
  Serial.printf("[uplink] device IMEI %s\n", deviceImei.c_str());
}

static void restartAgps();  // อยู่ในส่วน "เน็ตมือถือ"

static bool startGnss() {
  if (!modem.configure()) return false;
  lastGnssStartMs = millis();
  gnssAnswering = false;
  restartAgps();  // GNSS เพิ่งเปิดใหม่ — ข้อมูล A-GNSS ที่โหลดไว้หายไปกับมันแล้ว
  bool wasOn = nmeaOutput;
  nmeaOutput = modem.enableNmeaOutput();
  if (nmeaOutput != wasOn) {
    Serial.println(nmeaOutput ? "[gps] NMEA output on (satellite list available)"
                              : "[gps] module has no NMEA output on UART - satellite list unavailable");
  }
  return true;
}

// ---------- ซิม ----------
// ไม่มีซิม -> ปิดวิทยุ 4G (AT+CFUN=4) ใช้ GPS อย่างเดียว: ไม่ต้องสแกนหาเครือข่ายเปล่าๆ ประหยัดไฟ
// มีซิม   -> เปิดวิทยุ 4G + เน็ต แล้วใช้ช่วยหาพิกัด (ดู "เน็ตมือถือ" ข้างล่าง)
// ปิด 4G ในหน้า /settings -> ปิดวิทยุเหมือนไม่มีซิม (cellularEnabled)
// GNSS ทำงานต่อได้ทั้งสองแบบ (ทดสอบกับ A7608SA-H แล้ว)
// หมายเหตุ: โมดูลไม่ตรวจซิมที่ใส่ตอนเปิดเครื่อง — ปิดไฟบอร์ดก่อนใส่ซิม
static const uint32_t SIM_RECHECK_MS = 60000;
// ตั้งปิด 4G ไว้แต่วิทยุยังเปิดอยู่ (โมดูลเพิ่งบูต / สั่งปิดไม่สำเร็จ) -> ลองใหม่ถี่กว่ารอบเช็กซิม
static const uint32_t RADIO_OFF_RETRY_MS = 5000;
static SimState simState = SimState::Unknown;
static int cellularOn = -1;  // -1 = ยังไม่ได้ตั้ง, 0 = ปิด, 1 = เปิด
static uint32_t lastSimCheckMs = 0;

static const char *simName(SimState s) {
  switch (s) {
    case SimState::Ready: return "ready";
    case SimState::Missing: return "missing";
    case SimState::Locked: return "locked";
    case SimState::Unknown: return "unknown";
  }
  return "unknown";
}

static void resetNet();  // อยู่ในส่วน "เน็ตมือถือ"

static void applySimPolicy() {
  lastSimCheckMs = millis();
  radioPolicyDirty = false;
  SimState s = modem.simState();
  if (s != simState) Serial.printf("[sim] %s\n", simName(s));
  simState = s;
  // โมดูลยังเช็กซิมไม่เสร็จ — อย่าเพิ่งเปิดวิทยุ; แต่ถ้าตั้งปิด 4G ไว้ ปิดได้เลย
  // (โมดูลบูตมาเป็น CFUN=1 และเริ่มหาเครือข่ายเอง — ยิ่งปิดเร็ว ยิ่งไม่กินไฟตอนส่งคลื่น)
  if (s == SimState::Unknown && cellularEnabled) return;

  bool want = cellularEnabled && s != SimState::Missing;
  if (cellularOn == (want ? 1 : 0)) return;
  if (modem.setCellularRadio(want)) {
    cellularOn = want ? 1 : 0;
    if (!want) resetNet();  // เลิกถือว่าเน็ตพร้อมทันที — ไม่ให้ uplink เริ่มส่งก่อนรอบ pollNetwork ถัดไป
    Serial.println(want                ? "[sim] cellular radio ON"
                   : !cellularEnabled ? "[sim] 4G switched off in /settings -> cellular radio OFF, GPS only (points stay in the queue)"
                                      : "[sim] no SIM -> cellular radio OFF, GPS only");
    if (want && !modem.enableNetworkTimeSync()) {
      Serial.printf("[sim] network time sync (AT+CTZU=1) failed: %s\n", modem.lastFailure().c_str());
    }
  } else {
    Serial.printf("[sim] failed to switch cellular radio: %s\n", modem.lastFailure().c_str());
  }
}

// ---------- เน็ตมือถือ: A-GNSS + พิกัดจากเสาสัญญาณ ----------
// A-GNSS (AT+CAGPS): โหลดข้อมูลวงโคจรดาวเทียมทางเน็ต -> จับพิกัดได้ในไม่กี่วินาทีแทนหลายนาที
// LBS    (AT+CLBS):  พิกัดคร่าวๆ (หลักร้อยเมตร-กิโล) จากเสาที่เกาะอยู่ — ใช้ได้ในอาคาร ระหว่างยังไม่ fix
// ทั้งสองต้องมีซิม + แพ็กเกจเน็ต; ผลตอบกลับมาทีหลังเป็น URC (ดู onUrc)
static const char *SIM_APN = "internet";  // AIS (True/dtac ก็ใช้ "internet")
static const uint32_t NET_POLL_MS = 10000;
static const uint32_t URC_TIMEOUT_MS = 20000;         // คู่มือบอกตอบภายใน 9 วิ — เผื่อเน็ตช้า
static const uint32_t AGPS_RETRY_MS = 5 * 60000UL;    // ล้มเหลว -> ลองใหม่ทุก 5 นาที
static const uint32_t AGPS_REFRESH_MS = 2 * 3600000UL;  // สำเร็จแล้ว ข้อมูลใช้ได้หลายชั่วโมง
static const uint32_t CLBS_INTERVAL_MS = 2 * 60000UL;  // ขอพิกัดเสาซ้ำทุก 2 นาทีระหว่างยังไม่ fix

enum class AgpsState { Idle, Pending, Ok, Failed };

static bool netRegistered = false;
static int netDbm = 0;
static ServingCell servCell;  // AT+CPSI? ล่าสุด
static String netOperator;
static bool dataUp = false;
static String dataIp;
static uint32_t lastNetMs = 0;

static AgpsState agpsState = AgpsState::Idle;
static String agpsDetail;  // ข้อความล่าสุด เช่น "success." / "103"
static uint32_t agpsSentMs = 0;
static uint32_t agpsDoneMs = 0;

// NTP: ตั้งนาฬิกาโมดูลผ่านเน็ต (AIS ไม่ส่งเวลามาตอนเกาะเสา) — ให้ช่อง "เวลา เครือข่าย" มีค่า
static const char *NTP_HOST = "pool.ntp.org";
static const uint32_t NTP_RETRY_MS = 5 * 60000UL;     // ยังไม่ได้เวลา -> ลองใหม่ทุก 5 นาที
static const uint32_t NTP_RESYNC_MS = 6 * 3600000UL;  // ได้แล้ว -> ตั้งซ้ำทุก 6 ชม. (นาฬิกาโมดูลเดิน)
static bool ntpPending = false;
static uint32_t ntpSentMs = 0;
static uint32_t ntpOkMs = 0;  // 0 = ยังไม่เคยสำเร็จ

static bool clbsPending = false;
static uint32_t clbsSentMs = 0;
static uint32_t lastClbsMs = 0;
static int clbsLastCode = -1;
static CellFix cellFix;
static uint32_t cellFixAtMs = 0;  // 0 = ยังไม่เคยได้

static const char *agpsName(AgpsState s) {
  switch (s) {
    case AgpsState::Idle: return "idle";
    case AgpsState::Pending: return "pending";
    case AgpsState::Ok: return "ok";
    case AgpsState::Failed: return "failed";
  }
  return "idle";
}

// รหัสผิดพลาดของ AT+CLBS (A76XX LBS Application Note 2.2.1)
static const char *clbsError(int code) {
  switch (code) {
    case 1: return "server: parameter error";
    case 2: return "server: service out of time";
    case 3: return "server: location failed (no data for this cell)";
    case 4: return "server: query timeout";
    case 5: return "server: certification failed";
    case 8: return "LBS busy";
    case 9: return "open network error";
    case 11: return "operation timeout";
    case 12: return "DNS error";
    case 14: return "connect socket error";
    case 16: return "get cell info error";
    case 20: return "no network";
    case 21: return "net not opened (PDP not active)";
    default: return "other error";
  }
}

static void onUrc(const char *text) {
  String line(text);
  if (line.startsWith("+CNTP:")) {
    // <err>: 0 สำเร็จ, 1 unknown, 2 parameter, 3 wrong date/time, 4 network, 5 timezone, 6 timeout
    int err = line.substring(6).toInt();
    ntpPending = false;
    if (err == 0) {
      ntpOkMs = millis();
      Serial.println("[ntp] module clock set from NTP");
    } else {
      Serial.printf("[ntp] failed: error %d\n", err);
    }
    return;
  }
  if (line.startsWith("+AGPS:")) {
    String body = line.substring(6);
    body.trim();
    agpsDetail = body;
    agpsDoneMs = millis();
    agpsState = body.startsWith("success") ? AgpsState::Ok : AgpsState::Failed;
    // <errorcode> 101-107 = เปิด socket / หา server / ต่อ / อ่าน / ส่งข้อมูล AGNSS ไม่สำเร็จ
    Serial.printf("[agps] %s\n", agpsState == AgpsState::Ok
                                     ? "assistance data loaded - first fix should come much faster"
                                     : (String("failed: error ") + body).c_str());
    return;
  }

  CellFix fix;
  int code;
  if (!parseClbs(line, fix, code)) return;
  clbsPending = false;
  clbsLastCode = code;
  if (fix.valid) {
    cellFix = fix;
    cellFixAtMs = millis();
    Serial.printf("[lbs] cell location %.6f, %.6f  +/-%d m\n", fix.lat, fix.lon, fix.accuracyM);
  } else {
    Serial.printf("[lbs] failed: code %d %s\n", code, clbsError(code));
  }
}

static void restartAgps() {
  if (agpsState != AgpsState::Pending) agpsState = AgpsState::Idle;
}

static void resetNet() {
  netRegistered = dataUp = false;
  netDbm = 0;
  servCell = ServingCell();
  netOperator = "";
  dataIp = "";
  clbsPending = false;
  ntpPending = false;
  if (agpsState == AgpsState::Pending) agpsState = AgpsState::Idle;
}

static void pollNetwork() {
  // หมด URC ที่รออยู่ (โมดูลไม่ตอบกลับ) -> ปล่อยให้ลองใหม่รอบหน้า
  if (clbsPending && millis() - clbsSentMs > URC_TIMEOUT_MS) {
    clbsPending = false;
    clbsLastCode = -1;
    Serial.println("[lbs] no reply from module");
  }
  if (ntpPending && millis() - ntpSentMs > URC_TIMEOUT_MS) {
    ntpPending = false;
    Serial.println("[ntp] no reply from module");
  }
  if (agpsState == AgpsState::Pending && millis() - agpsSentMs > URC_TIMEOUT_MS) {
    agpsState = AgpsState::Failed;
    agpsDetail = "no reply";
    agpsDoneMs = millis();
    Serial.println("[agps] no reply from module");
  }

  if (millis() - lastNetMs < NET_POLL_MS) return;
  lastNetMs = millis();

  // !cellularEnabled: กดปิด 4G แล้ว ไม่เปิด data / NTP / LBS / A-GNSS ระหว่างรอ loop สั่งปิดวิทยุ
  if (!cellularEnabled || simState != SimState::Ready || cellularOn != 1) {
    if (netRegistered || dataUp) resetNet();
    return;
  }

  netDbm = modem.signalDbm();
  ServingCell sc;
  bool hadLte = servCell.hasLte;
  servCell = modem.servingCell(sc) ? sc : ServingCell();
  if (servCell.hasLte && !hadLte) {
    Serial.printf("[net] %s %s cell %s: RSRP %d dBm, RSRQ %.1f dB, SINR %d dB\n", servCell.mode.c_str(),
                  servCell.band.c_str(), servCell.cellId.c_str(), servCell.rsrp, servCell.rsrq,
                  servCell.sinr);
  }
  bool reg = modem.networkRegistered();
  if (reg != netRegistered) {
    netRegistered = reg;
    if (reg) netOperator = modem.operatorName();
    Serial.printf("[net] %s%s%s (%d dBm)\n", reg ? "registered" : "not registered",
                  reg && netOperator.length() ? " on " : "", reg ? netOperator.c_str() : "", netDbm);
  }
  if (!reg) {
    if (dataUp) Serial.println("[net] data down");
    dataUp = false;
    return;
  }

  String ip;
  bool up = modem.ensureDataContext(SIM_APN, ip);
  if (up != dataUp || ip != dataIp) {
    if (up) {
      Serial.printf("[net] data up (APN \"%s\", IP %s)\n", SIM_APN, ip.c_str());
    } else {
      Serial.printf("[net] data not available (APN \"%s\"): %s - check data package / APN\n",
                    SIM_APN, modem.lastFailure().c_str());
    }
  }
  dataUp = up;
  dataIp = up ? ip : String("");
  if (!dataUp) return;

  // ส่งทีละคำขอ — NTP / LBS / AGPS ใช้ socket ของโมดูลเหมือนกัน (ส่งซ้อนจะได้ "LBS busy")
  if (clbsPending || ntpPending || agpsState == AgpsState::Pending) return;
  bool searching = modemState == ModemState::Searching;

  // NTP: ก่อนอย่างอื่น — เร็ว (~1 วิ) และทำให้เวลาบนหน้าเว็บมีค่าระหว่างรอ GNSS
  static uint32_t lastNtpMs = 0;
  bool ntpDue = ntpOkMs == 0 ? (lastNtpMs == 0 || millis() - lastNtpMs > NTP_RETRY_MS)
                             : millis() - ntpOkMs > NTP_RESYNC_MS;
  if (ntpDue) {
    lastNtpMs = millis();
    if (modem.requestNtpSync(NTP_HOST, TZ_OFFSET_MINUTES / 15)) {
      ntpPending = true;
      ntpSentMs = millis();
    } else {
      Serial.printf("[ntp] request rejected: %s\n", modem.lastFailure().c_str());
    }
    return;
  }

  // A-GNSS: เฉพาะตอนยังหาดาวเทียมอยู่ และ GNSS บูตเสร็จแล้ว
  bool agpsDue = agpsState == AgpsState::Idle ||
                 (agpsState == AgpsState::Failed && millis() - agpsDoneMs > AGPS_RETRY_MS) ||
                 (agpsState == AgpsState::Ok && millis() - agpsDoneMs > AGPS_REFRESH_MS);
  if (searching && gnssAnswering && agpsDue) {
    if (modem.requestAgps()) {
      agpsState = AgpsState::Pending;
      agpsSentMs = millis();
      Serial.println("[agps] requesting assistance data...");
    } else {
      agpsState = AgpsState::Failed;
      agpsDetail = modem.lastFailure();
      agpsDoneMs = millis();
      Serial.printf("[agps] request rejected: %s\n", agpsDetail.c_str());
    }
    return;
  }

  // LBS: ระหว่างยังไม่ fix (ได้ GNSS แล้วไม่ต้องขอ — แม่นกว่ามาก)
  if (modemState != ModemState::Fix && (lastClbsMs == 0 || millis() - lastClbsMs > CLBS_INTERVAL_MS)) {
    lastClbsMs = millis();
    if (modem.requestCellLocation()) {
      clbsPending = true;
      clbsSentMs = millis();
    } else {
      clbsLastCode = -1;
      Serial.printf("[lbs] request rejected: %s\n", modem.lastFailure().c_str());
    }
  }
}

// ---------- คุณภาพสัญญาณ ----------
// ระดับ 4 ดีมาก, 3 ดี, 2 พอใช้, 1 แย่, 0 ไม่มี/ยังไม่รู้ — ใช้ร่วมกันทั้ง log และหน้าเว็บ
static const char *GRADE_EN[] = {"none", "poor", "fair", "good", "excellent"};

static int gradeAtLeast(float v, float excellent, float good, float fair) {
  return v >= excellent ? 4 : v >= good ? 3 : v >= fair ? 2 : 1;
}

// 4G: เกณฑ์ LTE ที่ใช้กันทั่วไป — RSRP บอกความแรง, SINR บอกว่าสัญญาณสะอาดแค่ไหน (เอาตัวที่แย่กว่า)
//   RSRP  >= -80 ดีมาก, >= -90 ดี, >= -100 พอใช้, ต่ำกว่านั้นแย่
//   SINR  >= 20  ดีมาก, >= 13  ดี, >= 0    พอใช้
//   ไม่มีค่า LTE -> ใช้ RSSI จาก AT+CSQ: >= -65 / -75 / -85
static int netGrade() {
  if (!netRegistered) return 0;
  if (servCell.hasLte) {
    int a = gradeAtLeast(servCell.rsrp, -80, -90, -100);
    int b = gradeAtLeast(servCell.sinr, 20, 13, 0);
    return a < b ? a : b;
  }
  return netDbm ? gradeAtLeast(netDbm, -65, -75, -85) : 0;
}

struct GpsQuality {
  int grade = 0;
  int fixType = 0;     // 0/1 ไม่มี, 2 = 2D, 3 = 3D
  int seen = 0;        // ดาวที่รู้ว่าอยู่บนฟ้า
  int heard = 0;       // จับสัญญาณได้ (มี SNR)
  int strong = 0;      // SNR >= 30 dB
  int used = 0;        // ใช้คำนวณพิกัด
  int top4Snr = 0;     // SNR เฉลี่ย 4 ดวงที่แรงที่สุด — ใช้บอกว่าเสาวางดีแค่ไหน (ต้อง fix ต้องมี 4 ดวง)
  float hdop = -1;
  float pdop = -1;
  int accuracyM = 0;   // ประมาณ: HDOP x 4 m (ความคลาดเคลื่อนสัญญาณ GNSS ทั่วไป ~3-5 m ต่อ HDOP 1)
};

static GpsQuality gpsQuality() {
  GpsQuality q;
  static SatInfo list[96];
  int n = satellites.snapshot(list, 96);
  int top[4] = {0, 0, 0, 0};
  for (int i = 0; i < n; i++) {
    q.seen++;
    if (list[i].used) q.used++;
    int s = list[i].snr;
    if (s < 0) continue;
    q.heard++;
    if (s >= 30) q.strong++;
    for (int k = 0; k < 4; k++) {  // แทรกลง top-4 เรียงจากมากไปน้อย
      if (s > top[k]) {
        for (int j = 3; j > k; j--) top[j] = top[j - 1];
        top[k] = s;
        break;
      }
    }
  }
  int cnt = q.heard < 4 ? q.heard : 4;
  for (int k = 0; k < cnt; k++) q.top4Snr += top[k];
  if (cnt) q.top4Snr /= cnt;

  bool fixed = satellites.fixQuality() > 0;
  q.fixType = fixed ? (satellites.fixType() >= 2 ? satellites.fixType() : 3) : 0;
  if (fixed) {
    q.hdop = satellites.hdop();
    q.pdop = satellites.pdop();
    if (q.used == 0 && satellites.satsUsed() > 0) q.used = satellites.satsUsed();  // < 0 = ไม่รู้
  }
  if (fixed && q.hdop > 0) {
    q.accuracyM = (int)(q.hdop * 4 + 0.5f);
    if (q.accuracyM < 2) q.accuracyM = 2;
    // HDOP <= 1 ดีมาก, <= 2 ดี, <= 5 พอใช้, มากกว่านั้นแย่; 2D (ไม่มีความสูง) หรือใช้ < 5 ดวง ไม่เกิน "พอใช้"
    q.grade = q.hdop <= 1.0f ? 4 : q.hdop <= 2.0f ? 3 : q.hdop <= 5.0f ? 2 : 1;
    if ((q.fixType == 2 || q.used < 5) && q.grade > 2) q.grade = 2;
  } else {
    q.grade = 0;  // ยังไม่ fix — ดู strong / top4Snr ว่าใกล้แค่ไหน
  }
  return q;
}

static const char *stateName(ModemState s) {
  switch (s) {
    case ModemState::NoResponse: return "no_modem";
    case ModemState::GnssOff: return "gnss_off";
    case ModemState::Searching: return "searching";
    case ModemState::Fix: return "fix";
  }
  return "unknown";
}

static void setState(ModemState next) {
  if (next == modemState) return;
  modemState = next;
  Serial.printf("[modem] state -> %s\n", stateName(next));
  switch (next) {
    case ModemState::NoResponse: rgbLedWrite(RGB_BUILTIN, 24, 0, 0); break;
    case ModemState::GnssOff:
    case ModemState::Searching: rgbLedWrite(RGB_BUILTIN, 20, 12, 0); break;
    case ModemState::Fix: rgbLedWrite(RGB_BUILTIN, 0, 24, 0); break;
  }
}

// ---------- SIM7600 ----------
// ตอนโมดูลไม่ตอบ: ไล่ลองทั้งสายปกติ/สายสลับ x ทุก baud ที่ SIM7600 รองรับ (ครั้งละ 1 แบบต่อรอบ poll)
// ถ้าเจอจะบอกว่าต่อแบบไหน — ไม่ต้องถอดสายมาลองเอง
static const uint32_t PROBE_BAUDS[] = {115200, 9600, 57600, 38400, 19200, 230400, 460800, 921600};
static const int PROBE_BAUD_COUNT = sizeof(PROBE_BAUDS) / sizeof(PROBE_BAUDS[0]);
static const int PROBE_COMBOS = PROBE_BAUD_COUNT * 2;
static int probeIndex = 0;
static int probeSweeps = 0;

static void probeNextLine() {
  probeIndex = (probeIndex + 1) % PROBE_COMBOS;
  if (probeIndex == 0) probeSweeps++;
  bool swapped = probeIndex >= PROBE_BAUD_COUNT;
  uint32_t baud = PROBE_BAUDS[probeIndex % PROBE_BAUD_COUNT];
  modem.setLine(swapped ? SIM_TX_PIN : SIM_RX_PIN, swapped ? SIM_RX_PIN : SIM_TX_PIN, baud);
}

static bool lineIsSwapped() { return modem.rxPin() != SIM_RX_PIN; }

static void pollModem() {
  if (modemState == ModemState::NoResponse) {
    if (modem.ping() || modem.ping()) {
      Serial.printf("[modem] module responded at %lu baud, ESP32 RX=GPIO%d TX=GPIO%d%s\n",
                    (unsigned long)modem.baud(), modem.rxPin(), modem.txPin(),
                    lineIsSwapped() ? "  <- TX/RX wires are swapped vs the code (works anyway)" : "");
      cellularOn = -1;  // โมดูลอาจเพิ่งรีสตาร์ต (กลับเป็น CFUN=1) — ตั้งใหม่
      if (!cellularEnabled) applySimPolicy();  // ตั้งปิด 4G ไว้ -> ปิดวิทยุก่อนทำอย่างอื่น
      Serial.printf("[modem] model: %s\n", modem.modelName().c_str());
      readImei();
      if (modem.baud() != SIM_BAUD) {
        Serial.printf("[modem] note: module is set to %lu baud, not %lu\n",
                      (unsigned long)modem.baud(), (unsigned long)SIM_BAUD);
      }
      pollFailures = 0;
      ntpOkMs = 0;      // นาฬิกาโมดูลกลับเป็นค่าเริ่มต้น (2014-01-01) หลังรีสตาร์ต — sync NTP ใหม่
      readSupply();     // อ่านทันทีตอนเพิ่งบูต — ถ้าโมดูลดับวนซ้ำ จะได้เห็นไฟก่อนวิทยุเริ่มทำงาน
      if (vbat > 0) Serial.printf("[power] module supply %.3f V\n", vbat);
      // ตั้งปิด 4G ไว้ = สั่งไปแล้วข้างบน — เรียกซ้ำเฉพาะเมื่อยังตั้งไม่สำเร็จ (ไม่ยิง AT+CPIN? ซ้ำเปล่าๆ)
      if (cellularOn < 0) applySimPolicy();
      setState(startGnss() ? ModemState::Searching : ModemState::GnssOff);
      return;
    }
    probeNextLine();
    if (modem.hasPowerKey() && millis() - lastPwrKeyMs > PWRKEY_RETRY_MS) {
      Serial.println("[modem] no response -> pulsing PWRKEY");
      modem.pulsePowerKey();
      lastPwrKeyMs = millis();
    }
    return;
  }

  readSupply();

  // เช็กซิมซ้ำเป็นระยะ (ตอนบูตโมดูลอาจตอบว่า SIM busy -> Unknown)
  // + ทุก 5 วิ ระหว่างตั้งปิด 4G ไว้แต่วิทยุยังไม่ปิด (ค่าที่เพิ่งเปลี่ยนในหน้า /settings สั่งใน loop() ทันที)
  uint32_t sinceSimCheck = millis() - lastSimCheckMs;
  if (sinceSimCheck > SIM_RECHECK_MS ||
      (!cellularEnabled && cellularOn != 0 && sinceSimCheck > RADIO_OFF_RETRY_MS)) {
    applySimPolicy();
  }

  if (modemState == ModemState::GnssOff) {
    if (startGnss()) {
      setState(ModemState::Searching);
    } else if (millis() - lastLogMs > 5000) {
      lastLogMs = millis();
      Serial.printf("[modem] GNSS start failed: %s\n", modem.lastFailure().c_str());
    }
    return;
  }

  GnssFix fix;
  if (!modem.readFix(fix)) {
    // โมดูลยังตอบ AT แต่อ่านพิกัดไม่ได้ = GNSS ยังบูตไม่เสร็จ / ถูกปิด
    // ช่วงบูต (30 วิแรก) รอเฉยๆ; เกินนั้นค่อยกลับไปสั่งเปิด GNSS ใหม่
    if (modem.ping()) {
      pollFailures = 0;
      if (millis() - lastGnssStartMs > GNSS_BOOT_GRACE_MS) setState(ModemState::GnssOff);
    } else if (++pollFailures >= MAX_POLL_FAILURES) {
      modemDrops++;
      Serial.printf("[power] module stopped responding (drop #%d) - last supply %.3f V %lus before, min %.3f V\n",
                    modemDrops, vbat, (unsigned long)(vbatAtMs ? (millis() - vbatAtMs) / 1000 : 0),
                    vbatMin);
      setState(ModemState::NoResponse);
      resetNet();
    }
    return;
  }
  pollFailures = 0;
  gnssAnswering = true;

  // NMEA หยุดไหล (เช่นโมดูลรีบูตเร็วจนไม่ทันเข้า no_modem -> ค่าที่ตั้งไว้หาย) -> สั่งเปิดใหม่
  static uint32_t lastNmeaKickMs = 0;
  uint32_t nmeaSilentMs = satellites.hasData() ? millis() - satellites.lastUpdateMs()
                                               : millis() - lastGnssStartMs;
  if (nmeaOutput && nmeaSilentMs > 15000 && millis() - lastNmeaKickMs > 15000) {
    lastNmeaKickMs = millis();
    Serial.println("[gps] NMEA stopped - re-enabling");
    modem.enableNmeaOutput();
  } else if (!nmeaOutput && millis() - lastNmeaKickMs > 15000) {
    // เปิด NMEA ไม่ติดตอนสั่งเปิด GNSS (A76xx: CGNSSPORTSWITCH ใช้ได้หลัง "+CGNSSPWR: READY!" เท่านั้น
    // — เปิดเครื่องใหม่ GNSS ยังบูตไม่เสร็จ) -> ลองใหม่ทุก 15 วิ จนกว่าจะติด
    static bool loggedNmeaFail = false;
    lastNmeaKickMs = millis();
    nmeaOutput = modem.enableNmeaOutput();
    if (nmeaOutput) {
      Serial.println("[gps] NMEA output on (satellite list available)");
      loggedNmeaFail = false;
    } else if (!loggedNmeaFail) {
      loggedNmeaFail = true;
      Serial.printf("[gps] NMEA enable failed, will retry: %s\n", modem.lastFailure().c_str());
    }
  }

  if (fix.valid) {
    lastFix = fix;
    lastFixAtMs = millis();
    recordGnssFix(fix);
    setState(ModemState::Fix);
  } else {
    setState(ModemState::Searching);
    // ยังไม่ fix -> อ่านนาฬิกาที่โมดูลตั้งจากเครือข่าย (คำสั่งเดียว ใช้เวลาไม่กี่ ms)
    char d[11], t[9];
    int tzQuarters = 0;
    if (modem.readNetworkClock(d, sizeof(d), t, sizeof(t), tzQuarters) &&
        formatLocalTime(d, t, TZ_OFFSET_MINUTES - tzQuarters * 15, netTime, sizeof(netTime))) {
      netTimeAtMs = millis();
    }
  }

  if (millis() - lastLogMs > 10000) {
    lastLogMs = millis();
    if (fix.valid) {
      char local[24] = "-";
      formatLocalTime(fix.date, fix.utc, TZ_OFFSET_MINUTES, local, sizeof(local));
      Serial.printf("[gps] %.6f, %.6f  alt %.1fm  %.1f km/h  %s %s\n", fix.lat, fix.lon,
                    fix.altM, fix.speedKmh, local, TZ_LABEL);
    } else {
      Serial.println("[gps] searching for satellites...");
    }
  }
}

// ---------- ปิดชุด + ส่ง ----------
// ปิดชุดทุก 30 วิ (วิ่ง) / 5 นาที (จอด หรือไม่มีพิกัด) -> ลง flash -> ขอให้ส่ง
// ชุดว่าง (ไม่มีพิกัด) ไม่ลง flash แต่ยังขอส่ง = heartbeat บอกสถานะเครื่อง
static void closeBatch(uint32_t now) {
  if (openBatch.count > 0) {
    openBatch.mode = sampler.mode();
    if (!fsReady || !trackQueue.push(openBatch)) {
      Serial.printf("[track] could not store batch of %u point(s) - flash %s\n", openBatch.count,
                    fsReady ? "write failed" : "not mounted");
    }
    openBatch.clear();
  }
  uplink.requestSend();
  bool movingRecently = sampler.mode() == TrackMode::Moving && lastPointMs != 0 &&
                        now - lastPointMs < MOVING_RECENT_MS;
  nextCloseMs = now + (movingRecently ? SEND_MOVING_MS : SEND_PARKED_MS);
}

// socket ของโมดูลใช้ร่วมกับ A-GNSS / LBS / NTP — ส่งซ้อนกันไม่ได้
// cellularEnabled: กดปิด 4G แล้วห้ามเริ่มส่งทันที แม้ loop ยังไม่ได้สั่ง AT+CFUN=4 (cellularOn ยังเป็น 1)
static bool canUpload() {
  return modemState != ModemState::NoResponse && simState == SimState::Ready && cellularEnabled &&
         cellularOn == 1 && dataUp && !clbsPending && !ntpPending && agpsState != AgpsState::Pending;
}

// สถานะเครื่องที่แนบไปกับทุก request — สร้างเฉพาะตอนกำลังจะส่งจริง
static UplinkStatus uplinkStatus() {
  UplinkStatus st;
  st.vbat = vbat;
  st.vbatMin = vbatMin;
  st.gpsGrade = gpsQuality().grade;
  st.netGrade = netGrade();
  st.rsrp = servCell.hasLte ? servCell.rsrp : 0;
  st.modemDrops = modemDrops;
  st.uptimeS = millis() / 1000;
  st.bootReason = bootReason;
  st.mode = sampler.mode();
  return st;
}

static void trackTick() {
  uint32_t now = millis();
  // จอด -> ออกตัว: ส่งภายใน 30 วิ ไม่ต้องรอรอบ 5 นาทีของโหมดจอด
  if (sampler.takeWoke() && (int32_t)(nextCloseMs - (now + SEND_MOVING_MS)) > 0) {
    nextCloseMs = now + SEND_MOVING_MS;
  }
  if ((int32_t)(now - nextCloseMs) >= 0 || openBatch.count >= TRACK_BATCH_MAX_POINTS - 4) closeBatch(now);
  uplink.tick(canUpload(), uplinkStatus);
}

// ---------- WiFi ----------
// เก็บทุกเหตุผลที่หลุดระหว่างพยายามต่อ — ตัวสุดท้ายมักเป็น 36/8 (ESP32 ตัดเอง) ซึ่งไม่บอกสาเหตุจริง
static const int MAX_REASONS = 16;
static volatile uint8_t disconnectReasons[MAX_REASONS];
static volatile int disconnectCount = 0;
static volatile bool staAssociated = false;  // เคยต่อกับ router ติด (ผ่านรหัสแล้ว)
static String wifiProblem;  // สรุปสาเหตุที่ต่อ WiFi ไม่ได้ (แสดงซ้ำในบรรทัดสถานะ)
static String scanSummary;  // ชื่อ WiFi 2.4GHz ที่สแกนเจอ (แสดงซ้ำ — log ตอนบูตมักหายก่อน monitor ต่อทัน)

static bool isSelfInitiated(uint8_t reason) {
  return reason == WIFI_REASON_AUTH_LEAVE || reason == WIFI_REASON_ASSOC_LEAVE ||
         reason == WIFI_REASON_STA_LEAVING;
}

static uint8_t firstRealReason() {
  for (int i = 0; i < disconnectCount && i < MAX_REASONS; i++) {
    if (!isSelfInitiated(disconnectReasons[i])) return disconnectReasons[i];
  }
  return disconnectCount > 0 ? disconnectReasons[0] : 0;
}

static const char *authName(wifi_auth_mode_t a) {
  switch (a) {
    case WIFI_AUTH_OPEN: return "open";
    case WIFI_AUTH_WEP: return "WEP";
    case WIFI_AUTH_WPA_PSK: return "WPA";
    case WIFI_AUTH_WPA2_PSK: return "WPA2";
    case WIFI_AUTH_WPA_WPA2_PSK: return "WPA/WPA2";
    case WIFI_AUTH_WPA2_ENTERPRISE: return "WPA2-Enterprise";
    case WIFI_AUTH_WPA3_PSK: return "WPA3";
    case WIFI_AUTH_WPA2_WPA3_PSK: return "WPA2/WPA3";
    default: return "other";
  }
}

// สแกนก่อนต่อ: ESP32 เห็นเฉพาะ 2.4GHz — ถ้าชื่อไม่อยู่ในรายการ = เป็น 5GHz หรือพิมพ์ชื่อผิด
static bool scanForSsid() {
  Serial.println("[wifi] scanning 2.4GHz networks...");
  int n = WiFi.scanNetworks();
  bool found = false;
  for (int i = 0; i < n; i++) {
    bool match = WiFi.SSID(i) == WIFI_SSID;
    found |= match;
    if (i < 15 || match) {
      Serial.printf("  %s %-32s ch%-2d %4d dBm  %s\n", match ? "->" : "  ", WiFi.SSID(i).c_str(),
                    (int)WiFi.channel(i), (int)WiFi.RSSI(i), authName(WiFi.encryptionType(i)));
    }
    if (i < 10) {
      if (scanSummary.length()) scanSummary += ", ";
      scanSummary += "\"" + WiFi.SSID(i) + "\" " + String((int)WiFi.RSSI(i)) + "dBm " +
                     authName(WiFi.encryptionType(i));
    }
  }
  if (n <= 0) {
    Serial.println("  (no networks found)");
    scanSummary = "(no 2.4GHz networks found)";
  }
  WiFi.scanDelete();
  return found;
}

static String explainDisconnect(uint8_t reason) {
  switch (reason) {
    case WIFI_REASON_NO_AP_FOUND:
      return "ไม่เจอชื่อ WiFi นี้ (เป็น 5GHz? / พิมพ์ชื่อผิด / ไกลเกินไป)";
    case WIFI_REASON_AUTH_FAIL:
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
      return "รหัส WiFi ผิด";
    case WIFI_REASON_AUTH_EXPIRE:
    case WIFI_REASON_ASSOC_EXPIRE:
    case WIFI_REASON_BEACON_TIMEOUT:
    case WIFI_REASON_ASSOC_FAIL:
    case WIFI_REASON_CONNECTION_FAIL:
      return "สัญญาณอ่อน / router ไม่ตอบ / router จำกัดจำนวนเครื่องหรือกรอง MAC";
    case WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY:
    case WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD:
      return "ชนิดความปลอดภัยของ router ไม่ตรง (WPA3 อย่างเดียว / WPA-TKIP เก่า) — ตั้ง router เป็น WPA2-PSK (AES)";
    default:
      return String("reason ") + reason + " " +
             WiFi.disconnectReasonName((wifi_err_reason_t)reason);
  }
}

static void startWifi() {
  WiFi.setHostname(HOSTNAME);
  WiFi.onEvent(
      [](WiFiEvent_t, WiFiEventInfo_t info) {
        uint8_t reason = info.wifi_sta_disconnected.reason;
        if (disconnectCount < MAX_REASONS) disconnectReasons[disconnectCount] = reason;
        disconnectCount = disconnectCount + 1;
        Serial.printf("\n[wifi] disconnected: reason %u %s\n", reason,
                      WiFi.disconnectReasonName((wifi_err_reason_t)reason));
      },
      ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.onEvent(
      [](WiFiEvent_t, WiFiEventInfo_t) {
        staAssociated = true;
        Serial.println("\n[wifi] associated with router (password OK), waiting for IP...");
      },
      ARDUINO_EVENT_WIFI_STA_CONNECTED);

  if (strlen(WIFI_SSID) == 0) {
    wifiProblem = "ยังไม่ได้ใส่ WIFI_SSID ใน include/secrets.h";
  } else {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    bool visible = scanForSsid();
    if (!visible) {
      Serial.printf("[wifi] \"%s\" not in scan list (5GHz-only? typo? case-sensitive)\n", WIFI_SSID);
    }

    Serial.printf("[wifi] connecting to \"%s\" (%u chars, password %u chars)", WIFI_SSID,
                  (unsigned)strlen(WIFI_SSID), (unsigned)strlen(WIFI_PASSWORD));
    disconnectCount = 0;
    staAssociated = false;
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    uint32_t start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
      delay(500);
      Serial.print('.');
    }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
      Serial.printf("[wifi] connected - open http://%s/  (or http://%s.local/)\n",
                    WiFi.localIP().toString().c_str(), HOSTNAME);
      return;
    }
    uint8_t reason = firstRealReason();
    if (staAssociated && WiFi.status() != WL_CONNECTED) {
      wifiProblem = "ต่อ router ติดแล้วแต่ไม่ได้ IP (DHCP) — router แจก IP หมด / กรอง MAC?";
    } else if (reason) {
      wifiProblem = explainDisconnect(reason);
    } else {
      wifiProblem = visible ? "หมดเวลาเชื่อมต่อ" : "ไม่เจอชื่อ WiFi นี้ (เป็น 5GHz? / พิมพ์ชื่อผิด)";
    }
    Serial.print("[wifi] all disconnect reasons:");
    for (int i = 0; i < disconnectCount && i < MAX_REASONS; i++) {
      Serial.printf(" %u", disconnectReasons[i]);
    }
    Serial.println();
    Serial.printf("[wifi] connect failed: %s -> starting own hotspot\n", wifiProblem.c_str());
    WiFi.disconnect(true);
  }

  WiFi.mode(WIFI_AP);
  if (!WiFi.softAP(apName().c_str(), AP_PASSWORD)) {
    Serial.println("[wifi] hotspot failed - AP_PASSWORD must be at least 8 characters");
    return;
  }
  // ไม่พิมพ์รหัส hotspot — รหัสเดียวกันทุกเครื่อง (secrets.h) และเปิดหน้า /settings ได้
  Serial.printf("[wifi] hotspot \"%s\" - open http://%s/\n", apName().c_str(), WiFi.softAPIP().toString().c_str());
}

// ---------- Web ----------
static const char INDEX_HTML[] PROGMEM = R"HTML(<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LogiTrack GPS</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; padding: 16px; max-width: 480px; margin-inline: auto; }
  h1 { font-size: 1.2rem; margin: 0 0 12px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-weight: 600; color: #fff; }
  .fix { background: #16a34a; } .searching, .gnss_off { background: #ca8a04; } .no_modem, .offline { background: #dc2626; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; margin: 16px 0; }
  dt { opacity: .7; } dd { margin: 0; font-variant-numeric: tabular-nums; }
  .coords { font-size: 1.4rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 12px; }
  .head h1 { margin: 0; }
  a.button { display: inline-block; margin-top: 8px; padding: 10px 14px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
  a.button.sec { margin-top: 0; padding: 6px 12px; font-size: .85rem; background: color-mix(in srgb, currentColor 14%, transparent); color: inherit; }
  #vbatChart { display: block; width: 100%; max-width: 300px; height: 68px; margin-top: 6px; border-radius: 6px; background: color-mix(in srgb, currentColor 6%, transparent); }
  .muted { opacity: .6; font-size: .85rem; }
  [hidden] { display: none !important; }
  h2 { font-size: 1rem; margin: 24px 0 4px; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; font-size: .9rem; }
  th, td { padding: 4px 6px; text-align: left; border-bottom: 1px solid color-mix(in srgb, currentColor 15%, transparent); }
  th { font-weight: 600; opacity: .7; font-size: .8rem; }
  td.num { text-align: right; }
  .bar { position: relative; height: 10px; border-radius: 5px; background: color-mix(in srgb, currentColor 12%, transparent); min-width: 80px; }
  .bar > i { position: absolute; inset: 0 auto 0 0; border-radius: 5px; background: #9ca3af; }
  tr.used .bar > i { background: #16a34a; }
  tr.used td.sys { font-weight: 700; }
  .used-mark { color: #16a34a; font-weight: 700; }
  .grade { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: .8rem; font-weight: 600; color: #fff; margin-right: 6px; }
  .g-excellent { background: #16a34a; } .g-good { background: #65a30d; } .g-fair { background: #ca8a04; }
  .g-poor { background: #dc2626; } .g-none { background: #6b7280; }
  .sig-detail { opacity: .8; font-size: .9rem; }
  .warn { padding: 8px 12px; border-radius: 8px; background: #fee2e2; color: #991b1b; }
</style>
</head>
<body>
<div class="head"><h1>LogiTrack GPS</h1><span><a class="button sec" href="/check">ตรวจติดตั้ง</a> <a class="button sec" href="/settings">Settings-ตั้งค่า</a></span></div>
<span id="status" class="badge offline">กำลังโหลด...</span>
<p class="warn" id="cellOff" hidden>4G ปิดอยู่ — เครื่องเก็บจุดไว้ในคิว ยังไม่ส่งเข้า LogiTrack · <a href="/settings">เปิดคืนที่หน้าตั้งค่า</a></p>
<p class="coords" id="coords">-</p>
<dl>
  <dt>ความสูง</dt><dd id="alt">-</dd>
  <dt>ความเร็ว</dt><dd id="speed">-</dd>
  <dt>ทิศทาง</dt><dd id="course">-</dd>
  <dt>เวลา <span id="timeSrc">GPS</span> (<span id="tz">UTC+7</span>)</dt><dd id="time">-</dd>
  <dt>อัปเดตล่าสุด</dt><dd id="age">-</dd>
  <dt>แหล่งพิกัด</dt><dd id="source">-</dd>
  <dt>ซิม / 4G</dt><dd id="sim">-</dd>
  <dt>สัญญาณ GPS</dt><dd id="gpsSig">-</dd>
  <dt>สัญญาณ 4G</dt><dd id="netSig">-</dd>
  <dt>เครือข่าย</dt><dd id="net">-</dd>
  <dt>ไฟเลี้ยงโมดูล</dt><dd><span id="power">-</span><canvas id="vbatChart" width="300" height="68" hidden></canvas></dd>
  <dt>A-GNSS</dt><dd id="agps">-</dd>
  <dt>ส่งเข้า LogiTrack</dt><dd id="uplink">-</dd>
</dl>
<a class="button" id="map" href="#" target="_blank" rel="noopener" hidden>เปิดใน Google Maps</a>

<h2>ดาวเทียม</h2>
<p id="satSummary" class="muted">-</p>
<table>
  <thead><tr><th>ระบบ</th><th>ดวงที่</th><th>สัญญาณ (dB)</th><th class="num">มุมเงย</th><th>ใช้คำนวณ</th></tr></thead>
  <tbody id="sats"></tbody>
</table>
<p class="muted">แถบสีเขียว = ดวงที่ใช้คำนวณพิกัดอยู่ · สัญญาณ 30 dB ขึ้นไปถือว่าดี ต่ำกว่า 20 อ่อนมาก</p>

<p class="muted">หน้านี้อัปเดตเองทุก 2 วินาที · JSON: <a href="/api/location">/api/location</a> · <a href="/api/satellites">/api/satellites</a></p>
<p class="muted">เฟิร์มแวร์ <span id="fw">-</span></p>
<script>
const LABELS = { fix: 'ได้พิกัดแล้ว', searching: 'กำลังหาดาวเทียม', gnss_off: 'GNSS ยังไม่เปิด', no_modem: 'โมดูล GPS ไม่ตอบ', offline: 'ESP32 ไม่ตอบ' };
const SIM_LABELS = { missing: 'ไม่มีซิม — ใช้ GPS อย่างเดียว (ปิด 4G)', ready: 'มีซิม — 4G เปิด', locked: 'ซิมติดรหัส PIN', unknown: 'กำลังตรวจซิม...' };
const $ = (id) => document.getElementById(id);
function drawVbatChart(hist) {
  const c = $('vbatChart');
  if (!Array.isArray(hist) || hist.length === 0) { c.hidden = true; return; }
  c.hidden = false;
  const ctx = c.getContext('2d'), w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  const vs = hist.map(mv => mv / 1000);
  const minV = Math.min(3.2, ...vs) - 0.05;
  const maxV = Math.max(4.3, ...vs) + 0.05;
  const yOf = (v) => h - 8 - ((v - minV) / (maxV - minV)) * (h - 16);
  const drawRef = (v, color, label) => {
    const y = Math.round(yOf(v)) + 0.5;
    ctx.save();
    ctx.strokeStyle = color; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    ctx.fillStyle = color; ctx.font = '10px system-ui, sans-serif';
    ctx.fillText(label, 4, y - 2);
    ctx.restore();
  };
  drawRef(3.3, '#dc2626', '3.3V');
  drawRef(3.5, '#ca8a04', '3.5V');
  ctx.strokeStyle = vs[vs.length - 1] < 3.5 ? '#dc2626' : '#16a34a';
  ctx.lineWidth = 2; ctx.beginPath();
  vs.forEach((v, i) => {
    const x = vs.length === 1 ? w / 2 : (i / (vs.length - 1)) * (w - 8) + 4;
    const y = yOf(v);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
}
function setStatus(s) { $('status').className = 'badge ' + s; $('status').textContent = LABELS[s] || s; }
async function refresh() {
  try {
    const d = await (await fetch('/api/location', { cache: 'no-store' })).json();
    setStatus(d.status);
    $('fw').textContent = 'v' + d.firmware.version + ' (' + d.firmware.build + ')';
    const p = d.power;
    if (p.volts > 0) {
      let t = p.volts.toFixed(2) + ' V (ต่ำสุด ' + p.minVolts.toFixed(2) + ' V)';
      if (p.ageSec > 10) t += ' · อ่านล่าสุด ' + p.ageSec + ' วิที่แล้ว';
      if (p.low) t += ' — ต่ำ: แบตอ่อน / แหล่งจ่ายไม่พอ';
      if (p.modemDrops) t += ' · โมดูลดับไป ' + p.modemDrops + ' ครั้ง';
      $('power').textContent = t;
      $('power').style.color = p.low ? '#dc2626' : '';
    }
    drawVbatChart(p.hist);
    const cellOff = d.cellularEnabled === false;
    $('cellOff').hidden = !cellOff;
    $('sim').textContent = d.status === 'no_modem' ? '-'
      : (cellOff && d.sim === 'ready') ? 'มีซิม — 4G ปิด (ตั้งค่า)' : (SIM_LABELS[d.sim] || d.sim);
    renderNet(d);
    renderSignal(d);
    // ใช้พิกัด GNSS ถ้ายังสด (<= 2 นาที); ไม่งั้นใช้พิกัดเสาสัญญาณถ้าใหม่กว่า
    const gnssFresh = d.hasFix && d.fixAgeSec <= 120;
    const useCell = !gnssFresh && d.cell.hasFix && (!d.hasFix || d.cell.ageSec < d.fixAgeSec);
    // เวลา: GPS ถ้ายังสด; ไม่งั้นเวลาจากเครือข่ายมือถือ (บอกที่มาบนป้ายชื่อแถว)
    $('tz').textContent = d.tz;
    if (gnssFresh) {
      $('timeSrc').textContent = 'GPS';
      $('time').textContent = d.localTime || (d.date + ' ' + d.utc + ' UTC');
    } else if (d.netTime) {
      $('timeSrc').textContent = 'เครือข่าย';
      $('time').textContent = d.netTime;
    } else {
      $('timeSrc').textContent = 'GPS';
      $('time').textContent = '-';
    }
    if (d.hasFix && !useCell) {
      const ll = d.lat.toFixed(6) + ', ' + d.lon.toFixed(6);
      $('coords').textContent = ll;
      $('alt').textContent = d.altM.toFixed(1) + ' m';
      $('speed').textContent = d.speedKmh.toFixed(1) + ' km/h';
      $('course').textContent = d.courseDeg.toFixed(0) + '°';
      $('age').textContent = d.fixAgeSec + ' วินาทีที่แล้ว';
      $('source').textContent = 'ดาวเทียม (GNSS)';
      $('map').href = 'https://www.google.com/maps?q=' + d.lat + ',' + d.lon;
      $('map').hidden = false;
    } else if (useCell) {
      const c = d.cell;
      $('coords').textContent = '≈ ' + c.lat.toFixed(5) + ', ' + c.lon.toFixed(5);
      for (const id of ['alt', 'speed', 'course']) $(id).textContent = '-';
      $('age').textContent = c.ageSec + ' วินาทีที่แล้ว';
      $('source').textContent = 'เสาสัญญาณ 4G (คร่าวๆ ±' + c.accuracyM + ' ม.) — รอ GNSS';
      $('map').href = 'https://www.google.com/maps?q=' + c.lat + ',' + c.lon;
      $('map').hidden = false;
    }
  } catch (e) { setStatus('offline'); }
  refreshSatellites();
}

const GRADE_TH = { excellent: 'ดีมาก', good: 'ดี', fair: 'พอใช้', poor: 'แย่', none: '-' };
function setSignal(id, grade, label, detail) {
  const el = $(id);
  const badge = document.createElement('span');
  badge.className = 'grade g-' + grade;
  badge.textContent = label;
  const text = document.createElement('span');
  text.className = 'sig-detail';
  text.textContent = detail;
  el.replaceChildren(badge, text);
}
function renderSignal(d) {
  const g = d.signal.gps;
  if (d.status === 'no_modem') {
    $('gpsSig').textContent = '-';
  } else if (g.fixType) {
    setSignal('gpsSig', g.grade, GRADE_TH[g.grade],
      'fix ' + g.fixType + 'D · ใช้ ' + g.used + '/' + g.seen + ' ดวง · HDOP ' + g.hdop.toFixed(2) +
      ' · แรงสุด 4 ดวงเฉลี่ย ' + g.top4Snr + ' dB · แม่นประมาณ ±' + g.accuracyM + ' ม.');
  } else {
    setSignal('gpsSig', 'none', 'ยังไม่ fix',
      'จับได้ ' + g.heard + '/' + g.seen + ' ดวง · แรง (30 dB ขึ้นไป) ' + g.strong + ' ดวง — ต้องอย่างน้อย 4' +
      (g.heard ? ' · แรงสุด 4 ดวงเฉลี่ย ' + g.top4Snr + ' dB' : ''));
  }
  const n = d.signal.net;
  if (n.lte) {
    setSignal('netSig', n.grade, GRADE_TH[n.grade],
      'LTE ' + n.band + ' · RSRP ' + n.rsrp + ' dBm · RSRQ ' + n.rsrq.toFixed(1) + ' dB · SINR ' + n.sinr + ' dB');
  } else if (n.rssi && d.net.registered) {
    setSignal('netSig', n.grade, GRADE_TH[n.grade], 'RSSI ' + n.rssi + ' dBm');
  } else if (d.cellularEnabled === false) {
    $('netSig').textContent = 'ปิด (ตั้งค่า)';
  } else {
    $('netSig').textContent = d.sim === 'ready' ? 'ยังไม่เกาะเครือข่าย' : '-';
  }
}

async function refreshUplink() {
  let u;
  try { u = await (await fetch('/api/uplink', { cache: 'no-store' })).json(); } catch (e) { return; }
  let t;
  if (!u.configured) {
    t = u.imei ? 'ยังไม่ได้ตั้งรหัสเครื่อง (IMEI ' + u.imei + ')' : 'ยังอ่าน IMEI ไม่ได้';
  } else if (u.authBlocked) {
    t = 'ระบบไม่รับ: ' + u.lastError;
  } else {
    t = u.lastOkAgoSec === null ? 'ยังไม่เคยส่งสำเร็จ' : 'ส่งสำเร็จ ' + u.lastOkAgoSec + ' วิที่แล้ว';
    if (u.lastError) t += ' · ล่าสุดล้มเหลว: ' + u.lastError + (u.nextRetrySec ? ' (ลองใหม่ใน ' + u.nextRetrySec + ' วิ)' : '');
  }
  t += ' · ค้างส่ง ' + u.backlog + ' ชุด';
  if (u.droppedBatches) t += ' · ทิ้งไป ' + u.droppedBatches + ' ชุด (คิวเต็ม / อ่านจาก flash ไม่ได้)';
  t += ' · ส่งไป ' + u.pointsSent + ' จุด ~' + Math.round(u.bytesUp / 1024) + ' KB (ไม่รวม TLS)';
  $('uplink').textContent = t;
  $('uplink').style.color = (!u.configured || u.authBlocked) ? '#dc2626' : '';
}
setInterval(refreshUplink, 5000); refreshUplink();

const AGPS_LABELS = { idle: 'ยังไม่ได้โหลด', pending: 'กำลังโหลด...', ok: 'โหลดแล้ว', failed: 'โหลดไม่สำเร็จ' };
function renderNet(d) {
  if (d.cellularEnabled === false) {
    $('net').textContent = 'ปิด 4G (ตั้งค่า)';
    $('agps').textContent = 'ต้องเปิด 4G';
    return;
  }
  if (d.sim !== 'ready' || d.cellular !== 'on') {
    $('net').textContent = '-';
    $('agps').textContent = d.sim === 'missing' ? 'ต้องใช้ซิม' : '-';
    return;
  }
  const n = d.net;
  let t = n.registered ? ('ลงทะเบียนแล้ว' + (n.operator ? ' · ' + n.operator : '')) : 'ยังไม่เกาะเครือข่าย';
  if (n.dbm) t += ' · ' + n.dbm + ' dBm';
  if (n.registered) t += n.data ? ' · เน็ตพร้อม' : ' · ยังไม่มีเน็ต (APN ' + n.apn + ' / แพ็กเกจ?)';
  $('net').textContent = t;
  let a = AGPS_LABELS[d.agps.state] || d.agps.state;
  if (d.agps.state === 'failed' && d.agps.detail) a += ' (' + d.agps.detail + ')';
  if (d.agps.state === 'idle' && d.status === 'fix') a = 'ไม่จำเป็น (ได้พิกัดแล้ว)';
  $('agps').textContent = a;
}

async function refreshSatellites() {
  let d;
  try { d = await (await fetch('/api/satellites', { cache: 'no-store' })).json(); } catch (e) { return; }
  const body = $('sats');
  if (!d.nmea) {
    $('satSummary').textContent = 'โมดูลนี้ไม่ส่งข้อมูลรายดวง (NMEA) ออกมา';
    body.replaceChildren();
    return;
  }
  const list = d.satellites.slice().sort((a, b) =>
    (b.used - a.used) || ((b.snr ?? -1) - (a.snr ?? -1)) || a.sys.localeCompare(b.sys) || a.prn - b.prn);
  const heard = list.filter((s) => s.snr !== null).length;
  const used = list.filter((s) => s.used).length;
  const bySys = {};
  for (const s of list) bySys[s.sys] = (bySys[s.sys] || 0) + 1;
  const sysText = Object.entries(bySys).map(([k, v]) => k + ' ' + v).join(', ');
  let summary = 'มองเห็น ' + list.length + ' ดวง' + (sysText ? ' (' + sysText + ')' : '') +
    ' · จับสัญญาณได้ ' + heard + ' · ใช้คำนวณพิกัด ' + used + ' ดวง';
  if (d.hdop !== null && d.fixQuality > 0) summary += ' · HDOP ' + d.hdop.toFixed(2);
  if (d.ageSec > 5) summary += ' · ข้อมูลเก่า ' + d.ageSec + ' วินาที';
  $('satSummary').textContent = summary;

  body.replaceChildren(...list.map((s) => {
    const tr = document.createElement('tr');
    if (s.used) tr.className = 'used';
    const cell = (text, cls) => { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; return td; };
    const bar = document.createElement('td');
    if (s.snr === null) {
      bar.textContent = 'ยังจับไม่ได้';
      bar.className = 'muted';
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'bar';
      wrap.title = s.snr + ' dB';
      const fill = document.createElement('i');
      fill.style.width = Math.min(100, s.snr / 50 * 100) + '%';
      wrap.append(fill);
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center';
      const num = document.createElement('span');
      num.textContent = s.snr;
      num.style.minWidth = '2ch';
      row.append(num, wrap);
      bar.append(row);
    }
    const usedCell = cell(s.used ? '✓' : '', s.used ? 'used-mark' : '');
    tr.append(cell(s.sys, 'sys'), cell(s.prn), bar, cell(s.elev === null ? '-' : s.elev + '°', 'num'), usedCell);
    return tr;
  }));
}
refresh(); setInterval(refresh, 2000);
</script>
</body>
</html>)HTML";

static void handleIndex() { server.send_P(200, "text/html; charset=utf-8", INDEX_HTML); }

static void handleLocation() {
  bool hasFix = lastFixAtMs != 0;
  long fixAgeSec = hasFix ? (long)((millis() - lastFixAtMs) / 1000) : -1;
  char localTime[24] = "";
  if (hasFix) formatLocalTime(lastFix.date, lastFix.utc, TZ_OFFSET_MINUTES, localTime, sizeof(localTime));
  const char *cellular = cellularOn < 0 ? "unknown" : (cellularOn ? "on" : "off");
  bool hasCell = cellFixAtMs != 0;
  long cellAgeSec = hasCell ? (long)((millis() - cellFixAtMs) / 1000) : -1;
  // ข้อความจากโมดูล (lastFailure) อาจมีเครื่องหมายคำพูด — ตัดออกก่อนใส่ JSON
  String agps = agpsDetail;
  agps.replace("\"", "'");
  agps.replace("\\", "/");
  String op = netOperator;
  op.replace("\"", "'");
  GpsQuality g = gpsQuality();
  String band = servCell.band;
  band.replace("EUTRAN-", "");
  band.replace("\"", "'");
  char hist[384];
  size_t hp = 0;
  hist[hp++] = '[';
  int start = (vbatHistHead - vbatHistCount + VBAT_HIST_LEN) % VBAT_HIST_LEN;
  for (int i = 0; i < vbatHistCount && hp + 8 < sizeof(hist); i++) {
    int idx = (start + i) % VBAT_HIST_LEN;
    hp += snprintf(hist + hp, sizeof(hist) - hp, i ? ",%u" : "%u", (unsigned)vbatHist[idx]);
  }
  hist[hp++] = ']';
  hist[hp] = 0;

  static char json[2048];  // static: ไม่กิน stack ของ loop
  snprintf(json, sizeof(json),
           "{\"status\":\"%s\",\"hasFix\":%s,\"lat\":%.6f,\"lon\":%.6f,\"altM\":%.1f,"
           "\"speedKmh\":%.1f,\"courseDeg\":%.1f,\"date\":\"%s\",\"utc\":\"%s\","
           "\"localTime\":\"%s\",\"tz\":\"%s\",\"fixAgeSec\":%ld,\"sim\":\"%s\","
           "\"cellular\":\"%s\",\"cellularEnabled\":%s,\"uptimeSec\":%lu,\"resetReason\":\"%s\","
           "\"cell\":{\"hasFix\":%s,\"lat\":%.6f,\"lon\":%.6f,\"accuracyM\":%d,\"ageSec\":%ld,"
           "\"pending\":%s,\"lastCode\":%d},"
           "\"net\":{\"registered\":%s,\"operator\":\"%s\",\"dbm\":%d,\"data\":%s,\"apn\":\"%s\"},"
           "\"agps\":{\"state\":\"%s\",\"detail\":\"%s\"},\"netTime\":\"%s\","
           "\"firmware\":{\"version\":\"%s\",\"build\":\"%s\"},"
           "\"power\":{\"volts\":%.3f,\"minVolts\":%.3f,\"ageSec\":%ld,\"low\":%s,\"modemDrops\":%d,\"hist\":%s},"
           "\"signal\":{\"gps\":{\"grade\":\"%s\",\"fixType\":%d,\"used\":%d,\"seen\":%d,\"heard\":%d,"
           "\"strong\":%d,\"top4Snr\":%d,\"hdop\":%.2f,\"pdop\":%.2f,\"accuracyM\":%d},"
           "\"net\":{\"grade\":\"%s\",\"lte\":%s,\"band\":\"%s\",\"rsrp\":%d,\"rsrq\":%.1f,\"sinr\":%d,"
           "\"rssi\":%d}}}",
           stateName(modemState), hasFix ? "true" : "false", lastFix.lat, lastFix.lon,
           lastFix.altM, lastFix.speedKmh, lastFix.courseDeg, lastFix.date, lastFix.utc,
           localTime, TZ_LABEL, fixAgeSec, simName(simState), cellular, cellularEnabled ? "true" : "false",
           (unsigned long)(millis() / 1000), bootReason, hasCell ? "true" : "false", cellFix.lat,
           cellFix.lon, cellFix.accuracyM, cellAgeSec, clbsPending ? "true" : "false", clbsLastCode,
           netRegistered ? "true" : "false", op.c_str(), netDbm, dataUp ? "true" : "false", SIM_APN,
           agpsName(agpsState), agps.c_str(),
           netTimeAtMs && millis() - netTimeAtMs < NET_TIME_STALE_MS ? netTime : "", FW_VERSION,
           FW_BUILD, vbat, vbatMin, vbatAtMs ? (long)((millis() - vbatAtMs) / 1000) : -1L,
           (vbat > 0 && vbat < VBAT_LOW) ? "true" : "false", modemDrops, hist, GRADE_EN[g.grade], g.fixType,
           g.used, g.seen, g.heard, g.strong, g.top4Snr, g.hdop, g.pdop, g.accuracyM,
           GRADE_EN[netGrade()], servCell.hasLte ? "true" : "false", band.c_str(), servCell.rsrp,
           servCell.rsrq, servCell.sinr, servCell.rssi ? servCell.rssi : netDbm);
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "application/json", json);
}

static void handleUplink() {
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "application/json", uplink.json());
}

static String htmlEscape(const String &s) {
  String o;
  o.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') o += "&amp;";
    else if (c == '<') o += "&lt;";
    else if (c == '>') o += "&gt;";
    else if (c == '"') o += "&quot;";
    else o += c;
  }
  return o;
}

// ค่าที่ไปอยู่ในคำสั่ง AT (ภายใน "...") ห้ามมี " หรือ \ หรือตัวควบคุม
static bool atSafe(const String &s) {
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"' || c == '\\' || (uint8_t)c < 0x21 || (uint8_t)c > 0x7e) return false;
  }
  return true;
}

// 4 ตัวท้ายของรหัสเครื่อง — ที่เดียวที่รหัสโผล่ออกมา (Serial / หน้าเว็บ)
static String keyTail() {
  if (deviceKey.length() == 0) return String("(none)");
  return deviceKey.substring(deviceKey.length() > 4 ? deviceKey.length() - 4 : 0);
}

// เทียบรหัสเครื่องโดยใช้เวลาเท่ากันทุกกรณี (ไม่บอกใบ้ว่าตรงไปกี่ตัวแรก)
static bool keyMatches(const String &entered) {
  if (entered.length() != deviceKey.length()) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < entered.length(); i++) diff |= (uint8_t)entered[i] ^ (uint8_t)deviceKey[i];
  return diff == 0;
}

// ฟอร์ม 4G ในหน้า /settings — ปิดต้องกรอกรหัสเครื่อง (ถ้าตั้งไว้แล้ว); เปิดคืนไม่ต้องใช้รหัส
// รหัสตรงนี้กันกดพลาด / กันปิดแบบง่ายๆ เท่านั้น — ไม่ใช่ขอบเขตความปลอดภัย: คนที่เข้า hotspot ได้ (รหัสเดียวกันทุกเครื่อง)
// ยังล้าง URL หรือทับรหัสเครื่องในฟอร์มบนได้ และคนที่เข้าถึงตัวเครื่องก็ถอดไฟ / ถอดเสาได้
// การจับเครื่องที่ถูกแอบปิดต้องทำฝั่ง server (เครื่องเงียบ / authBlocked) — เจ้าของเลือกแนวนี้ (รีวิว 2026-12-04 ทาง B)
// handler แค่บันทึกค่า — loop เป็นคนสั่งโมดูล (radioPolicyDirty)
static void saveCellularSetting(String &msg, bool &error) {
  bool on = server.arg("cell") == "on";
  String key = server.arg("cellKey");
  key.trim();
  if (!on && deviceKey.length() && !keyMatches(key)) {
    msg = key.length() ? "รหัสเครื่องไม่ถูกต้อง — ยังไม่ได้ปิด 4G" : "ปิด 4G ต้องกรอกรหัสเครื่อง";
    error = true;
    return;
  }
  Preferences p;
  p.begin(PREFS_NS, false);
  p.putBool("cell", on);
  p.end();
  cellularEnabled = on;
  radioPolicyDirty = true;
  msg = on ? "เปิด 4G แล้ว — เครื่องจะเริ่มหาเครือข่ายภายในไม่กี่วินาที แล้วส่งข้อมูลที่ค้างตามไป"
           : "ปิด 4G แล้ว — เก็บจุดไว้ในเครื่อง ยังไม่ส่งเข้าระบบจนกว่าจะเปิดคืน";
  Serial.printf("[sim] 4G switched %s in /settings\n", on ? "ON" : "OFF");
}

// /settings — ตั้งรหัสเครื่อง (ออกให้จากหน้า Security Center → เครื่อง GPS), URL ของระบบ และเปิด/ปิด 4G
// รหัสเครื่องเขียนได้อย่างเดียว ไม่แสดงกลับ (โชว์ 4 ตัวท้าย)
static void handleSettings() {
  String msg;
  bool error = false;
  if (server.method() == HTTP_POST && server.arg("form") == "cell") {
    saveCellularSetting(msg, error);
  } else if (server.method() == HTTP_POST) {
    String url = server.arg("url");
    String key = server.arg("key");
    url.trim();
    key.trim();
    if (url.length() && !url.startsWith("https://")) {  // http:// = key ใน header วิ่งเป็นข้อความเปล่า
      msg = "URL ต้องขึ้นต้นด้วย https://";
      error = true;
    } else if (url.length() > 200 || !atSafe(url)) {
      msg = "URL มีตัวอักษรที่ใช้ไม่ได้";
      error = true;
    } else if (key.length() && (key.length() < 16 || key.length() > 256 || !atSafe(key))) {
      msg = "รหัสเครื่องไม่ถูกต้อง — คัดลอกจากหน้า เครื่อง GPS ในระบบอีกครั้ง";
      error = true;
    } else if (url.length() && url != ingestUrl && deviceKey.length() && key.length() == 0) {
      // รหัสเครื่องอ่านกลับไม่ได้ แต่ถูกส่งไปกับทุก request — ถ้าเปลี่ยน URL ได้โดยไม่ต้องรู้รหัส
      // ใครที่เข้า hotspot ได้ก็ชี้ URL ไป server ตัวเองแล้วรับรหัสไปได้ (โมดูลยังไม่ตรวจ cert)
      msg = "เปลี่ยน URL ต้องกรอกรหัสเครื่องด้วย";
      error = true;
    } else {
      Preferences p;
      p.begin(PREFS_NS, false);
      p.putString("url", url);
      ingestUrl = url;
      if (key.length()) {
        p.putString("key", key);
        deviceKey = key;
      }
      p.end();
      applyUplinkConfig();
      msg = "บันทึกแล้ว";
      Serial.printf("[uplink] settings saved: url %s, key ending %s\n", url.length() ? url.c_str() : "(none)",
                    keyTail().c_str());
    }
  }

  String keyHint = deviceKey.length()
                       ? String("ตั้งแล้ว (ลงท้าย ") + htmlEscape(keyTail()) +
                             ") — เว้นว่างไว้ = ใช้รหัสเดิม (ถ้าเปลี่ยน URL ต้องกรอกรหัสด้วย)"
                       : String("ยังไม่ได้ตั้ง");
  String html;
  html.reserve(4096);
  html += F("<!doctype html><html lang=\"th\"><head><meta charset=\"utf-8\">"
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>ตั้งค่าการส่งข้อมูล</title>"
            "<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}"
            "body{margin:0 auto;padding:16px;max-width:480px}label{display:block;margin:14px 0 4px;font-weight:600}"
            "input{width:100%;box-sizing:border-box;padding:10px;font:inherit;border-radius:8px;border:1px solid #9ca3af}"
            "button{margin-top:16px;padding:10px 16px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:inherit}"
            "button.danger{background:#dc2626}h2{font-size:1rem;margin:28px 0 4px}"
            ".muted{opacity:.65;font-size:.85rem}.msg{padding:8px 12px;border-radius:8px;margin:12px 0}"
            ".ok{background:#dcfce7;color:#166534}.err{background:#fee2e2;color:#991b1b}code{font-size:.95rem}</style>"
            "</head><body><h1>ตั้งค่าการส่งข้อมูล</h1>");
  if (msg.length()) html += String("<p class=\"msg ") + (error ? "err" : "ok") + "\">" + htmlEscape(msg) + "</p>";
  html += "<p>IMEI ของเครื่องนี้: <code>" + (deviceImei.length() ? htmlEscape(deviceImei) : String("ยังอ่านไม่ได้")) +
          "</code><br><span class=\"muted\">ใช้เลขนี้ลงทะเบียนในระบบ: Security Center → เครื่อง GPS</span></p>";
  html += F("<form method=\"post\" action=\"/settings\" autocomplete=\"off\">"
            "<label for=\"url\">URL ของระบบ</label>");
  html += "<input id=\"url\" name=\"url\" type=\"url\" placeholder=\"https://asia-southeast1-....cloudfunctions.net/ingestGpsTrack\" value=\"" +
          htmlEscape(ingestUrl) + "\">";
  html += F("<label for=\"key\">รหัสเครื่อง</label>"
            "<input id=\"key\" name=\"key\" type=\"password\" autocomplete=\"new-password\" spellcheck=\"false\">");
  html += "<p class=\"muted\">" + keyHint + "</p>";
  html += F("<button type=\"submit\">บันทึก</button></form>");

  // 4G — ฟอร์มแยก (form=cell) ไม่ปนกับ URL / รหัสเครื่อง
  html += F("<h2>4G (เน็ตมือถือ)</h2>");
  if (cellularEnabled) {
    html += F("<p>ตอนนี้: <b>เปิด</b> — ส่งข้อมูลเข้าระบบตามปกติ</p>"
              "<form method=\"post\" action=\"/settings\" autocomplete=\"off\">"
              "<input type=\"hidden\" name=\"form\" value=\"cell\"><input type=\"hidden\" name=\"cell\" value=\"off\">");
    if (deviceKey.length()) {
      html += F("<label for=\"cellKey\">รหัสเครื่อง (ต้องใช้เพื่อปิด 4G)</label>"
                "<input id=\"cellKey\" name=\"cellKey\" type=\"password\" autocomplete=\"new-password\" spellcheck=\"false\">");
    }
    html += F("<p class=\"muted\">ปิดแล้วเครื่องยังเก็บจุดลงคิว (~72 ชม.) แต่ไม่ส่งเข้าระบบ และไม่มี A-GNSS / เวลาเครือข่าย / "
              "พิกัดจากเสาสัญญาณ · ค่านี้จำไว้แม้ถอดไฟ — อย่าลืมเปิดคืนก่อนติดรถ</p>"
              "<button type=\"submit\" class=\"danger\">ปิด 4G</button></form>");
  } else {
    html += F("<p class=\"msg err\">ตอนนี้: <b>ปิด</b> — เก็บจุดไว้ในเครื่อง ยังไม่ส่งเข้าระบบ</p>"
              "<form method=\"post\" action=\"/settings\">"
              "<input type=\"hidden\" name=\"form\" value=\"cell\"><input type=\"hidden\" name=\"cell\" value=\"on\">"
              "<button type=\"submit\">เปิด 4G</button></form>");
  }
  html += F("<p class=\"muted\"><a href=\"/\">กลับหน้าหลัก</a></p></body></html>");
  server.send(200, "text/html; charset=utf-8", html);
}

static String numOrNull(int v) { return v < 0 ? String("null") : String(v); }

static void handleSatellites() {
  static SatInfo list[96];
  int n = satellites.snapshot(list, 96);

  String json;
  json.reserve(160 + n * 72);
  json += "{\"nmea\":";
  json += nmeaOutput ? "true" : "false";
  json += ",\"ageSec\":";
  json += satellites.hasData() ? String((millis() - satellites.lastUpdateMs()) / 1000) : String("null");
  json += ",\"fixQuality\":" + String(satellites.fixQuality());
  json += ",\"satsUsed\":" + numOrNull(satellites.satsUsed());
  json += ",\"hdop\":";
  json += satellites.hdop() >= 0 ? String(satellites.hdop(), 2) : String("null");
  json += ",\"satellites\":[";
  for (int i = 0; i < n; i++) {
    const SatInfo &s = list[i];
    if (i) json += ',';
    json += "{\"sys\":\"";
    json += gnssSystemName(s.system);
    json += "\",\"prn\":" + String(s.prn);
    json += ",\"elev\":" + numOrNull(s.elevation);
    json += ",\"azim\":" + numOrNull(s.azimuth);
    json += ",\"snr\":" + numOrNull(s.snr);
    json += ",\"used\":";
    json += s.used ? "true" : "false";
    json += '}';
  }
  json += "]}";
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "application/json", json);
}

// ---------- Arduino ----------
// สาเหตุที่บอร์ดรีบูตครั้งล่าสุด — ไว้แยกว่าไฟตก (brownout) / โปรแกรมค้าง / เสียบสายใหม่
static const char *resetReasonText(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "power on (plugged in / power cycled)";
    case ESP_RST_EXT: return "external reset pin";
    case ESP_RST_SW: return "software restart";
    case ESP_RST_PANIC: return "CRASH (panic / exception)";
    case ESP_RST_INT_WDT: return "CRASH (interrupt watchdog)";
    case ESP_RST_TASK_WDT: return "HANG (task watchdog)";
    case ESP_RST_WDT: return "HANG (watchdog)";
    case ESP_RST_DEEPSLEEP: return "wake from deep sleep";
    case ESP_RST_BROWNOUT: return "BROWNOUT (supply voltage dropped)";
    case ESP_RST_SDIO: return "SDIO";
    case ESP_RST_USB: return "USB reset (upload / RST button / monitor)";
    case ESP_RST_JTAG: return "JTAG";
    default: return "unknown";
  }
}

void setup() {
  Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT && ARDUINO_USB_MODE
  // เสียบคอมแต่ไม่ได้เปิด monitor: ไม่มีใครอ่าน log -> อย่ารอ (ค่าเริ่มต้นรอทุกครั้งที่พิมพ์ ทำให้ loop
  // ช้าจนเว็บไม่ตอบ) ทิ้ง log ไปแทน
  Serial.setTxTimeoutMs(0);
#endif
  delay(1500);
  bootReason = resetReasonText(esp_reset_reason());
  Serial.println("\n===== LogiTrack GPS (SIMCom SIM7600 / A76xx) =====");
  Serial.printf("[boot] firmware %s\n", FW_VERSION_FULL);
  Serial.printf("[boot] reset reason: %s\n", bootReason);
  rgbLedWrite(RGB_BUILTIN, 24, 0, 0);

  // คิวเส้นทางบน flash — ครั้งแรกยังไม่มี filesystem -> format ให้ (true)
  fsReady = LittleFS.begin(true);
  if (fsReady && trackQueue.begin(LittleFS, QUEUE_CAP_BYTES)) {
    Serial.printf("[track] queue: %lu unsent batch(es), %lu B on flash (%lu KB free)\n",
                  (unsigned long)trackQueue.count(), (unsigned long)trackQueue.bytes(),
                  (unsigned long)((LittleFS.totalBytes() - LittleFS.usedBytes()) / 1024));
  } else {
    fsReady = false;
    Serial.println("[track] LittleFS not available - batches cannot be stored (check partition table)");
  }
  loadUplinkConfig();
  if (!uplink.begin(modem, trackQueue, FW_VERSION_FULL)) Serial.println("[uplink] out of memory");
  applyUplinkConfig();
  Serial.printf("[uplink] url %s, key %s, IMEI %s\n", ingestUrl.length() ? ingestUrl.c_str() : "(not set)",
                deviceKey.length() ? "set" : "(not set)", deviceImei.length() ? deviceImei.c_str() : "(not read yet)");
  if (!cellularEnabled) Serial.println("[sim] 4G is switched OFF in /settings - points are queued, nothing is sent");

  modem.setNmeaHandler(onNmeaLine);
  modem.setUrcHandler(onUrc);
  modem.begin(SIM_RX_PIN, SIM_TX_PIN, SIM_BAUD);
  startWifi();

  if (MDNS.begin(HOSTNAME)) MDNS.addService("http", "tcp", 80);
  server.on("/", handleIndex);
  server.on("/api/location", handleLocation);
  server.on("/api/satellites", handleSatellites);
  server.on("/api/uplink", handleUplink);
  server.on("/settings", handleSettings);
  server.on("/check", [] { server.send_P(200, "text/html; charset=utf-8", CHECK_HTML); });
  server.onNotFound([] { server.send(404, "text/plain", "not found"); });
  server.begin();
  Serial.println("[web] server started");
}

// พิมพ์สถานะซ้ำทุก 10 วินาที — เปิด monitor ทีหลังก็ยังเห็นว่าติดตรงไหน
static void printStatus() {
  Serial.printf("[status] firmware %s, uptime %lus, last reset: %s\n", FW_VERSION_FULL,
                (unsigned long)(millis() / 1000), bootReason);
  if (WiFi.getMode() == WIFI_AP) {
    Serial.printf("[status] wifi: hotspot \"%s\" http://%s/ (%d connected)", apName().c_str(),
                  WiFi.softAPIP().toString().c_str(), WiFi.softAPgetStationNum());
    if (wifiProblem.length()) Serial.printf(" - STA failed: %s", wifiProblem.c_str());
    Serial.println();
    if (scanSummary.length()) {
      Serial.printf("[status] looking for \"%s\" - 2.4GHz networks seen: %s\n", WIFI_SSID,
                    scanSummary.c_str());
    }
  } else {
    Serial.printf("[status] wifi: %s http://%s/ (%d dBm)\n",
                  WiFi.isConnected() ? "connected" : "reconnecting...",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  }

  Serial.printf("[status] sim7600: %s, received %lu bytes", stateName(modemState),
                (unsigned long)modem.rxBytes());
  if (vbat > 0) Serial.printf(", supply %.3f V (min %.3f V, drops %d)", vbat, vbatMin, modemDrops);
  if (modemState == ModemState::NoResponse) {
    Serial.printf(" (probing RX=GPIO%d TX=GPIO%d @ %lu, full sweeps done: %d)", modem.rxPin(),
                  modem.txPin(), (unsigned long)modem.baud(), probeSweeps);
    if (probeSweeps > 0) {
      Serial.print(" -> tried both wire orders and all baud rates: hardware issue (power / module off / board UART routed to USB / 1.8V level)");
      if (modem.rxBytes() > 2) Serial.printf(" last raw: \"%s\"", modem.lastRaw().c_str());
    } else if (modem.rxBytes() <= 2) {
      Serial.print(" -> no signal at all: check SIM7600 power/PWR button, TXD->GPIO18 wire, GND");
    } else {
      Serial.printf(" -> data but no OK: baud rate / 1.8V level? last raw: \"%s\"",
                    modem.lastRaw().c_str());
    }
  }
  Serial.println();

  if (modemState != ModemState::NoResponse) {
    GpsQuality g = gpsQuality();
    if (g.fixType) {
      Serial.printf("[status] gps signal: %s - fix %dD, %d used / %d seen, HDOP %.2f PDOP %.2f, "
                    "top-4 SNR %d dB, %d sats >= 30 dB, ~+/-%d m\n",
                    GRADE_EN[g.grade], g.fixType, g.used, g.seen, g.hdop, g.pdop, g.top4Snr, g.strong,
                    g.accuracyM);
    } else {
      Serial.printf("[status] gps signal: no fix - %d heard / %d seen, %d sats >= 30 dB (need 4), "
                    "top-4 SNR %d dB\n",
                    g.heard, g.seen, g.strong, g.top4Snr);
    }
  }
  if (servCell.hasLte) {
    Serial.printf("[status] 4g signal: %s - %s cell %s, RSRP %d dBm, RSRQ %.1f dB, SINR %d dB, RSSI %d dBm\n",
                  GRADE_EN[netGrade()], servCell.band.c_str(), servCell.cellId.c_str(), servCell.rsrp,
                  servCell.rsrq, servCell.sinr, servCell.rssi ? servCell.rssi : netDbm);
  }

  if (modemState != ModemState::NoResponse && simState == SimState::Ready && cellularOn == 1) {
    Serial.printf("[status] net: %s%s%s %d dBm, data %s, agps %s", netRegistered ? "registered" : "not registered",
                  netOperator.length() ? " " : "", netOperator.c_str(), netDbm,
                  dataUp ? dataIp.c_str() : "down", agpsName(agpsState));
    if (cellFixAtMs) {
      Serial.printf(", cell %.5f,%.5f +/-%dm %lus ago", cellFix.lat, cellFix.lon, cellFix.accuracyM,
                    (unsigned long)((millis() - cellFixAtMs) / 1000));
    } else if (clbsLastCode > 0) {
      Serial.printf(", cell failed: %d %s", clbsLastCode, clbsError(clbsLastCode));
    }
    Serial.println();
  } else if (!cellularEnabled) {
    Serial.printf("[status] net: 4G switched OFF in /settings (radio %s) - points queued, not sent\n",
                  cellularOn == 0 ? "off" : "still on, retrying");
  }

  Serial.printf("[status] track: %s, batch %u pt(s)%s; uplink %s\n", trackModeName(sampler.mode()),
                openBatch.count, droppedPoints ? (String(", dropped pts ") + droppedPoints).c_str() : "",
                uplink.summary().c_str());
}

// พิมพ์คำสั่ง AT ใน Serial Monitor แล้วกด Enter -> ส่งต่อให้ SIM7600 และพิมพ์คำตอบ (ไว้ดีบัก)
//   pio device monitor --filter send_on_enter --eol CR
static void handleAtPassthrough() {
  static String line;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c != '\r' && c != '\n') {
      if (line.length() < 200) line += c;
      continue;
    }
    line.trim();
    if (line.startsWith("!raw")) {
      // !raw 5 -> พิมพ์ทุกอย่างที่โมดูลส่งมาตรงๆ 5 วินาที (ใช้ดู NMEA หลังสั่ง AT+CGNSSTST=1)
      int seconds = line.substring(4).toInt();
      if (seconds <= 0 || seconds > 60) seconds = 5;
      Serial.printf("[raw] dumping module output for %d s\n", seconds);
      uint32_t until = millis() + seconds * 1000UL;
      while ((int32_t)(until - millis()) > 0) {
        while (Serial1.available()) Serial.write((uint8_t)Serial1.read());
        delay(2);
      }
      Serial.println("\n[raw] done");
    } else if (line.length() >= 2 && (line.startsWith("AT") || line.startsWith("at"))) {
      bool ok = false;
      String response = modem.command(line.c_str(), 10000, &ok);
      Serial.printf("[at] > %s\n", line.c_str());
      if (response.length()) Serial.print(response);
      Serial.println(ok ? "[at] OK" : "[at] (no OK)");
    }
    line = "";
  }
}

void loop() {
  server.handleClient();
  // เพิ่งกดเปิด/ปิด 4G ในหน้า /settings -> สั่งโมดูลทันที ไม่รอรอบ pollModem (2 วิ)
  // โมดูลไม่ตอบ: รอให้กลับมา — ทางบูตใน pollModem() ตั้งค่าวิทยุใหม่เองอยู่แล้ว
  if (radioPolicyDirty && modemState != ModemState::NoResponse) applySimPolicy();
  handleAtPassthrough();
  modem.pump();  // อ่าน NMEA ที่ไหลมาตลอด — ไม่อย่างนั้น UART buffer เต็มระหว่างรอบ poll
  if (millis() - lastPollMs >= POLL_INTERVAL_MS) {
    lastPollMs = millis();
    pollModem();
  }
  if (modemState != ModemState::NoResponse) pollNetwork();
  trackTick();
  static uint32_t lastStatusMs = 0;
  if (millis() - lastStatusMs >= 10000) {
    lastStatusMs = millis();
    printStatus();
  }
}
