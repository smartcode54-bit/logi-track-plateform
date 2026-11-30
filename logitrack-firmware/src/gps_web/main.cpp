// อ่านพิกัด GPS จากโมดูล SIMCom (SIM7600 หรือ A76xx — ตัวที่ใช้จริงคือ A7608SA-H) แล้วเปิดหน้าเว็บดูผ่าน WiFi
//
// การต่อสาย (ESP32-S3 <-> บอร์ดโมดูล):
//   GPIO17 (TX)  ->  RXD ของ SIM7600
//   GPIO18 (RX)  <-  TXD ของ SIM7600
//   GND          --  GND   (ต้องต่อร่วมกันเสมอ)
//   ไฟเลี้ยง SIM7600 ใช้แหล่งจ่ายของมันเอง (กินกระแสพีค ~2A) ห้ามดึงจากขา 3V3 ของ ESP32
//
// หน้าเว็บ:   http://<IP ที่พิมพ์ใน Serial Monitor>/   หรือ   http://logitrack-gps.local/
// JSON:      /api/location
//
// ไฟ RGB บนบอร์ด:  แดง = SIM7600 ไม่ตอบ, เหลือง = กำลังหาดาวเทียม, เขียว = ได้พิกัดแล้ว

#include <Arduino.h>
#include <ESPmDNS.h>
#include <WebServer.h>
#include <WiFi.h>

#include "local_time.h"
#include "nmea.h"
#include "sim7600.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#warning "include/secrets.h not found - using secrets.example.h (hotspot only). Copy it to secrets.h and set your WiFi."
#include "secrets.example.h"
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

// ดาวเทียมรายดวง (จาก NMEA GSV/GSA ที่โมดูลส่งออกมาตลอด)
static SatelliteTracker satellites;
static bool nmeaOutput = false;

static void onNmeaLine(const char *line) { satellites.feed(line, millis()); }

static bool startGnss() {
  if (!modem.configure()) return false;
  lastGnssStartMs = millis();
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
// มีซิม   -> เปิดวิทยุ 4G ไว้ (เตรียมส่งพิกัด / A-GNSS ภายหลัง)
// GNSS ทำงานต่อได้ทั้งสองแบบ (ทดสอบกับ A7608SA-H แล้ว)
// หมายเหตุ: โมดูลไม่ตรวจซิมที่ใส่ตอนเปิดเครื่อง — ปิดไฟบอร์ดก่อนใส่ซิม
static const uint32_t SIM_RECHECK_MS = 60000;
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

static void applySimPolicy() {
  lastSimCheckMs = millis();
  SimState s = modem.simState();
  if (s != simState) Serial.printf("[sim] %s\n", simName(s));
  simState = s;
  if (s == SimState::Unknown) return;  // โมดูลยังเช็กซิมไม่เสร็จ — อย่าเพิ่งแตะวิทยุ

  bool want = s != SimState::Missing;
  if (cellularOn == (want ? 1 : 0)) return;
  if (modem.setCellularRadio(want)) {
    cellularOn = want ? 1 : 0;
    Serial.println(want ? "[sim] cellular radio ON" : "[sim] no SIM -> cellular radio OFF, GPS only");
  } else {
    Serial.printf("[sim] failed to switch cellular radio: %s\n", modem.lastFailure().c_str());
  }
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
      Serial.printf("[modem] model: %s\n", modem.modelName().c_str());
      if (modem.baud() != SIM_BAUD) {
        Serial.printf("[modem] note: module is set to %lu baud, not %lu\n",
                      (unsigned long)modem.baud(), (unsigned long)SIM_BAUD);
      }
      pollFailures = 0;
      cellularOn = -1;  // โมดูลอาจเพิ่งรีสตาร์ต (กลับเป็น CFUN=1) — ตั้งใหม่
      applySimPolicy();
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

  // เช็กซิมซ้ำเป็นระยะ (ตอนบูตโมดูลอาจตอบว่า SIM busy -> Unknown)
  if (millis() - lastSimCheckMs > SIM_RECHECK_MS) applySimPolicy();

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
      setState(ModemState::NoResponse);
    }
    return;
  }
  pollFailures = 0;

  // NMEA หยุดไหล (เช่นโมดูลรีบูตเร็วจนไม่ทันเข้า no_modem -> ค่าที่ตั้งไว้หาย) -> สั่งเปิดใหม่
  static uint32_t lastNmeaKickMs = 0;
  uint32_t nmeaSilentMs = satellites.hasData() ? millis() - satellites.lastUpdateMs()
                                               : millis() - lastGnssStartMs;
  if (nmeaOutput && nmeaSilentMs > 15000 && millis() - lastNmeaKickMs > 15000) {
    lastNmeaKickMs = millis();
    Serial.println("[gps] NMEA stopped - re-enabling");
    modem.enableNmeaOutput();
  }

  if (fix.valid) {
    lastFix = fix;
    lastFixAtMs = millis();
    setState(ModemState::Fix);
  } else {
    setState(ModemState::Searching);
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
  if (!WiFi.softAP(AP_SSID, AP_PASSWORD)) {
    Serial.println("[wifi] hotspot failed - AP_PASSWORD must be at least 8 characters");
    return;
  }
  Serial.printf("[wifi] hotspot \"%s\" (password \"%s\") - open http://%s/\n", AP_SSID,
                AP_PASSWORD, WiFi.softAPIP().toString().c_str());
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
  a.button { display: inline-block; margin-top: 8px; padding: 10px 14px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; }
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
</style>
</head>
<body>
<h1>LogiTrack GPS</h1>
<span id="status" class="badge offline">กำลังโหลด...</span>
<p class="coords" id="coords">-</p>
<dl>
  <dt>ความสูง</dt><dd id="alt">-</dd>
  <dt>ความเร็ว</dt><dd id="speed">-</dd>
  <dt>ทิศทาง</dt><dd id="course">-</dd>
  <dt>เวลา GPS (<span id="tz">UTC+7</span>)</dt><dd id="time">-</dd>
  <dt>อัปเดตล่าสุด</dt><dd id="age">-</dd>
  <dt>ซิม / 4G</dt><dd id="sim">-</dd>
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
<script>
const LABELS = { fix: 'ได้พิกัดแล้ว', searching: 'กำลังหาดาวเทียม', gnss_off: 'GNSS ยังไม่เปิด', no_modem: 'โมดูล GPS ไม่ตอบ', offline: 'ESP32 ไม่ตอบ' };
const SIM_LABELS = { missing: 'ไม่มีซิม — ใช้ GPS อย่างเดียว (ปิด 4G)', ready: 'มีซิม — 4G เปิด', locked: 'ซิมติดรหัส PIN', unknown: 'กำลังตรวจซิม...' };
const $ = (id) => document.getElementById(id);
function setStatus(s) { $('status').className = 'badge ' + s; $('status').textContent = LABELS[s] || s; }
async function refresh() {
  try {
    const d = await (await fetch('/api/location', { cache: 'no-store' })).json();
    setStatus(d.status);
    $('sim').textContent = d.status === 'no_modem' ? '-' : (SIM_LABELS[d.sim] || d.sim);
    if (d.hasFix) {
      const ll = d.lat.toFixed(6) + ', ' + d.lon.toFixed(6);
      $('coords').textContent = ll;
      $('alt').textContent = d.altM.toFixed(1) + ' m';
      $('speed').textContent = d.speedKmh.toFixed(1) + ' km/h';
      $('course').textContent = d.courseDeg.toFixed(0) + '°';
      $('time').textContent = d.localTime || (d.date + ' ' + d.utc + ' UTC');
      $('tz').textContent = d.tz;
      $('age').textContent = d.fixAgeSec + ' วินาทีที่แล้ว';
      $('map').href = 'https://www.google.com/maps?q=' + d.lat + ',' + d.lon;
      $('map').hidden = false;
    }
  } catch (e) { setStatus('offline'); }
  refreshSatellites();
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
  char json[512];
  snprintf(json, sizeof(json),
           "{\"status\":\"%s\",\"hasFix\":%s,\"lat\":%.6f,\"lon\":%.6f,\"altM\":%.1f,"
           "\"speedKmh\":%.1f,\"courseDeg\":%.1f,\"date\":\"%s\",\"utc\":\"%s\","
           "\"localTime\":\"%s\",\"tz\":\"%s\",\"fixAgeSec\":%ld,\"sim\":\"%s\","
           "\"cellular\":\"%s\",\"uptimeSec\":%lu,\"resetReason\":\"%s\"}",
           stateName(modemState), hasFix ? "true" : "false", lastFix.lat, lastFix.lon,
           lastFix.altM, lastFix.speedKmh, lastFix.courseDeg, lastFix.date, lastFix.utc,
           localTime, TZ_LABEL, fixAgeSec, simName(simState), cellular,
           (unsigned long)(millis() / 1000), bootReason);
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "application/json", json);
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
  json += ",\"satsUsed\":" + String(satellites.satsUsed());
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
  delay(1500);
  bootReason = resetReasonText(esp_reset_reason());
  Serial.println("\n===== LogiTrack GPS (SIMCom SIM7600 / A76xx) =====");
  Serial.printf("[boot] reset reason: %s\n", bootReason);
  rgbLedWrite(RGB_BUILTIN, 24, 0, 0);

  modem.setNmeaHandler(onNmeaLine);
  modem.begin(SIM_RX_PIN, SIM_TX_PIN, SIM_BAUD);
  startWifi();

  if (MDNS.begin(HOSTNAME)) MDNS.addService("http", "tcp", 80);
  server.on("/", handleIndex);
  server.on("/api/location", handleLocation);
  server.on("/api/satellites", handleSatellites);
  server.onNotFound([] { server.send(404, "text/plain", "not found"); });
  server.begin();
  Serial.println("[web] server started");
}

// พิมพ์สถานะซ้ำทุก 10 วินาที — เปิด monitor ทีหลังก็ยังเห็นว่าติดตรงไหน
static void printStatus() {
  Serial.printf("[status] uptime %lus, last reset: %s\n", (unsigned long)(millis() / 1000), bootReason);
  if (WiFi.getMode() == WIFI_AP) {
    Serial.printf("[status] wifi: hotspot \"%s\" http://%s/ (%d connected)", AP_SSID,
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
  handleAtPassthrough();
  modem.pump();  // อ่าน NMEA ที่ไหลมาตลอด — ไม่อย่างนั้น UART buffer เต็มระหว่างรอบ poll
  if (millis() - lastPollMs >= POLL_INTERVAL_MS) {
    lastPollMs = millis();
    pollModem();
  }
  static uint32_t lastStatusMs = 0;
  if (millis() - lastStatusMs >= 10000) {
    lastStatusMs = millis();
    printStatus();
  }
}
