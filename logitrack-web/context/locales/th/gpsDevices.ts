export default {
    // Page — Security Center → เครื่อง GPS (ADR 0033)
    "gpsDevices.subtitle": "เครื่อง GPS ที่ติดในรถของเรา: อยู่รถคันไหน ส่งข้อมูลล่าสุดเมื่อไร และรหัสเครื่อง",
    "gpsDevices.register": "ลงทะเบียนเครื่อง",
    "gpsDevices.listTitle": "รายการเครื่อง",
    "gpsDevices.listHint": "รถวิ่งส่งข้อมูลทุก 30 วินาที รถจอดส่งทุก 5 นาที — ขาดการติดต่อ = ไม่ส่งมา 10 นาที",
    "gpsDevices.loadFailed": "โหลดรายการเครื่องไม่ได้: {message}",
    "gpsDevices.empty": "ยังไม่มีเครื่อง GPS ที่ลงทะเบียน",

    // Table
    "gpsDevices.table.device": "เครื่อง",
    "gpsDevices.table.truck": "รถ",
    "gpsDevices.table.lastSeen": "ส่งข้อมูลล่าสุด",
    "gpsDevices.table.fw": "เฟิร์มแวร์",
    "gpsDevices.table.power": "ไฟเลี้ยง",
    "gpsDevices.table.signal": "สัญญาณ",
    "gpsDevices.table.backlog": "ชุดที่ค้างส่ง",
    "gpsDevices.table.status": "สถานะ",
    "gpsDevices.table.actions": "จัดการ",

    "gpsDevices.badge.noTruck": "ยังไม่ผูกรถ",
    "gpsDevices.badge.never": "ยังไม่เคยส่ง",
    "gpsDevices.badge.stale": "ขาดการติดต่อ",
    "gpsDevices.badge.active": "ใช้งาน",
    "gpsDevices.badge.disabled": "ปิดใช้งาน",
    "gpsDevices.mode.moving": "กำลังวิ่ง",
    "gpsDevices.mode.parked": "จอดอยู่",
    "gpsDevices.power.min": "ต่ำสุด {value} V",
    "gpsDevices.signal.gps": "GPS {grade}",
    "gpsDevices.signal.net": "4G {grade}",
    "gpsDevices.backlog.dropped": "ทิ้งไป {count} ชุด (คิวเต็ม)",

    "gpsDevices.actions.viewHistory": "ดูประวัติการเดินทาง",
    "gpsDevices.actions.edit": "แก้ไข / เปลี่ยนรถ",
    "gpsDevices.actions.rotateKey": "ออกรหัสใหม่",
    "gpsDevices.actions.disable": "ปิดใช้งาน",
    "gpsDevices.actions.enable": "เปิดใช้งาน",

    // Register / edit dialog
    "gpsDevices.dialog.registerTitle": "ลงทะเบียนเครื่อง GPS",
    "gpsDevices.dialog.editTitle": "แก้ไขเครื่อง GPS",
    "gpsDevices.dialog.description": "ดูเลข IMEI ได้จากหน้าเว็บ WiFi ของเครื่อง หรือสติกเกอร์บนโมดูล",
    "gpsDevices.dialog.imei": "IMEI",
    "gpsDevices.dialog.imeiHint": "ตัวเลข 15 หลัก",
    "gpsDevices.dialog.label": "ชื่อเรียก",
    "gpsDevices.dialog.labelPlaceholder": "เช่น เครื่อง 01",
    "gpsDevices.dialog.truck": "รถ",
    "gpsDevices.dialog.truckPlaceholder": "ค้นหาทะเบียน",
    "gpsDevices.dialog.unbindTruck": "เอาออกจากรถ",
    "gpsDevices.dialog.noTruckHint": "ยังไม่ได้ติดรถ — เก็บเส้นทางไว้ แต่ยังไม่ขึ้นบนแผนที่",
    "gpsDevices.dialog.cancel": "ยกเลิก",
    "gpsDevices.dialog.save": "บันทึก",
    "gpsDevices.dialog.register": "ลงทะเบียนและออกรหัส",

    "gpsDevices.validation.imei": "กรอก IMEI 15 หลักให้ถูกต้อง",
    "gpsDevices.validation.labelTooLong": "ชื่อยาวเกินไป (ไม่เกิน 60 ตัวอักษร)",

    // Key shown once
    "gpsDevices.key.title": "รหัสเครื่อง",
    "gpsDevices.key.description": "รหัสของเครื่อง {imei}",
    "gpsDevices.key.warning": "รหัสนี้แสดงครั้งเดียวเท่านั้น คัดลอกเก็บไว้ตอนนี้ — ปิดหน้าต่างนี้แล้วจะดูอีกไม่ได้ ต้องออกรหัสใหม่",
    "gpsDevices.key.setupHint": "ต่อ WiFi ของเครื่อง เปิดหน้าเว็บ → ตั้งค่า วางรหัสแล้วกดบันทึก",
    "gpsDevices.key.copy": "คัดลอกรหัส",
    "gpsDevices.key.copied": "คัดลอกรหัสแล้ว",
    "gpsDevices.key.copyFailed": "คัดลอกไม่ได้ — เลือกข้อความแล้วคัดลอกเอง",
    "gpsDevices.key.done": "เก็บรหัสแล้ว",

    // Rotate confirm
    "gpsDevices.rotate.title": "ออกรหัสใหม่?",
    "gpsDevices.rotate.description": "รหัสเดิมของ {device} จะใช้ไม่ได้ทันที เครื่องจะเก็บข้อมูลที่ยังไม่ได้ส่งไว้ และส่งต่อเมื่อใส่รหัสใหม่ในเครื่องแล้ว",
    "gpsDevices.rotate.cancel": "ยกเลิก",
    "gpsDevices.rotate.confirm": "ออกรหัสใหม่",

    // Toasts
    "gpsDevices.toast.registered": "ลงทะเบียนเครื่องแล้ว",
    "gpsDevices.toast.updated": "บันทึกแล้ว",
    "gpsDevices.toast.disabled": "ปิดใช้งานแล้ว — ระบบจะไม่รับข้อมูลจากเครื่องนี้",
    "gpsDevices.toast.enabled": "เปิดใช้งานแล้ว",
    "gpsDevices.toast.failed": "ไม่สำเร็จ: {message}",
};
