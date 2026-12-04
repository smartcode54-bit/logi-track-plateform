#pragma once

// คิวชุดเส้นทางที่ยังไม่ได้ส่ง เก็บบน flash (LittleFS) — ไฟดับ / รีบูต / เน็ตหายหลายวัน ข้อมูลไม่หาย
//
// โครงสร้าง: ไฟล์ segment /q/00000001.bin, /q/00000002.bin ... ต่อท้าย record ทีละชุด (track.h)
//            /q/head = ตำแหน่งชุดเก่าสุดที่ยังไม่ได้รับ ack (segment + offset)
// LittleFS เขียนไฟล์แบบ atomic ตอนปิดไฟล์ — ไฟดับระหว่างเขียน = record นั้นไม่มี ไม่ใช่ครึ่งๆ กลางๆ
// คิวเต็ม -> ทิ้ง segment เก่าสุด (นับไว้ใน droppedBatches)
// หัวคิวอ่านไม่ได้ (flash เสีย) -> Uplink เรียก discardUnreadableHead() — นับใน droppedBatches เช่นกัน

#include <Arduino.h>
#include <FS.h>

#include "track.h"

struct QueuePos {
  uint32_t seg = 0;
  uint32_t off = 0;
};

class TrackQueue {
 public:
  // capBytes: ขนาดรวมสูงสุดของ segment ทั้งหมด
  bool begin(fs::FS &fs, size_t capBytes);

  bool push(const TrackBatch &b);

  // อ่านชุดเก่าสุดไม่เกิน maxBatches — after = ตำแหน่งถัดจากชุดสุดท้ายที่อ่าน (ส่งให้ commit)
  int peek(TrackBatch *out, int maxBatches, QueuePos &after);
  // server รับแล้ว: เลื่อนหัวคิวไปที่ after (ลบ segment ที่อ่านหมดแล้ว)
  void commit(const QueuePos &after, int batches);
  // peek() อ่านหัวคิวไม่ได้ซ้ำๆ (เปิดไฟล์ไม่ได้ / record เสีย) ขณะ count() > 0:
  // ทิ้งส่วนที่เหลือของ segment หัวคิว (นับใน droppedBatches) ไม่ให้คิวค้าง — คืนจำนวนชุดที่ทิ้ง
  uint32_t discardUnreadableHead();

  uint32_t count() const { return count_; }
  uint32_t droppedBatches() const { return dropped_; }
  size_t bytes() const { return bytes_; }
  bool ready() const { return fs_ != nullptr; }

 private:
  struct Seg {
    uint32_t id = 0;
    uint32_t size = 0;     // byte ที่ใช้ได้ในไฟล์ (record ที่สมบูรณ์)
    uint32_t records = 0;  // record ที่ยังไม่ได้ส่ง (segment หัวคิว = นับจาก head)
  };
  static const int MAX_SEGS = 160;
  static const uint32_t SEG_ROLL_BYTES = 32 * 1024;

  String segPath(uint32_t id) const;
  void scanSegment(Seg &s, uint32_t fromOff);
  void writeHead();
  void dropOldest();
  void removeFront();

  fs::FS *fs_ = nullptr;
  size_t cap_ = 0;
  Seg segs_[MAX_SEGS];
  int nSegs_ = 0;
  QueuePos head_;
  bool tailSealed_ = false;  // segment ท้ายมีเศษเสีย -> เริ่ม segment ใหม่ก่อนเขียนต่อ
  uint32_t count_ = 0;
  uint32_t dropped_ = 0;
  size_t bytes_ = 0;
};
