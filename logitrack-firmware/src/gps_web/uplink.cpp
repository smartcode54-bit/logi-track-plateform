#include "uplink.h"

#include <esp32-hal-psram.h>

static const uint32_t RETRY_MIN_MS = 30000;
static const uint32_t RETRY_MAX_MS = 5 * 60000UL;
static const uint32_t AUTH_RETRY_MS = 15 * 60000UL;
static const uint32_t CATCHUP_GAP_MS = 1000;        // ของค้างหลายรอบ: เว้นให้ loop ได้ทำงานอื่น
static const uint32_t HTTP_ACTION_TIMEOUT_MS = 45000;
static const uint32_t HEADER_ESTIMATE_BYTES = 350;  // request line + headers + response โดยประมาณ
static const int UNREADABLE_DISCARD_AFTER = 3;      // อ่านหัวคิวไม่ได้ติดกันกี่รอบ ถึงยอมทิ้ง (กัน error ชั่วคราว)

static void *bigAlloc(size_t n) {
  void *p = psramFound() ? ps_malloc(n) : nullptr;  // ชุดใหญ่ไว้ใน PSRAM 8 MB
  return p ? p : malloc(n);
}

// ข้อความใส่ในสตริง JSON: ตัวควบคุม (\r \n ...) -> ช่องว่าง, " -> ', \ -> / แล้วตัดที่ maxLen
// (error body ของ server / proxy มีหลายบรรทัดได้ — ใส่ดิบๆ แล้ว /api/uplink เป็น JSON ที่อ่านไม่ได้)
static String jsonText(const char *s, size_t maxLen) {
  String o;
  for (const char *p = s; p && *p && o.length() < maxLen; p++) {
    char c = *p;
    if ((uint8_t)c < 0x20 || c == 0x7f) c = ' ';
    else if (c == '"') c = '\'';
    else if (c == '\\') c = '/';
    o += c;
  }
  return o;
}

bool Uplink::begin(Sim7600 &modem, TrackQueue &queue, const char *fwVersion) {
  modem_ = &modem;
  queue_ = &queue;
  fw_ = fwVersion;
  batches_ = (TrackBatch *)bigAlloc(sizeof(TrackBatch) * MAX_BATCHES);
  body_ = (char *)bigAlloc(MAX_BODY);
  pending_ = queue.count() > 0;  // ของค้างจากก่อนรีบูต
  return batches_ && body_;
}

void Uplink::configure(const String &url, const String &key, const String &imei) {
  url_ = url;
  key_ = key;
  imei_ = imei;
  authBlocked_ = false;  // ใส่ key ใหม่ -> ลองใหม่ทันที
  nextAttemptMs_ = 0;
  backoffMs_ = 0;
}

void Uplink::scheduleRetry(uint32_t now) {
  backoffMs_ = backoffMs_ == 0 ? RETRY_MIN_MS : (backoffMs_ * 2 > RETRY_MAX_MS ? RETRY_MAX_MS : backoffMs_ * 2);
  nextAttemptMs_ = now + backoffMs_;
}

void Uplink::tick(bool canSend, UplinkStatus (*makeStatus)()) {
  if (!batches_ || !body_) return;
  if (!pending_ && queue_->count() == 0) return;
  uint32_t now = millis();
  if (nextAttemptMs_ && (int32_t)(now - nextAttemptMs_) < 0) return;
  if (!configured()) {
    lastError_ = imei_.length() != 15 ? "no IMEI yet" : "not configured (set key on /settings)";
    return;  // คิวยังเก็บต่อ — ใส่ key แล้วค่อยส่ง
  }
  if (!canSend) return;
  send(makeStatus());
}

int Uplink::buildBody(const UplinkStatus &st, int batches) {
  char vbat[12], vbatMin[12], rsrp[12];
  if (st.vbat > 0) snprintf(vbat, sizeof(vbat), "%.3f", st.vbat); else strcpy(vbat, "null");
  if (st.vbatMin > 0) snprintf(vbatMin, sizeof(vbatMin), "%.3f", st.vbatMin); else strcpy(vbatMin, "null");
  if (st.rsrp != 0) snprintf(rsrp, sizeof(rsrp), "%d", st.rsrp); else strcpy(rsrp, "null");

  int used = snprintf(
      body_, MAX_BODY,
      "{\"v\":1,\"fw\":\"%s\",\"status\":{\"vbat\":%s,\"vbatMin\":%s,\"gps\":%d,\"net\":%d,\"rsrp\":%s,"
      "\"modemDrops\":%d,\"backlog\":%lu,\"droppedBatches\":%lu,\"mode\":\"%s\",\"uptimeS\":%lu,"
      "\"bootReason\":\"%s\"},\"batches\":[",
      jsonText(fw_, 60).c_str(), vbat, vbatMin, st.gpsGrade, st.netGrade, rsrp, st.modemDrops,
      (unsigned long)queue_->count(), (unsigned long)queue_->droppedBatches(), trackModeName(st.mode),
      (unsigned long)st.uptimeS, jsonText(st.bootReason, 60).c_str());
  if (used < 0 || (size_t)used >= MAX_BODY) return -1;

  int included = 0;
  for (int i = 0; i < batches; i++) {
    size_t room = MAX_BODY - (size_t)used - 3;  // เผื่อ "]}" + \0
    if (i) {
      if (room < 2) break;
      body_[used++] = ',';
      room--;
    }
    int n = appendBatchJson(body_ + used, room, batches_[i]);
    if (n < 0) {
      if (i) used--;  // เอาจุลภาคคืน
      break;
    }
    used += n;
    included++;
  }
  body_[used++] = ']';
  body_[used++] = '}';
  body_[used] = 0;
  return included == batches || batches == 0 ? used : -(included + 1);  // ติดลบ = ใส่ได้แค่ included ชุด
}

int Uplink::send(const UplinkStatus &st) {
  uint32_t now = millis();
  QueuePos after;
  int got = queue_->peek(batches_, MAX_BATCHES, after);
  if (got == 0 && queue_->count() > 0) {
    // หัวคิวอ่านไม่ได้ (เปิดไฟล์ไม่ได้ / record เสีย) — ห้าม POST "batches":[] เพราะ server ตอบ 200
    // แล้วรอบถัดไปก็อ่านไม่ได้อีก = ยิงทุก 1 วิไม่หยุด และจุดใหม่ค้างอยู่หลังชุดที่เสีย
    if (++unreadable_ < UNREADABLE_DISCARD_AFTER) {
      lastError_ = "queue: cannot read oldest batch from flash";
      scheduleRetry(now);
      Serial.printf("[uplink] %s - retry in %lus\n", lastError_.c_str(), (unsigned long)(backoffMs_ / 1000));
      return -1;
    }
    unreadable_ = 0;
    uint32_t lost = queue_->discardUnreadableHead();
    lastError_ = String("queue: unreadable data on flash, dropped ") + lost + " batch(es)";
    Serial.printf("[uplink] %s, backlog %lu\n", lastError_.c_str(), (unsigned long)queue_->count());
    backoffMs_ = 0;
    pending_ = queue_->count() > 0;
    nextAttemptMs_ = pending_ ? now + CATCHUP_GAP_MS : 0;
    return -1;
  }
  unreadable_ = 0;

  int len = buildBody(st, got);
  if (len < 0) {
    // body เต็มก่อนครบทุกชุด -> อ่านใหม่เท่าที่ใส่ได้ เพื่อให้ตำแหน่ง ack ตรงกับที่ส่งจริง
    int fit = -len - 1;
    if (fit <= 0) fit = 1;
    got = queue_->peek(batches_, fit, after);
    len = got > 0 ? buildBody(st, got) : -1;  // อ่านซ้ำไม่ได้ -> ไม่ส่งเปล่า
    if (len < 0) {
      lastError_ = "batch too large for body";
      scheduleRetry(now);
      return -1;
    }
  }

  String url = url_ + (url_.indexOf('?') >= 0 ? "&d=" : "?d=") + imei_;
  String errBody;
  lastAttemptMs_ = now;
  requests_++;
  int status = modem_->httpPost(url, String("Authorization: Bearer ") + key_, body_, (size_t)len,
                                HTTP_ACTION_TIMEOUT_MS, &errBody);
  bytesUp_ += (uint32_t)len + HEADER_ESTIMATE_BYTES;
  lastStatus_ = status;
  now = millis();

  int points = 0;
  for (int i = 0; i < got; i++) points += batches_[i].count;

  if (status == 200 || status == 400) {
    queue_->commit(after, got);
    if (status == 200) {
      batchesSent_ += got;
      pointsSent_ += points;
      lastOkMs_ = now;
      lastError_ = "";
      Serial.printf("[uplink] 200 - %d batch(es), %d point(s), %d B, backlog %lu\n", got, points, len,
                    (unsigned long)queue_->count());
    } else {
      batchesDropped400_ += got;
      lastError_ = String("400 ") + errBody;
      Serial.printf("[uplink] 400 - dropped %d batch(es): %s\n", got, errBody.c_str());
    }
    authBlocked_ = false;
    backoffMs_ = 0;
    pending_ = queue_->count() > 0;
    nextAttemptMs_ = pending_ ? now + CATCHUP_GAP_MS : 0;
    return status;
  }

  failures_++;
  if (status == 401 || status == 403) {
    authBlocked_ = true;
    lastError_ = String(status) + (status == 401 ? " wrong device key" : " device disabled");
    nextAttemptMs_ = now + AUTH_RETRY_MS;
    Serial.printf("[uplink] %s - keeping %lu batch(es), retry in 15 min\n", lastError_.c_str(),
                  (unsigned long)queue_->count());
    return status;
  }

  lastError_ = status < 0 ? String("AT: ") + modem_->lastFailure() : String(status) + " " + errBody;
  scheduleRetry(now);
  Serial.printf("[uplink] failed (%s) - retry in %lus, backlog %lu\n", lastError_.c_str(),
                (unsigned long)(backoffMs_ / 1000), (unsigned long)queue_->count());
  return status;
}

static String maskKey(const String &k) {
  if (k.length() == 0) return "";
  return String("****") + (k.length() > 4 ? k.substring(k.length() - 4) : String(""));
}

String Uplink::json() const {
  uint32_t now = millis();
  String err = jsonText(lastError_.c_str(), 240);
  String o = "{";
  o += "\"configured\":" + String(configured() ? "true" : "false");
  o += ",\"imei\":\"" + jsonText(imei_.c_str(), 20) + "\"";
  o += ",\"url\":\"" + jsonText(url_.c_str(), 220) + "\"";  // /settings รับได้ถึง 200 ตัว
  o += ",\"key\":\"" + maskKey(key_) + "\"";
  o += ",\"authBlocked\":" + String(authBlocked_ ? "true" : "false");
  o += ",\"backlog\":" + String(queue_ ? queue_->count() : 0);
  o += ",\"queueBytes\":" + String(queue_ ? (unsigned long)queue_->bytes() : 0UL);
  o += ",\"droppedBatches\":" + String(queue_ ? queue_->droppedBatches() : 0);
  o += ",\"lastOkAgoSec\":" + (lastOkMs_ ? String((now - lastOkMs_) / 1000) : String("null"));
  o += ",\"lastAttemptAgoSec\":" + (lastAttemptMs_ ? String((now - lastAttemptMs_) / 1000) : String("null"));
  o += ",\"nextRetrySec\":" +
       (nextAttemptMs_ && (int32_t)(nextAttemptMs_ - now) > 0 ? String((nextAttemptMs_ - now) / 1000) : String("0"));
  o += ",\"lastStatus\":" + String(lastStatus_);
  o += ",\"lastError\":\"" + err + "\"";
  o += ",\"requests\":" + String(requests_);
  o += ",\"failures\":" + String(failures_);
  o += ",\"batchesSent\":" + String(batchesSent_);
  o += ",\"pointsSent\":" + String(pointsSent_);
  o += ",\"bytesUp\":" + String(bytesUp_);
  o += ",\"dropped400\":" + String(batchesDropped400_);
  o += "}";
  return o;
}

String Uplink::summary() const {
  uint32_t now = millis();
  String s = configured() ? String("configured") : String("NOT configured");
  s += ", backlog " + String(queue_ ? queue_->count() : 0);
  if (lastOkMs_) s += ", last ok " + String((now - lastOkMs_) / 1000) + "s ago";
  s += ", sent " + String(batchesSent_) + " batches / " + String(pointsSent_) + " pts / ~" + String(bytesUp_ / 1024) + " KB";
  if (queue_ && queue_->droppedBatches()) s += ", DROPPED " + String(queue_->droppedBatches());
  if (lastError_.length()) s += ", last error: " + lastError_;
  return s;
}
