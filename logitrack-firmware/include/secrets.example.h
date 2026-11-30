#pragma once

// คัดลอกไฟล์นี้เป็น include/secrets.h แล้วใส่ค่าจริง
// secrets.h ถูก gitignore ไว้ — ห้าม commit รหัส WiFi (repo นี้เป็น public)

// WiFi ที่ให้ ESP32 ไปเกาะ — ปล่อยว่างไว้ = ข้ามไปเปิด hotspot ของตัวเองเลย
#define WIFI_SSID ""
#define WIFI_PASSWORD ""

// hotspot ของ ESP32 เอง (ใช้เมื่อต่อ WiFi ข้างบนไม่ได้) — รหัสต้องยาว >= 8 ตัว
#define AP_SSID "LogiTrack-GPS"
#define AP_PASSWORD "change-me-123"
