#pragma once

// คัดลอกไฟล์นี้เป็น include/secrets.h แล้วใส่ค่าจริง
// secrets.h ถูก gitignore ไว้ — ห้าม commit รหัส WiFi (repo นี้เป็น public)

// WiFi ที่ให้ ESP32 ไปเกาะ — ปล่อยว่างไว้ = ข้ามไปเปิด hotspot ของตัวเองเลย
#define WIFI_SSID ""
#define WIFI_PASSWORD ""

// hotspot ของ ESP32 เอง (ใช้เมื่อต่อ WiFi ข้างบนไม่ได้) — รหัสต้องยาว >= 8 ตัว
#define AP_SSID "LogiTrack-GPS"
#define AP_PASSWORD "change-me-123"

// ส่งเส้นทางเข้า LogiTrack (ADR 0033 / 0034) — ค่าเริ่มต้นเท่านั้น ปกติตั้งผ่านหน้าเว็บของเครื่อง /settings
// (ค่าที่ตั้งในหน้าเว็บเก็บใน NVS และชนะค่าที่นี่)
// URL ปลายทาง (ไม่ต้องใส่ ?d= เครื่องต่อ IMEI ให้เอง) เลือกอย่างใดอย่างหนึ่ง:
//   Go (ADR 0034):       https://<api-domain>/public/v1/gps/tracks
//   Firebase (ADR 0033): https://asia-southeast1-<project>.cloudfunctions.net/ingestGpsTrack
#define INGEST_URL_DEFAULT ""
// รหัสเครื่องที่ได้จาก Security Center → เครื่อง GPS — ใส่ได้เฉพาะเครื่อง dev บนโต๊ะ ห้าม commit
#define DEVICE_KEY_DEFAULT ""
