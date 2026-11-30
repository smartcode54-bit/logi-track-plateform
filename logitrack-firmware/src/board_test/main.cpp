// ตัวทดสอบบอร์ด ESP32-S3 N16R8
// เช็กว่า config ใน platformio.ini ตรงกับฮาร์ดแวร์จริง:
//   1. ข้อมูลชิป (รุ่น / revision / core / ความถี่)
//   2. Flash ต้องได้ 16MB
//   3. PSRAM ต้องเจอและได้ ~8MB
//   4. เขียน-อ่าน PSRAM จริง 1MB แล้วเทียบค่า (จับ PSRAM ตั้งค่าผิดโหมด)
//   5. ไฟ RGB บนบอร์ด (GPIO48) วนสี แดง → เขียว → น้ำเงิน = โปรแกรมยังวิ่งอยู่
//
// เปิด Serial Monitor ที่ 115200 แล้วกดปุ่ม RST บนบอร์ดเพื่อดูผลตั้งแต่ต้น

#include <Arduino.h>

static const uint32_t EXPECTED_FLASH_BYTES = 16UL * 1024 * 1024;
static const uint32_t EXPECTED_PSRAM_MIN_BYTES = 7UL * 1024 * 1024;  // 8MB ลบส่วนที่ระบบจองไว้
static const size_t PSRAM_TEST_BYTES = 1UL * 1024 * 1024;

static int failures = 0;

static void report(const char *name, bool ok, const String &detail) {
  Serial.printf("[%s] %-22s %s\n", ok ? "PASS" : "FAIL", name, detail.c_str());
  if (!ok) failures++;
}

static String mb(uint32_t bytes) {
  return String(bytes / 1024.0 / 1024.0, 2) + " MB";
}

static bool psramReadWriteTest() {
  uint8_t *buf = (uint8_t *)ps_malloc(PSRAM_TEST_BYTES);
  if (buf == nullptr) return false;

  for (size_t i = 0; i < PSRAM_TEST_BYTES; i++) buf[i] = (uint8_t)(i * 31 + 7);
  bool ok = true;
  for (size_t i = 0; i < PSRAM_TEST_BYTES; i++) {
    if (buf[i] != (uint8_t)(i * 31 + 7)) {
      Serial.printf("       PSRAM mismatch at offset %u\n", (unsigned)i);
      ok = false;
      break;
    }
  }
  free(buf);
  return ok;
}

void setup() {
  Serial.begin(115200);
  delay(2000);  // รอให้ Serial Monitor ต่อทัน (USB CDC)

  Serial.println();
  Serial.println("===== ESP32-S3 N16R8 board test =====");
  Serial.printf("Chip      : %s rev %d, %d cores @ %lu MHz\n", ESP.getChipModel(),
                ESP.getChipRevision(), ESP.getChipCores(), (unsigned long)ESP.getCpuFreqMHz());
  Serial.printf("SDK       : %s\n", ESP.getSdkVersion());
  Serial.printf("MAC       : %012llX\n", ESP.getEfuseMac());
  Serial.printf("Heap      : %s free\n", mb(ESP.getFreeHeap()).c_str());
  Serial.println("-------------------------------------");

  uint32_t flash = ESP.getFlashChipSize();
  report("Flash = 16MB", flash == EXPECTED_FLASH_BYTES, mb(flash));

  bool psramFoundOk = psramFound();
  report("PSRAM detected", psramFoundOk, psramFoundOk ? "yes" : "no (เช็ก memory_type / psram_type)");

  uint32_t psram = ESP.getPsramSize();
  report("PSRAM >= 7MB", psram >= EXPECTED_PSRAM_MIN_BYTES,
         mb(psram) + " (free " + mb(ESP.getFreePsram()) + ")");

  if (psramFoundOk) {
    uint32_t t0 = millis();
    bool rw = psramReadWriteTest();
    report("PSRAM read/write 1MB", rw, String(millis() - t0) + " ms");
  } else {
    report("PSRAM read/write 1MB", false, "skipped: no PSRAM");
  }

  Serial.println("-------------------------------------");
  if (failures == 0) {
    Serial.println("RESULT: ALL PASS - บอร์ดตรงกับ config N16R8");
  } else {
    Serial.printf("RESULT: %d FAIL - ดูบรรทัด [FAIL] ด้านบน\n", failures);
  }
  Serial.println("ไฟ RGB จะวนสี แดง/เขียว/น้ำเงิน ถ้าบอร์ดยังทำงานอยู่");
}

void loop() {
  static const uint8_t colors[3][3] = {{32, 0, 0}, {0, 32, 0}, {0, 0, 32}};
  static uint8_t i = 0;
  static uint32_t beats = 0;

  rgbLedWrite(RGB_BUILTIN, colors[i][0], colors[i][1], colors[i][2]);
  i = (i + 1) % 3;

  if (++beats % 10 == 0) {
    Serial.printf("alive %lus, heap %s, psram free %s\n", (unsigned long)(millis() / 1000),
                  mb(ESP.getFreeHeap()).c_str(), mb(ESP.getFreePsram()).c_str());
  }
  delay(500);
}
