#include "sim7600.h"

namespace {

// CGPSINFO ให้ละติจูดเป็น ddmm.mmmmmm และลองจิจูดเป็น dddmm.mmmmmm
// แปลงเป็นองศาทศนิยม: องศา + (ลิปดา / 60)
double nmeaToDecimal(const String &value, const String &hemisphere) {
  double raw = value.toDouble();
  int degrees = (int)(raw / 100);
  double decimal = degrees + (raw - degrees * 100.0) / 60.0;
  if (hemisphere == "S" || hemisphere == "W") decimal = -decimal;
  return decimal;
}

}  // namespace

bool parseCgpsInfo(const String &line, GnssFix &out) {
  static const char PREFIX[] = "+CGPSINFO:";
  if (!line.startsWith(PREFIX)) return false;

  String body = line.substring(sizeof(PREFIX) - 1);
  body.trim();

  // lat,N/S,lon,E/W,date(ddmmyy),utc(hhmmss.s),alt(m),speed(knots),course(deg)
  static const int FIELD_COUNT = 9;
  String f[FIELD_COUNT];
  int n = 0, from = 0;
  while (n < FIELD_COUNT) {
    int comma = body.indexOf(',', from);
    if (comma < 0) {
      f[n++] = body.substring(from);
      break;
    }
    f[n++] = body.substring(from, comma);
    from = comma + 1;
  }

  out = GnssFix();
  // ยังไม่ fix โมดูลจะตอบ "+CGPSINFO: ,,,,,,,,"
  if (n < FIELD_COUNT || f[0].isEmpty() || f[2].isEmpty()) return true;

  out.lat = nmeaToDecimal(f[0], f[1]);
  out.lon = nmeaToDecimal(f[2], f[3]);

  if (f[4].length() == 6) {  // ddmmyy -> YYYY-MM-DD
    const char *d = f[4].c_str();
    snprintf(out.date, sizeof(out.date), "20%.2s-%.2s-%.2s", d + 4, d + 2, d);
  }
  if (f[5].length() >= 6) {  // hhmmss.s -> HH:MM:SS
    const char *t = f[5].c_str();
    snprintf(out.utc, sizeof(out.utc), "%.2s:%.2s:%.2s", t, t + 2, t + 4);
  }

  out.altM = f[6].toFloat();
  out.speedKmh = f[7].toFloat() * 1.852f;
  out.courseDeg = f[8].toFloat();
  out.valid = true;
  return true;
}

bool parseClbs(const String &line, CellFix &out, int &code) {
  static const char PREFIX[] = "+CLBS:";
  out = CellFix();
  code = -1;
  if (!line.startsWith(PREFIX)) return false;

  String body = line.substring(sizeof(PREFIX) - 1);
  body.trim();
  // คำตอบของ AT+CLBS=? ขึ้นต้นด้วย "(" — ไม่ใช่ผลหาพิกัด
  if (body.isEmpty() || !isDigit(body[0])) return false;

  String f[4];
  int n = 0, from = 0;
  while (n < 4) {
    int comma = body.indexOf(',', from);
    if (comma < 0) {
      f[n++] = body.substring(from);
      break;
    }
    f[n++] = body.substring(from, comma);
    from = comma + 1;
  }

  code = f[0].toInt();
  if (code != 0 || n < 4) return true;

  // คู่มือ A76XX: <latitude>,<longitude> (รุ่นเก่าของ SIMCom บางตัวสลับเป็น lon,lat)
  double a = f[1].toDouble(), b = f[2].toDouble();
  if (fabs(a) > 90 && fabs(b) <= 90) {
    double t = a;
    a = b;
    b = t;
  }
  if (a == 0 && b == 0) return true;
  out.lat = a;
  out.lon = b;
  out.accuracyM = f[3].toInt();
  out.valid = true;
  return true;
}

bool parseCpsi(const String &response, ServingCell &out) {
  out = ServingCell();
  int p = response.indexOf("+CPSI:");
  if (p < 0) return false;
  String body = response.substring(p + 6);
  body.replace("\n", "");  // บางทีค่าขึ้นบรรทัดใหม่หลัง "+CPSI:"
  body.trim();

  static const int MAX_F = 16;
  String f[MAX_F];
  int n = 0, from = 0;
  while (n < MAX_F) {
    int comma = body.indexOf(',', from);
    if (comma < 0) {
      f[n++] = body.substring(from);
      break;
    }
    f[n++] = body.substring(from, comma);
    from = comma + 1;
  }
  for (int i = 0; i < n; i++) f[i].trim();

  out.mode = f[0];
  out.valid = true;
  // LTE: Mode,OpMode,MCC-MNC,TAC,SCellID,PCellID,Band,earfcn,dlbw,ulbw,RSRQ,RSRP,RSSI,RSSNR
  if (out.mode != "LTE" || n < 14) return true;
  out.cellId = f[4];
  out.band = f[6];

  // คู่มือ A76XX 4.2.9: ค่าเป็น "report value" — RSRP = v-140 dBm, RSRQ = (v-40)/2 dB, RSSI = v-110 dBm
  // เฟิร์มแวร์บางรุ่น (ตระกูล SIM7600) ให้ค่าที่แปลงแล้วเป็นลบ หน่วย 0.1 — รับได้ทั้งสองแบบ
  int rsrq = f[10].toInt(), rsrp = f[11].toInt(), rssi = f[12].toInt();
  out.rsrp = rsrp >= 0 ? rsrp - 140 : (rsrp < -200 ? rsrp / 10 : rsrp);
  out.rsrq = rsrq >= 0 ? (rsrq - 40) / 2.0f : (rsrq < -50 ? rsrq / 10.0f : (float)rsrq);
  out.rssi = (rssi >= 0 && rssi < 255) ? rssi - 110 : (rssi < 0 ? (rssi < -200 ? rssi / 10 : rssi) : 0);
  out.sinr = f[13].toInt();
  out.hasLte = out.rsrp < 0 && out.rsrp > -150;
  return true;
}

Sim7600::Sim7600(HardwareSerial &port, int pwrKeyPin, bool pwrKeyActiveHigh)
    : port_(port), pwrKeyPin_(pwrKeyPin), pwrKeyActiveHigh_(pwrKeyActiveHigh) {}

void Sim7600::begin(int rxPin, int txPin, uint32_t baud) {
  if (pwrKeyPin_ >= 0) {
    pinMode(pwrKeyPin_, OUTPUT);
    digitalWrite(pwrKeyPin_, pwrKeyActiveHigh_ ? LOW : HIGH);  // สถานะ "ไม่กด"
  }
  setLine(rxPin, txPin, baud);
}

void Sim7600::setLine(int rxPin, int txPin, uint32_t baud) {
  if (baud_ != 0) port_.end();
  rxPin_ = rxPin;
  txPin_ = txPin;
  baud_ = baud;
  // NMEA ไหลมาราว 600-1000 byte/วินาที — buffer เริ่มต้น 256 byte เต็มเร็ว
  // 16 KB: ตอนเขียน body ของ HTTP (สูงสุด 24 KB ~2 วิที่ 115200) ไม่ได้อ่าน UART เลย — NMEA ต้องรอใน buffer
  port_.setRxBufferSize(16384);
  port_.begin(baud, SERIAL_8N1, rxPin, txPin);
  lineBuf_ = "";
}

bool Sim7600::nextLine(String &out) {
  while (port_.available()) {
    char c = (char)readByte();
    if (c == '\r') continue;
    if (c != '\n') {
      if (lineBuf_.length() < 200) lineBuf_ += c;
      continue;
    }
    String line = lineBuf_;
    lineBuf_ = "";
    line.trim();
    if (line.length() == 0) continue;
    if (line[0] == '$') {
      if (nmeaHandler_) nmeaHandler_(line.c_str());
      continue;
    }
    // URC ที่มาทีหลัง OK — แยกออกไม่ให้ปนกับคำตอบของคำสั่งที่กำลังรออยู่
    if (urcHead_.length()) {
      line = urcHead_ + " " + line;
      urcHead_ = "";
    }
    if (line.startsWith("+CLBS:") || line.startsWith("+AGPS:") || line.startsWith("+CNTP:")) {
      if (line == "+CLBS:" || line == "+AGPS:" || line == "+CNTP:") {  // ค่าตามมาในบรรทัดถัดไป
        urcHead_ = line;
        continue;
      }
      if (urcHandler_) urcHandler_(line.c_str());
      continue;
    }
    out = line;
    return true;
  }
  return false;
}

void Sim7600::pump() {
  String ignored;
  while (nextLine(ignored)) {
    // ข้อความที่โมดูลส่งมาเอง (URC เช่น +CGEV, RDY) — ไม่ได้ใช้
  }
}

bool Sim7600::enableNmeaOutput() {
  bool ok = false;
  command("AT+CGNSSPORTSWITCH=0,1", 1000, &ok);  // ส่ง NMEA ออก UART (ไม่ใช่พอร์ต USB ของโมดูล)
  if (!ok) return false;
  command("AT+CGNSSTST=1", 1000, &ok);
  return ok;
}

int Sim7600::readByte() {
  int c = port_.read();
  if (c < 0) return c;
  rxBytes_++;
  // เก็บ 48 ตัวล่าสุดไว้ดูตอนวินิจฉัย — ตัวที่พิมพ์ไม่ได้แสดงเป็น \xNN
  if (c == '\r' || c == '\n') {
    lastRaw_ += (c == '\r') ? "\\r" : "\\n";
  } else if (c >= 0x20 && c < 0x7f) {
    lastRaw_ += (char)c;
  } else {
    char hex[8];
    snprintf(hex, sizeof(hex), "\\x%02X", (unsigned)(c & 0xFF));
    lastRaw_ += hex;
  }
  if (lastRaw_.length() > 48) lastRaw_ = lastRaw_.substring(lastRaw_.length() - 48);
  return c;
}

String Sim7600::command(const char *cmd, uint32_t timeoutMs, bool *ok) {
  // ส่ง NMEA ที่ค้างให้ handler และทิ้งข้อความที่โมดูลส่งมาเอง (เช่น RDY, +CPIN: READY) ก่อนส่งคำสั่งใหม่
  pump();

  port_.print(cmd);
  port_.print("\r");

  String response, line;
  bool done = false, success = false;
  uint32_t start = millis();

  while (!done && millis() - start < timeoutMs) {
    while (!done && nextLine(line)) {  // NMEA ที่แทรกมาระหว่างรอคำตอบถูกแยกออกไปแล้ว
      if (line == cmd) {
        // echo ของคำสั่งเอง (โมดูลเปิด echo เป็นค่าเริ่มต้นหลังรีสตาร์ต จนกว่าจะสั่ง ATE0) — ทิ้ง
      } else if (line == "OK") {
        done = success = true;
      } else if (line == "ERROR" || line.startsWith("+CME ERROR")) {
        response += line + "\n";
        done = true;
      } else {
        response += line + "\n";
      }
    }
    if (!done) delay(2);
  }

  if (!success) {
    String shown = response;
    shown.replace("\n", " | ");
    lastFailure_ = String(cmd) + " -> " + (done ? "" : "(timeout) ") +
                   (shown.length() ? shown : String("(no reply)"));
  }
  if (ok) *ok = success;
  return response;
}

bool Sim7600::ping() {
  bool ok = false;
  command("AT", 300, &ok);
  return ok;
}

bool Sim7600::configure() {
  bool ok = false;
  command("ATE0", 500, &ok);  // ปิด echo — ไม่ให้คำสั่งที่ส่งไปสะท้อนกลับมาปนคำตอบ
  if (!ok) return false;

  // ตระกูล SIM7600: AT+CGPS
  String state = command("AT+CGPS?", 1000, &ok);
  if (ok) {
    if (state.indexOf("+CGPS: 1") >= 0) return true;  // เปิดอยู่แล้ว (สั่งซ้ำจะได้ ERROR)
    command("AT+CGPS=1,1", 3000, &ok);
    return ok;
  }

  // ตระกูล A76xx (เช่น A7608SA-H, A7670): ไม่มี AT+CGPS — ใช้ AT+CGNSSPWR แทน
  // หลังสั่งเปิด GNSS ใช้เวลาบูตหลายวินาที ระหว่างนั้น AT+CGPSINFO จะตอบ ERROR
  state = command("AT+CGNSSPWR?", 1000, &ok);
  if (!ok) return false;
  if (state.indexOf("+CGNSSPWR: 1") >= 0) return true;
  command("AT+CGNSSPWR=1", 5000, &ok);
  return ok;
}

SimState Sim7600::simState() {
  bool ok = false;
  String r = command("AT+CPIN?", 2000, &ok);
  if (r.indexOf("+CPIN: READY") >= 0) return SimState::Ready;
  if (r.indexOf("SIM PIN") >= 0 || r.indexOf("SIM PUK") >= 0) return SimState::Locked;
  if (r.indexOf("+CME ERROR: 10") >= 0) return SimState::Missing;  // SIM not inserted
  return SimState::Unknown;  // เช่น +CME ERROR: 14 (SIM busy) ตอนโมดูลเพิ่งบูต
}

bool Sim7600::setCellularRadio(bool on) {
  bool ok = false;
  String r = command("AT+CFUN?", 1000, &ok);
  if (ok && r.indexOf(on ? "+CFUN: 1" : "+CFUN: 4") >= 0) return true;  // อยู่สถานะนั้นแล้ว
  command(on ? "AT+CFUN=1" : "AT+CFUN=4", 10000, &ok);
  return ok;
}

String Sim7600::modelName() {
  bool ok = false;
  String model = command("AT+CGMM", 1000, &ok);
  model.trim();
  return ok ? model : String("unknown");
}

bool Sim7600::readFix(GnssFix &out) {
  bool ok = false;
  String response = command("AT+CGPSINFO", 1000, &ok);
  if (!ok) return false;

  int start = response.indexOf("+CGPSINFO:");
  if (start < 0) return false;
  int end = response.indexOf('\n', start);
  return parseCgpsInfo(response.substring(start, end < 0 ? response.length() : end), out);
}

namespace {

// "+XXX: a,b,c" -> ค่าช่องที่ index (นับจาก 0) ของบรรทัดแรกที่ขึ้นต้นด้วย prefix; -1 = ไม่เจอ
int fieldAfter(const String &response, const char *prefix, int index) {
  int p = response.indexOf(prefix);
  if (p < 0) return -1;
  int end = response.indexOf('\n', p);
  String body = response.substring(p + strlen(prefix), end < 0 ? response.length() : end);
  body.trim();
  for (int i = 0; i < index; i++) {
    int comma = body.indexOf(',');
    if (comma < 0) return -1;
    body = body.substring(comma + 1);
  }
  body.trim();
  if (body.isEmpty() || !isDigit(body[0])) return -1;
  return body.toInt();
}

}  // namespace

float Sim7600::supplyVoltage() {
  bool ok = false;
  String r = command("AT+CBC", 1000, &ok);  // +CBC: 3.749V
  int p = r.indexOf("+CBC:");
  if (!ok || p < 0) return 0;
  float v = r.substring(p + 5).toFloat();  // toFloat หยุดที่ตัว V เอง
  return (v > 2.0f && v < 6.0f) ? v : 0;   // กันค่าเพี้ยน
}

int Sim7600::signalDbm() {
  bool ok = false;
  String r = command("AT+CSQ", 1000, &ok);
  int rssi = ok ? fieldAfter(r, "+CSQ:", 0) : -1;
  if (rssi < 0 || rssi == 99) return 0;
  return -113 + 2 * rssi;  // 27.007: 0 = -113 dBm, 31 = -51 dBm ขึ้นไป
}

bool Sim7600::servingCell(ServingCell &out) {
  bool ok = false;
  String r = command("AT+CPSI?", 2000, &ok);
  return ok && parseCpsi(r, out);
}

bool Sim7600::networkRegistered() {
  // LTE ใช้ CEREG; ถ้าโมดูลตกไป 3G/2G ใช้ CGREG/CREG — <n>,<stat>: stat 1 = home, 5 = roaming
  static const char *const CMDS[][2] = {
      {"AT+CEREG?", "+CEREG:"}, {"AT+CGREG?", "+CGREG:"}, {"AT+CREG?", "+CREG:"}};
  for (const auto &c : CMDS) {
    bool ok = false;
    String r = command(c[0], 1000, &ok);
    if (!ok) continue;
    int stat = fieldAfter(r, c[1], 1);
    if (stat == 1 || stat == 5) return true;
  }
  return false;
}

String Sim7600::operatorName() {
  bool ok = false;
  command("AT+COPS=3,0", 1000, &ok);  // ขอชื่อแบบตัวอักษร (ตั้งแค่รูปแบบ ไม่ได้สั่งเลือกเครือข่ายใหม่)
  String r = command("AT+COPS?", 2000, &ok);  // +COPS: 0,0,"AIS",7
  if (!ok) return "";
  int a = r.indexOf('"');
  int b = a < 0 ? -1 : r.indexOf('"', a + 1);
  String name = b > a ? r.substring(a + 1, b) : String("");

  // โมดูลไม่มีชื่อในตาราง -> ตอบเป็นรหัส MCC+MNC (ไทย = 520xx)
  static const char *const TH[][2] = {
      {"52001", "AIS"}, {"52003", "AIS"}, {"52004", "TrueMove H"}, {"52005", "dtac"},
      {"52018", "dtac"}, {"52099", "TrueMove"}, {"52015", "NT"}, {"52047", "NT"}};
  for (const auto &op : TH) {
    if (name == op[0]) return String(op[1]) + " (" + name + ")";
  }
  return name;
}

bool Sim7600::ensureDataContext(const char *apn, String &ip) {
  bool ok = false;
  String act = command("AT+CGACT?", 2000, &ok);
  bool active = ok && act.indexOf("+CGACT: 1,1") >= 0;

  if (!active) {
    // ตั้ง APN เฉพาะตอนยังไม่ active — ถ้าเปลี่ยนขณะ context ใช้งานอยู่ โมดูลจะตอบ ERROR
    String ctx = command("AT+CGDCONT?", 2000, &ok);
    String want = String("\"") + apn + "\"";
    ctx.toLowerCase();
    want.toLowerCase();
    int line = ctx.indexOf("+cgdcont: 1,");
    int eol = line < 0 ? -1 : ctx.indexOf('\n', line);
    String cid1 = line < 0 ? String("") : ctx.substring(line, eol < 0 ? ctx.length() : eol);
    if (cid1.indexOf(want) < 0) {
      String set = String("AT+CGDCONT=1,\"IP\",\"") + apn + "\"";
      command(set.c_str(), 2000, &ok);
      if (!ok) return false;
    }
    command("AT+CGACT=1,1", 15000, &ok);
    if (!ok) return false;
  }

  String r = command("AT+CGPADDR=1", 2000, &ok);  // +CGPADDR: 1,10.123.45.67
  int p = r.indexOf("+CGPADDR:");
  if (!ok || p < 0) return false;
  int eol = r.indexOf('\n', p);
  String body = r.substring(p + 9, eol < 0 ? r.length() : eol);
  int comma = body.indexOf(',');
  if (comma < 0) return false;
  body = body.substring(comma + 1);
  comma = body.indexOf(',');  // อาจมี IPv6 ตามมา
  if (comma >= 0) body = body.substring(0, comma);
  body.replace("\"", "");
  body.trim();
  if (body.isEmpty() || body == "0.0.0.0") return false;
  ip = body;
  return true;
}

bool Sim7600::requestAgps() {
  bool ok = false;
  command("AT+CAGPS", 3000, &ok);
  return ok;
}

bool Sim7600::requestCellLocation() {
  bool ok = false;
  command("AT+CLBS=1,1", 3000, &ok);  // type 1 = lat/lon/acc, cid 1
  return ok;
}

bool Sim7600::enableNetworkTimeSync() {
  bool ok = false;
  command("AT+CTZU=1", 1000, &ok);
  return ok;
}

bool Sim7600::requestNtpSync(const char *host, int tzQuarters) {
  bool ok = false;
  command("AT+CNTPCFG=\"CID\",1", 1000, &ok);
  if (!ok) return false;
  String set = String("AT+CNTP=\"") + host + "\"," + tzQuarters;
  command(set.c_str(), 1000, &ok);
  if (!ok) return false;
  command("AT+CNTP", 3000, &ok);
  return ok;
}

bool Sim7600::readNetworkClock(char *date, size_t dateSize, char *time, size_t timeSize,
                               int &tzQuarters) {
  bool ok = false;
  String r = command("AT+CCLK?", 1000, &ok);  // +CCLK: "24/12/01,10:15:30+28"
  if (!ok) return false;
  int q = r.indexOf('"');
  if (q < 0) return false;
  unsigned yy, mo, dd, hh, mi, ss;
  char sign = '+';
  int tz = 0;
  int n = sscanf(r.c_str() + q + 1, "%2u/%2u/%2u,%2u:%2u:%2u%c%d", &yy, &mo, &dd, &hh, &mi, &ss,
                 &sign, &tz);
  if (n < 6) return false;
  // นาฬิกาที่ยังไม่ได้รับเวลาจากเครือข่ายจะอยู่ที่ค่าเริ่มต้น (ปี 70/80) — ถือว่ายังไม่รู้เวลา
  if (yy < 24 || yy > 69 || mo < 1 || mo > 12 || dd < 1 || dd > 31 || hh > 23 || mi > 59 || ss > 60) {
    return false;
  }
  tzQuarters = n == 8 ? (sign == '-' ? -tz : tz) : 0;
  snprintf(date, dateSize, "20%02u-%02u-%02u", yy, mo, dd);
  snprintf(time, timeSize, "%02u:%02u:%02u", hh, mi, ss);
  return true;
}

String Sim7600::imei() {
  bool ok = false;
  String r = command("AT+CGSN", 1000, &ok);
  if (!ok) return "";
  for (int i = 0; i + 15 <= (int)r.length(); i++) {
    bool digits = true;
    for (int k = 0; k < 15 && digits; k++) digits = isDigit(r[i + k]);
    if (digits && (i + 15 == (int)r.length() || !isDigit(r[i + 15]))) return r.substring(i, i + 15);
  }
  return "";
}

bool Sim7600::waitLine(const char *prefix, uint32_t timeoutMs, String &out) {
  String line;
  uint32_t start = millis();
  while (millis() - start < timeoutMs) {
    while (nextLine(line)) {
      if (line.startsWith(prefix)) {
        out = line;
        return true;
      }
      if (line == "ERROR" || line.startsWith("+CME ERROR")) {
        out = line;
        return false;
      }
      // อย่างอื่น (เช่น +CGEV, OK ของคำสั่งก่อนหน้า) — ข้าม
    }
    delay(2);
  }
  out = "(timeout)";
  return false;
}

int Sim7600::httpPost(const String &url, const String &authHeader, const char *body, size_t len,
                      uint32_t actionTimeoutMs, String *errBody) {
  bool ok = false;
  command("AT+HTTPTERM", 1000, &ok);  // ปิด session ที่ค้างจากรอบก่อน (ไม่มีก็ได้ ERROR — ไม่เป็นไร)

  // TLS: SNI ต้องเปิด (Cloud Functions ใช้ชื่อโดเมนเลือก cert); ยังไม่ตรวจ cert ของ server (authmode 0)
  // ล้มก็ส่งต่อ (ค่าเริ่มต้นของโมดูลอาจใช้ได้) แต่จำชื่อไว้แนบกับ error — ไม่งั้นเห็นแค่รหัส 7xx
  static const char *const SSL_CFG[][2] = {{"AT+CSSLCFG=\"sslversion\",0,4", "sslversion"},
                                           {"AT+CSSLCFG=\"authmode\",0,0", "authmode"},
                                           {"AT+CSSLCFG=\"enableSNI\",0,1", "enableSNI"}};
  String sslFailed;
  for (const auto &c : SSL_CFG) {
    command(c[0], 1000, &ok);
    if (!ok) sslFailed += String(sslFailed.length() ? "," : "") + c[1];
  }
  String sslNote = sslFailed.length() ? String(" [CSSLCFG ") + sslFailed + " failed]" : String("");

  command("AT+HTTPINIT", 3000, &ok);
  if (!ok) {
    lastFailure_ += sslNote;
    return -1;
  }

  int status = -1;
  String line;
  do {
    String cmd = String("AT+HTTPPARA=\"URL\",\"") + url + "\"";
    command(cmd.c_str(), 2000, &ok);
    if (!ok) break;
    command("AT+HTTPPARA=\"CONTENT\",\"application/json\"", 1000, &ok);
    if (!ok) break;
    cmd = String("AT+HTTPPARA=\"USERDATA\",\"") + authHeader + "\"";
    command(cmd.c_str(), 1000, &ok);
    // โมดูลที่เพิ่งรีบูตเองจะเปิด echo กลับมา -> คำสั่งนี้ (มี key) สะท้อนเข้า lastRaw_ — ล้างทิ้ง
    lastRaw_ = "";
    cmd = "";
    if (!ok) {
      lastFailure_ = "AT+HTTPPARA=\"USERDATA\",<hidden> failed";  // ห้ามพิมพ์ key ลง log
      break;
    }
    if (url.startsWith("https")) {
      command("AT+HTTPPARA=\"SSLCFG\",0", 1000, &ok);
      if (!ok) break;
    }

    // body: สั่ง HTTPDATA แล้วรอ "DOWNLOAD" ก่อนเขียนข้อมูลดิบ
    pump();
    String dataCmd = String("AT+HTTPDATA=") + (unsigned)len + ",10000";
    port_.print(dataCmd);
    port_.print("\r");
    if (!waitLine("DOWNLOAD", 5000, line)) {
      lastFailure_ = dataCmd + " -> " + line;
      break;
    }
    port_.write((const uint8_t *)body, len);
    if (!waitLine("OK", 15000, line)) {
      lastFailure_ = "HTTPDATA body -> " + line;
      break;
    }

    String act = command("AT+HTTPACTION=1", 3000, &ok);  // 1 = POST
    if (!ok) break;
    // +HTTPACTION: 1,<status>,<datalen> — ปกติมาทีหลัง OK หลายวินาที แต่ server เร็วอาจมาก่อน OK
    int early = act.indexOf("+HTTPACTION:");
    if (early >= 0) {
      int eol = act.indexOf('\n', early);
      line = act.substring(early, eol < 0 ? act.length() : eol);
    } else if (!waitLine("+HTTPACTION:", actionTimeoutMs, line)) {
      lastFailure_ = "AT+HTTPACTION=1 -> " + line;
      break;
    }
    int c1 = line.indexOf(',');
    int c2 = c1 < 0 ? -1 : line.indexOf(',', c1 + 1);
    if (c1 < 0) {
      lastFailure_ = "unexpected " + line;
      break;
    }
    status = line.substring(c1 + 1, c2 < 0 ? line.length() : c2).toInt();
    int dataLen = c2 < 0 ? 0 : line.substring(c2 + 1).toInt();

    if (errBody && status != 200 && dataLen > 0) *errBody = readHttpBody(dataLen < 180 ? dataLen : 180);
  } while (false);

  if (status < 0) lastFailure_ += sslNote;
  if (errBody && status >= 0 && status != 200) *errBody += sslNote;

  String failure = lastFailure_;
  command("AT+HTTPTERM", 1000, &ok);
  lastFailure_ = failure;  // HTTPTERM ตอบ ERROR ได้ (ไม่มี session) — อย่าให้ทับสาเหตุจริง
  return status;
}

String Sim7600::readHttpBody(int want) {
  bool ok = false;
  String r = command((String("AT+HTTPREAD=0,") + want).c_str(), 5000, &ok);
  if (!ok) return "";

  // ลำดับคำตอบต่างกันตามตระกูลโมดูล — รับได้ทั้งสองแบบ:
  //   ข้อมูลมาก่อน OK:   +HTTPREAD: <n> / DATA,<n>  ข้อมูล  [+HTTPREAD: 0]  OK
  //   OK มาก่อน (A76xx): OK  +HTTPREAD: <n>  ข้อมูล  +HTTPREAD: 0
  // command() หยุดที่ OK — แบบหลังจึงต้องอ่านต่อจนเจอ "+HTTPREAD: 0"
  String data;
  bool ended = false;
  auto take = [&](const String &line) {
    if (line.startsWith("+HTTPREAD:")) {
      String v = line.substring(10);
      v.trim();
      if (v == "0") ended = true;
      return;  // บรรทัดหัว / ตัวจบ ไม่ใช่ข้อมูล
    }
    if (data.length()) data += "\n";
    data += line;
  };
  for (int from = 0; from < (int)r.length();) {
    int eol = r.indexOf('\n', from);
    if (eol < 0) eol = r.length();
    String line = r.substring(from, eol);
    if (line.length()) take(line);
    from = eol + 1;
  }

  // ได้ข้อมูลมาก่อน OK แล้ว = แบบแรก รอตัวจบแค่สั้นๆ; ยังไม่มีอะไร = แบบ A76xx รอได้นานกว่า
  uint32_t limit = data.length() ? 300 : 3000;
  uint32_t start = millis();
  String line;
  while (!ended && millis() - start < limit) {
    while (!ended && nextLine(line)) take(line);
    if (!ended) delay(2);
  }
  data.trim();
  return data;
}

void Sim7600::pulsePowerKey() {
  if (pwrKeyPin_ < 0) return;
  // SIM7600 ต้องดึง PWRKEY ลง LOW ค้าง >= 500ms เพื่อเปิดเครื่อง
  // บอร์ดส่วนใหญ่ต่อผ่านทรานซิสเตอร์ (กลับขั้ว) -> ต้องสั่ง HIGH แทน
  digitalWrite(pwrKeyPin_, pwrKeyActiveHigh_ ? HIGH : LOW);
  delay(600);
  digitalWrite(pwrKeyPin_, pwrKeyActiveHigh_ ? LOW : HIGH);
}
