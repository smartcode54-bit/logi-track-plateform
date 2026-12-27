#pragma once

// ไดรเวอร์เล็กๆ สำหรับ GNSS ของโมดูล SIMCom ผ่านคำสั่ง AT
// รองรับ 2 ตระกูล (บอร์ดที่ขายในชื่อ "SIM7600" บางตัวเป็น A76xx จริง — ตัวที่ทดสอบคือ A7608SA-H):
//   SIM7600:  AT+CGPS? / AT+CGPS=1,1        เปิด GNSS
//   A76xx:    AT+CGNSSPWR? / AT+CGNSSPWR=1  เปิด GNSS
//   ทั้งคู่:    AT+CGPSINFO                    อ่านพิกัด (รูปแบบเดียวกัน ddmm.mmmm)

#include <Arduino.h>

struct GnssFix {
  bool valid = false;  // false = ยังไม่ fix (CGPSINFO ตอบมาเป็นช่องว่าง)
  double lat = 0;      // องศาทศนิยม, ใต้ = ติดลบ
  double lon = 0;      // องศาทศนิยม, ตะวันตก = ติดลบ
  float altM = 0;
  float speedKmh = 0;  // CGPSINFO ให้มาเป็น knots — แปลงแล้ว
  float courseDeg = 0;
  char date[11] = "";  // YYYY-MM-DD (UTC)
  char utc[9] = "";    // HH:MM:SS (UTC)
};

// แปลงบรรทัด "+CGPSINFO: ..." เป็น GnssFix
// คืนค่า true ถ้าเป็นบรรทัด CGPSINFO จริง (ดู out.valid ว่ามีพิกัดไหม)
bool parseCgpsInfo(const String &line, GnssFix &out);

// พิกัดคร่าวๆ จากเสาสัญญาณ (AT+CLBS — บริการ LBS ของ SIMCom ผ่านเน็ตมือถือ)
struct CellFix {
  bool valid = false;
  double lat = 0;
  double lon = 0;
  int accuracyM = 0;  // รัศมีความคลาดเคลื่อนที่ server บอกมา (เมตร)
};

// แปลง URC "+CLBS: <ret_code>[,<lat>,<lon>,<acc>]" (A76XX AT Manual 24.x / LBS App Note)
// คืนค่า true ถ้าเป็นคำตอบ CLBS จริง — code = ret_code (0 = สำเร็จ), out.valid = มีพิกัด
bool parseClbs(const String &line, CellFix &out, int &code);

enum class SimState { Unknown, Ready, Missing, Locked };

// เสาที่เกาะอยู่ + คุณภาพสัญญาณ (AT+CPSI?)
struct ServingCell {
  bool valid = false;
  String mode;        // "LTE" / "WCDMA" / "GSM" / "NOSERVICE"
  String band;        // เช่น "EUTRAN-BAND3"
  String cellId;      // เลขเสา (ไว้ดูว่าย้ายเสาหรือเปล่า)
  bool hasLte = false;
  int rsrp = 0;       // dBm  — ความแรงสัญญาณจากเสา (ยิ่งใกล้ 0 ยิ่งแรง)
  float rsrq = 0;     // dB   — คุณภาพสัญญาณ (มีสัญญาณรบกวน/คนใช้เยอะ = ต่ำ)
  int sinr = 0;       // dB   — สัญญาณต่อสัญญาณรบกวน (ตัวที่กำหนดความเร็วเน็ตจริง)
  int rssi = 0;       // dBm  — พลังงานรวมที่รับได้, 0 = ไม่รู้
};

// แปลงบรรทัด "+CPSI: ..." — คืน true ถ้าเป็นคำตอบ CPSI
bool parseCpsi(const String &response, ServingCell &out);

class Sim7600 {
 public:
  // pwrKeyPin = -1 ถ้าบอร์ด SIM7600 เปิดเครื่องเอง (ไม่ได้ต่อขา PWRKEY)
  Sim7600(HardwareSerial &port, int pwrKeyPin, bool pwrKeyActiveHigh);

  void begin(int rxPin, int txPin, uint32_t baud);
  // เปลี่ยนขา / baud ขณะทำงาน (ใช้ตอนไล่หาว่าโมดูลต่ออยู่แบบไหน)
  void setLine(int rxPin, int txPin, uint32_t baud);
  int rxPin() const { return rxPin_; }
  int txPin() const { return txPin_; }
  uint32_t baud() const { return baud_; }

  // ส่งคำสั่ง AT แล้วรอจนได้ OK / ERROR หรือหมดเวลา
  // คืนค่าบรรทัดที่ตอบกลับมา (ไม่รวม OK) — ok = true เมื่อจบด้วย OK
  String command(const char *cmd, uint32_t timeoutMs, bool *ok = nullptr);

  // ประโยค NMEA ($...) ที่โมดูลส่งออกมาเอง จะถูกส่งให้ handler นี้ ไม่ปนกับคำตอบ AT
  void setNmeaHandler(void (*handler)(const char *line)) { nmeaHandler_ = handler; }
  // คำตอบที่มาทีหลัง OK (URC) ของ AT+CAGPS ("+AGPS: ..."), AT+CLBS ("+CLBS: ...") และ AT+CNTP ("+CNTP: ...")
  // ถูกส่งให้ handler นี้ — มาถึงได้ทั้งระหว่างคำสั่งอื่นและตอน pump()
  void setUrcHandler(void (*handler)(const char *line)) { urcHandler_ = handler; }
  // อ่านทุกอย่างที่ค้างใน UART: NMEA / URC -> handler, ข้อความอื่นทิ้ง — เรียกบ่อยๆ ใน loop()
  void pump();
  // ให้โมดูลส่ง NMEA ออก UART ตลอด (A76xx: AT+CGNSSPORTSWITCH=0,1 + AT+CGNSSTST=1)
  bool enableNmeaOutput();

  bool ping();            // ส่ง "AT" แล้วได้ OK
  bool configure();       // ปิด echo + เปิด GNSS ถ้ายังไม่เปิด (รองรับ SIM7600 และ A76xx)
  String modelName();     // AT+CGMM เช่น "SIM7600G-H", "A7608SA-H"

  // AT+CPIN? — Unknown = โมดูลยังเช็กซิมไม่เสร็จ (เพิ่งบูต) ให้ถามใหม่ทีหลัง
  SimState simState();
  // เปิด/ปิดวิทยุ 4G: on = AT+CFUN=1, off = AT+CFUN=4 (flight mode)
  // ทดสอบกับ A7608SA-H แล้ว: CFUN=4 ไม่ปิด GNSS — AT+CGPSINFO ยังใช้ได้
  bool setCellularRadio(bool on);
  bool readFix(GnssFix &out);  // false = โมดูลไม่ตอบ

  // AT+CBC — แรงดันไฟเลี้ยงที่ขา VBAT ของโมดูล (โวลต์), 0 = อ่านไม่ได้
  // A76xx ทำงานที่ 3.4–4.2 V; ตอนวิทยุ 4G ส่งกินกระแสพีค ~2 A ถ้าไฟตกต่ำกว่า ~3.4 V โมดูลจะรีเซ็ตตัวเอง
  float supplyVoltage();

  // ---------- เครือข่ายมือถือ ----------
  int signalDbm();             // AT+CSQ -> dBm, 0 = ยังไม่รู้ (rssi 99)
  bool servingCell(ServingCell &out);  // AT+CPSI? — RSRP / RSRQ / SINR ของเสาที่เกาะอยู่
  bool networkRegistered();    // AT+CEREG? / CGREG? / CREG? stat = 1 (home) หรือ 5 (roaming)
  String operatorName();       // AT+COPS? เช่น "AIS" — ว่าง = ยังไม่รู้
  // ให้ PDP context 1 พร้อมใช้เน็ต: ถ้ายังไม่ active -> ตั้ง APN (AT+CGDCONT) + AT+CGACT=1,1
  // คืนค่า true เมื่อได้ IP (ใส่ใน ip)
  bool ensureDataContext(const char *apn, String &ip);
  // ขอข้อมูลวงโคจรดาวเทียมจาก server ของ SIMCom (ต้องเปิด GNSS แล้ว + มีเน็ต)
  // ผลมาทีหลังเป็น URC "+AGPS: success." หรือ "+AGPS: <errorcode>." (ภายใน ~9 วินาที)
  bool requestAgps();
  // ขอพิกัดจากเสาสัญญาณ (ต้องมีเน็ต) — ผลมาทีหลังเป็น URC "+CLBS: ..." (ภายใน ~9 วินาที)
  bool requestCellLocation();

  // ---------- เวลาจากเครือข่าย (NITZ) ----------
  // AT+CTZU=1: ให้โมดูลตั้งนาฬิกาเองจากเวลาที่เครือข่ายส่งมาตอนเกาะเสา
  // (AIS ไม่ส่งเวลามา — ทดสอบแล้วนาฬิกาค้างที่ 2014-01-01 — จึงต้องใช้ NTP ด้านล่างด้วย)
  bool enableNetworkTimeSync();
  // ตั้งนาฬิกาโมดูลจาก NTP ผ่านเน็ตมือถือ (AT+CNTPCFG / AT+CNTP) — ต้องมีเน็ตแล้ว
  // ผลมาทีหลังเป็น URC "+CNTP: <err>" (0 = สำเร็จ)
  bool requestNtpSync(const char *host, int tzQuarters);
  // AT+CCLK? -> เวลาท้องถิ่นของโมดูล (YYYY-MM-DD, HH:MM:SS) + เขตเวลาเป็นหน่วย 15 นาที (+28 = UTC+7)
  // false = อ่านไม่ได้ หรือนาฬิกายังไม่ถูกตั้ง (ปีเป็นค่าเริ่มต้นของโมดูล เช่น 1970/1980)
  bool readNetworkClock(char *date, size_t dateSize, char *time, size_t timeSize, int &tzQuarters);

  // ---------- ส่งข้อมูลเข้า LogiTrack (ADR 0033 / 0034) ----------
  // AT+CGSN -> IMEI 15 หลัก, "" = อ่านไม่ได้
  String imei();
  // HTTP(S) POST ผ่าน stack ในโมดูล (AT+HTTPINIT / HTTPPARA / HTTPDATA / HTTPACTION) — บล็อกจนเสร็จ
  // ระหว่างรอ NMEA ยังไหลเข้า handler ตามปกติ (จุดเส้นทางไม่หาย)
  // authHeader เช่น "Authorization: Bearer xxx" — ไม่ถูกพิมพ์ลง lastFailure()
  // คืน HTTP status (200, 401 ...) หรือรหัสผิดพลาดของโมดูล (7xx), -1 = คำสั่ง AT ล้ม / หมดเวลา
  // errBody (ถ้าให้มา) = คำตอบของ server ไม่เกิน ~180 ตัวอักษร เมื่อ status ไม่ใช่ 200
  // AT+CSSLCFG ที่ล้มไม่หยุดการส่ง แต่ต่อท้าย errBody / lastFailure() เป็น " [CSSLCFG <ชื่อ> failed]"
  int httpPost(const String &url, const String &authHeader, const char *body, size_t len,
               uint32_t actionTimeoutMs, String *errBody);

  void pulsePowerKey();   // จำลองการกดปุ่มเปิดเครื่อง (ใช้ได้เมื่อมี pwrKeyPin)
  bool hasPowerKey() const { return pwrKeyPin_ >= 0; }

  // สำหรับวินิจฉัยการต่อสาย: จำนวน byte ทั้งหมดที่ได้รับจากโมดูล + ข้อความดิบล่าสุด
  // 0 byte = ไม่มีสัญญาณเข้า GPIO RX เลย (ไฟเลี้ยง / สาย TXD / GND)
  // มี byte แต่ไม่มี OK = อ่านไม่ออก (baud rate / ระดับแรงดัน 1.8V)
  uint32_t rxBytes() const { return rxBytes_; }
  const String &lastRaw() const { return lastRaw_; }
  // คำสั่ง AT ล่าสุดที่ล้มเหลว และคำตอบของมัน (ไว้พิมพ์ตอนเปิด GNSS ไม่สำเร็จ)
  const String &lastFailure() const { return lastFailure_; }

 private:
  int readByte();
  bool nextLine(String &out);  // บรรทัดที่ไม่ใช่ NMEA และไม่ว่าง
  // รอบรรทัดที่ขึ้นต้นด้วย prefix (ข้ามบรรทัดอื่น) — false = ได้ ERROR หรือหมดเวลา
  bool waitLine(const char *prefix, uint32_t timeoutMs, String &out);
  // AT+HTTPREAD=0,<want> -> เนื้อคำตอบของ server (บรรทัดต่อด้วย \n) — รับทั้งแบบข้อมูลก่อน OK และ OK ก่อนข้อมูล
  String readHttpBody(int want);

  void (*nmeaHandler_)(const char *line) = nullptr;
  void (*urcHandler_)(const char *line) = nullptr;
  String lineBuf_;
  String urcHead_;  // URC ที่ขึ้นบรรทัดใหม่หลัง "+CLBS:" — เก็บหัวไว้ต่อกับบรรทัดถัดไป

  HardwareSerial &port_;
  int pwrKeyPin_;
  bool pwrKeyActiveHigh_;
  uint32_t rxBytes_ = 0;
  String lastRaw_;
  String lastFailure_;
  int rxPin_ = -1;
  int txPin_ = -1;
  uint32_t baud_ = 0;
};
