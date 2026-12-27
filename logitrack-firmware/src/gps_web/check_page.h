#pragma once

// หน้า /check — "ตรวจการติดตั้ง" สำหรับช่าง: เขียว = ผ่าน, เหลือง = รอ, แดง = ต้องแก้
// อ่านจาก /api/location และ /api/uplink ที่มีอยู่แล้ว ไม่มี API ใหม่

#include <Arduino.h>

static const char CHECK_HTML[] PROGMEM = R"HTML(<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ตรวจการติดตั้ง</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 0 auto; padding: 16px; max-width: 480px; }
  h1 { font-size: 1.3rem; margin: 0 0 4px; }
  .sum, .item { border-radius: 10px; padding: 12px 14px; margin: 10px 0; }
  .sum { font-size: 1.15rem; font-weight: 700; text-align: center; }
  .item { border-left: 8px solid; background: color-mix(in srgb, currentColor 6%, transparent); }
  .item b { display: block; }
  .ok { border-color: #16a34a; } .wait { border-color: #ca8a04; } .bad { border-color: #dc2626; }
  .sum.ok { background: #16a34a; color: #fff; } .sum.wait { background: #ca8a04; color: #fff; }
  .sum.bad { background: #dc2626; color: #fff; }
  [hidden] { display: none; }
  a { display: inline-block; margin: 8px 16px 0 0; }
</style>
</head>
<body>
<h1>ตรวจการติดตั้ง</h1>
<div id="sum" class="sum wait">กำลังตรวจ...</div>
<div id="list"></div>
<a href="/">หน้าสถานะ</a><a href="/settings">ตั้งค่า</a>
<script>
const MARK = { ok: '✅', wait: '⏳', bad: '❌' };

function simCheck(d) {
  if (d.status === 'no_modem') return ['bad', 'โมดูลไม่ตอบ — เช็กไฟเลี้ยง สาย TXD/RXD และ GND'];
  if (d.cellularEnabled === false) return ['bad', '4G ถูกปิด — เปิดที่หน้าตั้งค่า'];
  if (d.sim === 'ready') return ['ok', 'พบซิม'];
  if (d.sim === 'missing') return ['bad', 'ไม่พบซิม — ปิดไฟ ใส่ซิมใหม่ แล้วเปิดเครื่อง'];
  if (d.sim === 'locked') return ['bad', 'ซิมติด PIN — ปลด PIN ด้วยมือถือก่อน'];
  return ['wait', 'กำลังตรวจซิม'];
}

function netCheck(d) {
  if (d.sim !== 'ready' || d.cellular !== 'on') return ['wait', 'รอซิมพร้อม'];
  if (d.net.registered && d.net.data) return ['ok', 'ต่อเน็ตแล้ว ' + d.net.operator];
  if (d.net.registered) return ['bad', 'จับเครือข่ายได้แต่ไม่มีเน็ต — เช็กแพ็กเกจซิม'];
  return ['wait', 'กำลังหาเครือข่าย — ถ้าเกิน 3 นาที เช็กเสา 4G'];
}

function gpsCheck(d) {
  if (d.hasFix && d.fixAgeSec <= 30) return ['ok', 'ได้พิกัดแล้ว (ดาวเทียม ' + d.signal.gps.used + ' ดวง)'];
  if (d.hasFix) return ['wait', 'สัญญาณหายมา ' + d.fixAgeSec + ' วิ'];
  return ['wait', 'ยังไม่ได้พิกัด (ได้ยินดาวเทียม ' + d.signal.gps.heard +
    ' ดวง) — วางเสา GNSS ให้เห็นท้องฟ้า รอ 2-5 นาที'];
}

function upCheck(u) {
  if (!u.configured) return ['bad', 'ยังไม่ได้ตั้ง URL / รหัสเครื่อง — แจ้งออฟฟิศ'];
  if (u.authBlocked) return ['bad', 'รหัสเครื่องผิดหรือเครื่องถูกปิด — แจ้งออฟฟิศ'];
  // ตอนจอดส่งทุก 5 นาที จึงยอมรับผลสำเร็จอายุไม่เกิน 10 นาที
  if (u.lastStatus === 200 && u.lastOkAgoSec !== null && u.lastOkAgoSec < 600) {
    return ['ok', 'ส่งสำเร็จ ' + u.lastOkAgoSec + ' วิ ที่แล้ว (ค้าง ' + u.backlog + ' ชุด)'];
  }
  if (u.lastStatus && u.lastStatus !== 200) return ['bad', 'ส่งไม่สำเร็จ (รหัส ' + u.lastStatus + ') — เครื่องจะลองใหม่เอง'];
  return ['wait', 'รอส่งครั้งแรก'];
}

function item(title, r) {
  const el = document.createElement('div');
  el.className = 'item ' + r[0];
  const b = document.createElement('b');
  b.textContent = MARK[r[0]] + ' ' + title;
  el.append(b, document.createTextNode(r[1]));
  return el;
}

function summary(state, text) {
  $('sum').className = 'sum ' + state;
  $('sum').textContent = text;
}
const $ = (id) => document.getElementById(id);

async function refresh() {
  try {
    const d = await (await fetch('/api/location', { cache: 'no-store' })).json();
    const u = await (await fetch('/api/uplink', { cache: 'no-store' })).json();
    const rows = [['ซิม', simCheck(d)], ['อินเทอร์เน็ต', netCheck(d)],
                  ['GPS', gpsCheck(d)], ['ส่งเข้า LogiTrack', upCheck(u)]];
    const nodes = rows.map((r) => item(r[0], r[1]));
    const passed = rows.every((r) => r[1][0] === 'ok');
    const failed = rows.some((r) => r[1][0] === 'bad');
    const p = d.power;
    // ไฟตก = คำเตือน (เคยต่ำกว่าเกณฑ์ตั้งแต่บูต) — ไม่นับเป็นข้อที่ 5 แต่ห้ามขึ้นว่าผ่านเฉยๆ
    const lowPower = p && p.minVolts > 0 && (p.low || p.minVolts < 3.5);
    if (lowPower) {
      nodes.push(item('ไฟเลี้ยง', ['bad', 'ไฟตกเหลือ ' + p.minVolts.toFixed(2) +
        ' V — เปลี่ยนตัวแปลงไฟ/สายให้จ่ายได้ 5V 3A']));
    }
    $('list').replaceChildren(...nodes);
    if (failed) summary('bad', 'ยังไม่ผ่าน — แก้ข้อสีแดง');
    else if (!passed) summary('wait', 'รอสักครู่...');
    else if (lowPower) summary('wait', 'ใช้งานได้ แต่ต้องแก้ไฟเลี้ยง');
    else summary('ok', 'ติดตั้งผ่าน');
  } catch (e) {
    summary('bad', 'ติดต่อเครื่องไม่ได้ — ต่อ WiFi ของเครื่องอยู่หรือไม่');
  }
  setTimeout(refresh, 3000);
}
refresh();
</script>
</body>
</html>)HTML";
