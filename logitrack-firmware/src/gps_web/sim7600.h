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

enum class SimState { Unknown, Ready, Missing, Locked };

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
  // อ่านทุกอย่างที่ค้างใน UART: NMEA -> handler, ข้อความอื่น (URC) ทิ้ง — เรียกบ่อยๆ ใน loop()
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

  void (*nmeaHandler_)(const char *line) = nullptr;
  String lineBuf_;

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
