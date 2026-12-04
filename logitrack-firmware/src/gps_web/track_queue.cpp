#include "track_queue.h"

#include <stdlib.h>

static const char *DIR_PATH = "/q";
static const char *HEAD_PATH = "/q/head";

String TrackQueue::segPath(uint32_t id) const {
  char p[24];
  snprintf(p, sizeof(p), "/q/%08lu.bin", (unsigned long)id);
  return String(p);
}

// นับ record ที่สมบูรณ์จาก fromOff จนจบไฟล์ — เจอเศษเสีย (magic ผิด / ขาด) หยุดตรงนั้น
void TrackQueue::scanSegment(Seg &s, uint32_t fromOff) {
  s.records = 0;
  s.size = fromOff;
  File f = fs_->open(segPath(s.id), "r");
  if (!f) return;
  uint32_t total = f.size();
  if (fromOff > total) fromOff = total;  // /q/head เพี้ยน — ไม่นับ byte ที่ไม่มีจริง
  uint32_t off = fromOff;
  uint8_t h[TRACK_RECORD_HEADER];
  while (off + TRACK_RECORD_HEADER <= total) {
    f.seek(off);
    if (f.read(h, sizeof(h)) != sizeof(h)) break;
    size_t rec = trackRecordSizeFromHeader(h);
    if (rec == 0 || off + rec > total) break;
    off += rec;
    s.records++;
  }
  s.size = off;
  if (off != total) tailSealed_ = true;  // ถ้าเป็น segment ท้าย ห้ามต่อท้ายหลังเศษเสีย
  f.close();
}

bool TrackQueue::begin(fs::FS &fs, size_t capBytes) {
  fs_ = &fs;
  cap_ = capBytes;
  if (!fs.exists(DIR_PATH)) fs.mkdir(DIR_PATH);

  // หา segment ทั้งหมด เรียงตามเลข
  nSegs_ = 0;
  File dir = fs.open(DIR_PATH);
  if (!dir) {
    fs_ = nullptr;
    return false;
  }
  for (File f = dir.openNextFile(); f; f = dir.openNextFile()) {
    String name = f.name();  // บางเวอร์ชันให้ path เต็ม
    int slash = name.lastIndexOf('/');
    if (slash >= 0) name = name.substring(slash + 1);
    if (name.endsWith(".bin") && nSegs_ < MAX_SEGS) {
      segs_[nSegs_].id = strtoul(name.c_str(), nullptr, 10);
      nSegs_++;
    }
    f.close();
  }
  dir.close();
  for (int i = 1; i < nSegs_; i++) {  // insertion sort (ไม่กี่สิบไฟล์)
    Seg k = segs_[i];
    int j = i - 1;
    while (j >= 0 && segs_[j].id > k.id) {
      segs_[j + 1] = segs_[j];
      j--;
    }
    segs_[j + 1] = k;
  }

  head_ = QueuePos();
  File hf = fs.open(HEAD_PATH, "r");
  if (hf && hf.size() == 8) {
    uint8_t b[8];
    hf.read(b, 8);
    head_.seg = b[0] | (b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
    head_.off = b[4] | (b[5] << 8) | ((uint32_t)b[6] << 16) | ((uint32_t)b[7] << 24);
  }
  if (hf) hf.close();

  // segment ที่เก่ากว่าหัวคิว = ส่งแล้วแต่ยังไม่ได้ลบ (ไฟดับก่อนลบ)
  while (nSegs_ > 0 && segs_[0].id < head_.seg) removeFront();
  if (nSegs_ > 0 && segs_[0].id != head_.seg) head_ = QueuePos{segs_[0].id, 0};

  count_ = 0;
  bytes_ = 0;
  tailSealed_ = false;
  for (int i = 0; i < nSegs_; i++) {
    bool last = i == nSegs_ - 1;
    bool sealedBefore = tailSealed_;
    scanSegment(segs_[i], i == 0 ? head_.off : 0);
    // หัวคิวชี้เลยท้ายไฟล์ (/q/head เพี้ยน) -> ย้ายมาท้ายไฟล์ ไม่ให้อ่านผิดตำแหน่งเมื่อมีชุดใหม่ต่อท้าย
    if (i == 0 && head_.off > segs_[0].size) head_.off = segs_[0].size;
    if (!last) tailSealed_ = sealedBefore;  // เศษเสียใน segment กลางไม่กระทบการเขียนต่อ
    count_ += segs_[i].records;
    bytes_ += segs_[i].size;
  }
  return true;
}

void TrackQueue::writeHead() {
  uint8_t b[8];
  for (int i = 0; i < 4; i++) {
    b[i] = (uint8_t)(head_.seg >> (8 * i));
    b[4 + i] = (uint8_t)(head_.off >> (8 * i));
  }
  File f = fs_->open(HEAD_PATH, "w");
  if (!f) return;
  f.write(b, 8);
  f.close();
}

void TrackQueue::removeFront() {
  if (nSegs_ == 0) return;
  fs_->remove(segPath(segs_[0].id));
  for (int i = 1; i < nSegs_; i++) segs_[i - 1] = segs_[i];
  nSegs_--;
}

void TrackQueue::dropOldest() {
  if (nSegs_ <= 1) return;  // ไม่ทิ้ง segment ที่กำลังเขียน
  dropped_ += segs_[0].records;
  count_ -= segs_[0].records;
  bytes_ -= segs_[0].size;
  removeFront();
  head_ = QueuePos{segs_[0].id, 0};
  writeHead();
}

bool TrackQueue::push(const TrackBatch &b) {
  if (!fs_ || b.count == 0) return false;
  static uint8_t buf[TRACK_RECORD_HEADER + TRACK_BATCH_MAX_POINTS * TRACK_POINT_BYTES];
  size_t n = encodeTrackRecord(b, buf, sizeof(buf));
  if (n == 0) return false;

  while (bytes_ + n > cap_ && nSegs_ > 1) dropOldest();

  bool roll = nSegs_ == 0 || tailSealed_ || segs_[nSegs_ - 1].size + n > SEG_ROLL_BYTES;
  if (roll && nSegs_ == MAX_SEGS) dropOldest();
  uint32_t id = !roll ? segs_[nSegs_ - 1].id : nSegs_ ? segs_[nSegs_ - 1].id + 1 : (head_.seg ? head_.seg : 1);

  File f = fs_->open(segPath(id), "a");
  if (!f) return false;  // flash เต็ม — ยังไม่เพิ่ม segment ที่ไม่มีไฟล์จริง
  if (roll) {
    Seg s;
    s.id = id;
    segs_[nSegs_++] = s;
    tailSealed_ = false;
    if (nSegs_ == 1) {
      head_ = QueuePos{s.id, 0};
      writeHead();
    }
  }

  Seg &tail = segs_[nSegs_ - 1];
  size_t w = f.write(buf, n);
  f.close();
  if (w != n) {
    tailSealed_ = true;  // flash เต็ม / เขียนไม่ครบ — ครั้งหน้าเริ่ม segment ใหม่
    return false;
  }
  tail.size += n;
  tail.records++;
  count_++;
  bytes_ += n;
  return true;
}

int TrackQueue::peek(TrackBatch *out, int maxBatches, QueuePos &after) {
  after = head_;
  if (!fs_ || count_ == 0) return 0;
  static uint8_t buf[TRACK_RECORD_HEADER + TRACK_BATCH_MAX_POINTS * TRACK_POINT_BYTES];
  int got = 0;
  QueuePos pos = head_;
  for (int i = 0; i < nSegs_ && got < maxBatches; i++) {
    Seg &s = segs_[i];
    uint32_t off = (i == 0) ? head_.off : 0;
    if (off >= s.size) continue;
    File f = fs_->open(segPath(s.id), "r");
    if (!f) break;
    while (off < s.size && got < maxBatches) {
      f.seek(off);
      if (f.read(buf, TRACK_RECORD_HEADER) != TRACK_RECORD_HEADER) break;
      size_t rec = trackRecordSizeFromHeader(buf);
      if (rec == 0 || off + rec > s.size) break;
      if (f.read(buf + TRACK_RECORD_HEADER, rec - TRACK_RECORD_HEADER) != rec - TRACK_RECORD_HEADER) break;
      if (!decodeTrackRecord(buf, rec, out[got])) break;
      got++;
      off += rec;
      pos = QueuePos{s.id, off};
    }
    f.close();
  }
  after = pos;
  return got;
}

void TrackQueue::commit(const QueuePos &after, int batches) {
  if (!fs_ || batches <= 0) return;
  // segment ที่อยู่ก่อน after.seg อ่านหมดแล้ว -> ลบ; segment ของ after ลดจำนวน record ที่เหลือ
  // (after.seg มีอยู่จริงเสมอ จึงไม่มีทางลบ segment ที่กำลังเขียน)
  int consumed = batches;
  while (nSegs_ > 1 && segs_[0].id < after.seg) {
    consumed -= segs_[0].records;
    count_ -= segs_[0].records;
    bytes_ -= segs_[0].size;
    removeFront();
  }
  if (nSegs_ > 0 && segs_[0].id == after.seg) {
    uint32_t n = consumed > 0 ? (uint32_t)consumed : 0;
    if (n > segs_[0].records) n = segs_[0].records;
    segs_[0].records -= n;
    count_ -= n;
    head_ = after;
    // segment หัวคิวที่อ่านหมดแล้วและไม่ใช่ segment ที่กำลังเขียน -> ลบ
    if (segs_[0].records == 0 && after.off >= segs_[0].size && nSegs_ > 1) {
      bytes_ -= segs_[0].size;
      removeFront();
      head_ = QueuePos{segs_[0].id, 0};
    }
  }
  writeHead();
}

uint32_t TrackQueue::discardUnreadableHead() {
  if (!fs_ || nSegs_ == 0) return 0;
  // segment หน้าที่ไม่เหลือ record แล้ว (peek ข้ามไป) ลบก่อน ให้ segment ที่อ่านไม่ได้อยู่หัวคิว
  bool moved = false;
  while (nSegs_ > 1 && segs_[0].records == 0) {
    bytes_ -= segs_[0].size;
    removeFront();
    moved = true;
  }
  if (moved) head_ = QueuePos{segs_[0].id, 0};

  // ไม่รู้ว่า record ถัดไปเริ่มตรงไหน (header เสีย / ไฟล์เปิดไม่ได้) -> ทิ้งทั้งส่วนที่เหลือของ segment
  uint32_t lost = segs_[0].records;
  if (lost > 0) {
    dropped_ += lost;
    count_ -= lost;
    segs_[0].records = 0;
    if (nSegs_ > 1) {
      bytes_ -= segs_[0].size;
      removeFront();
      head_ = QueuePos{segs_[0].id, 0};
    } else {
      head_ = QueuePos{segs_[0].id, segs_[0].size};
      tailSealed_ = true;  // ไม่เขียนต่อท้ายไฟล์ที่อ่านไม่ได้ — ชุดถัดไปขึ้น segment ใหม่
    }
  }
  writeHead();
  return lost;
}
