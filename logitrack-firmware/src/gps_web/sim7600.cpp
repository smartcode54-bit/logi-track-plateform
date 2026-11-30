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
  port_.begin(baud, SERIAL_8N1, rxPin, txPin);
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
  // ทิ้งข้อความที่โมดูลส่งมาเอง (เช่น RDY, +CPIN: READY) ก่อนส่งคำสั่งใหม่
  while (port_.available()) readByte();

  port_.print(cmd);
  port_.print("\r");

  String response, line;
  bool done = false, success = false;
  uint32_t start = millis();

  while (!done && millis() - start < timeoutMs) {
    while (port_.available()) {
      char c = (char)readByte();
      if (c == '\r') continue;
      if (c != '\n') {
        line += c;
        continue;
      }
      line.trim();
      if (line == "OK") {
        done = success = true;
      } else if (line == "ERROR" || line.startsWith("+CME ERROR")) {
        response += line + "\n";
        done = true;
      } else if (line.length() > 0) {
        response += line + "\n";
      }
      line = "";
      if (done) break;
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

void Sim7600::pulsePowerKey() {
  if (pwrKeyPin_ < 0) return;
  // SIM7600 ต้องดึง PWRKEY ลง LOW ค้าง >= 500ms เพื่อเปิดเครื่อง
  // บอร์ดส่วนใหญ่ต่อผ่านทรานซิสเตอร์ (กลับขั้ว) -> ต้องสั่ง HIGH แทน
  digitalWrite(pwrKeyPin_, pwrKeyActiveHigh_ ? HIGH : LOW);
  delay(600);
  digitalWrite(pwrKeyPin_, pwrKeyActiveHigh_ ? LOW : HIGH);
}
