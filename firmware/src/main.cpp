#include <Arduino.h>
#include <ArduinoJson.h>
#include <BLEDevice.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Update.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_ota_ops.h>
#include <esp_timer.h>
#include <mbedtls/md.h>
#include <sys/time.h>
#include "config.h"
#include "frame.h"

struct Sample {
  uint64_t seq, uptime, unixTime;
  uint8_t raw[20];
  bool command;
};
Preferences preferences;
Sample *queueBuffer;
size_t capacity = 8192, head = 0, count = 0;
uint64_t sequence = 0, dropped = 0;
SemaphoreHandle_t queueMutex;
String bootId, scaleAddress, serialLine;
BLEClient *client;
BLERemoteCharacteristic *cmdChar = nullptr;
AutoStopTracker autoStop;
uint32_t lastScan = 0, lastUpload = 0, lastWifi = 0, lastOtaCheck = 0, retryMs = 1000;
bool configured = false, otaFirstCheckDone = false, otaMarkedValid = false;
static const uint32_t OTA_FIRST_DELAY_MS = 25000;
static const uint32_t OTA_INTERVAL_MS = 300000;

void receive(BLERemoteCharacteristic *ch, uint8_t *data, size_t length, bool) {
  if (!validFrame(data, length)) return;
  timeval now;
  gettimeofday(&now, nullptr);
  Sample s{};
  s.uptime = esp_timer_get_time() / 1000;
  s.unixTime = now.tv_sec >= 1704067200 ? uint64_t(now.tv_sec) * 1000 + now.tv_usec / 1000 : 0;
  memcpy(s.raw, data, 20);
  s.command = ch->getUUID().equals(BLEUUID(uint16_t(0xff12)));
  xSemaphoreTake(queueMutex, portMAX_DELAY);
  autoStop.onFrame(s.raw, 20, s.uptime);
  s.seq = sequence++;
  if (count < capacity) {
    queueBuffer[(head + count) % capacity] = s;
    count++;
  } else {
    // shortcut: RAM-only bounded backlog; add a durable flash spool for power-loss recovery.
    dropped++;
  }
  xSemaphoreGive(queueMutex);
}

void readProvisioning() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (serialLine.length() < 1024) serialLine += c;
      else serialLine = "!overflow";
      continue;
    }
    JsonDocument doc;
    auto error = deserializeJson(doc, serialLine);
    serialLine = "";
    if (error || doc["op"] != "configure" || !doc["ssid"].is<String>() ||
        !doc["password"].is<String>()) { Serial.println("CONFIG_INVALID"); continue; }
    String ssid = doc["ssid"], password = doc["password"];
    if (!ssid.length() || ssid.length() > 32 || password.length() > 63 ||
        (password.length() && password.length() < 8)) { Serial.println("CONFIG_INVALID"); continue; }
    // A single NVS value keeps the credentials update atomic.
    String saved;
    serializeJson(doc, saved);
    if (!preferences.putString("wifi", saved)) { Serial.println("CONFIG_SAVE_FAILED"); continue; }
    Serial.println("CONFIG_SAVED");
    Serial.flush();
    delay(200);
    ESP.restart();
  }
}

void connectScale() {
  auto scan = BLEDevice::getScan();
  scan->setActiveScan(true);
  BLEScanResults results = scan->start(4, false);
  int selected = -1, matches = 0;
  for (int i = 0; i < results.getCount(); i++) {
    auto device = results.getDevice(i);
    String address = device.getAddress().toString().c_str();
    String name = device.getName().c_str();
    name.replace(' ', '_');
    bool match = scaleAddress.length() ? address == scaleAddress : name.startsWith("BOOKOO_SC_U");
    if (match) { selected = i; matches++; }
  }
  if (matches == 1) {
    auto device = results.getDevice(selected);
    if (client->connect(&device)) {
      auto service = client->getService(BLEUUID(uint16_t(0x0ffe)));
      auto weight = service ? service->getCharacteristic(BLEUUID(uint16_t(0xff11))) : nullptr;
      if (weight && weight->canNotify()) {
        scaleAddress = device.getAddress().toString().c_str();
        if (!preferences.putString("scale", scaleAddress)) {
          Serial.println("BIND_SAVE_FAILED"); client->disconnect(); scan->clearResults(); return;
        }
        weight->registerForNotify(receive);
        cmdChar = nullptr;
        xSemaphoreTake(queueMutex, portMAX_DELAY);
        autoStop.reset();
        xSemaphoreGive(queueMutex);
        auto command = service->getCharacteristic(BLEUUID(uint16_t(0xff12)));
        if (command) {
          if (command->canNotify()) command->registerForNotify(receive);
          if (command->canWrite() || command->canWriteNoResponse()) cmdChar = command;
        }
        Serial.printf("SCALE_CONNECTED %s cmd_write=%d\n", scaleAddress.c_str(), cmdChar ? 1 : 0);
      } else client->disconnect();
    }
  } else if (matches > 1) Serial.println("MULTIPLE_SCALES: turn off other scales before binding");
  scan->clearResults();
}

void uploadSamples() {
  if (WiFi.status() != WL_CONNECTED || time(nullptr) < 1704067200) return;
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["boot_id"] = bootId;
  doc["scale_address"] = scaleAddress;
  auto samples = doc["samples"].to<JsonArray>();
  // Keep the upload snapshot off the 8 KB loop stack used by TLS.
  static Sample batch[50];
  xSemaphoreTake(queueMutex, portMAX_DELAY);
  size_t n = min(count, size_t(50));
  for (size_t i = 0; i < n; i++) batch[i] = queueBuffer[(head + i) % capacity];
  doc["dropped"] = dropped;
  xSemaphoreGive(queueMutex);
  if (!n) return;
  for (size_t i = 0; i < n; i++) {
    auto s = samples.add<JsonObject>();
    s["seq"] = batch[i].seq;
    s["uptime_ms"] = batch[i].uptime;
    if (batch[i].unixTime) s["unix_ms"] = batch[i].unixTime;
    else s["unix_ms"] = nullptr;
    s["characteristic"] = batch[i].command ? "ff12" : "ff11";
    char raw[41];
    for (size_t j = 0; j < 20; j++) snprintf(raw + j * 2, 3, "%02x", batch[i].raw[j]);
    s["raw"] = raw;
  }
  String body;
  serializeJson(doc, body);
  WiFiClientSecure tls;
  tls.setCACert(ROOT_CA);
  tls.setHandshakeTimeout(10);
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(5000);
  if (!http.begin(tls, INGEST_URL)) return;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + INGEST_TOKEN);
  http.addHeader("X-Firmware-Version", FIRMWARE_VERSION);
  int status = http.POST(body);
  bool accepted = false;
  if (status == 200) {
    JsonDocument ack;
    if (!deserializeJson(ack, http.getString())) {
      accepted = ack["boot_id"].is<String>() && ack["boot_id"].as<String>() == bootId &&
                 ack["last_seq"].is<uint64_t>() && ack["last_seq"].as<uint64_t>() == batch[n - 1].seq &&
                 ack["accepted"].is<size_t>() && ack["accepted"].as<size_t>() == n;
    }
  }
  http.end();
  if (accepted) {
    xSemaphoreTake(queueMutex, portMAX_DELAY);
    head = (head + n) % capacity;
    count -= n;
    size_t pending = count;
    xSemaphoreGive(queueMutex);
    retryMs = pending ? 50 : 1000;
    Serial.printf("SAVED %u pending=%u\n", unsigned(n), unsigned(pending));
  } else {
    retryMs = min(max(retryMs, uint32_t(1000)) * 2, uint32_t(30000));
    Serial.printf("UPLOAD_RETRY status=%d\n", status);
  }
}

void checkAndApplyOta() {
  if (WiFi.status() != WL_CONNECTED || time(nullptr) < 1704067200) return;
  uint64_t upMs = esp_timer_get_time() / 1000;
  xSemaphoreTake(queueMutex, portMAX_DELAY);
  bool idle = (count == 0) && !autoStop.isBrewActive(upMs);
  xSemaphoreGive(queueMutex);
  if (!idle) return;

  const esp_partition_t *nextPart = esp_ota_get_next_update_partition(nullptr);
  if (!nextPart || nextPart->size == 0) return;

  char manifestUrl[256], binaryUrl[256];
  if (!deriveOtaUrl(INGEST_URL, "/v1/firmware/manifest", manifestUrl, sizeof(manifestUrl)) ||
      !deriveOtaUrl(INGEST_URL, "/v1/firmware/binary", binaryUrl, sizeof(binaryUrl))) {
    return;
  }

  WiFiClientSecure tls;
  tls.setCACert(ROOT_CA);
  tls.setHandshakeTimeout(10);
  HTTPClient http;
  http.useHTTP10(true);
  http.setConnectTimeout(5000);
  http.setTimeout(8000);
  if (!http.begin(tls, manifestUrl)) return;
  http.addHeader("Authorization", String("Bearer ") + INGEST_TOKEN);
  http.addHeader("X-Firmware-Version", FIRMWARE_VERSION);
  int status = http.GET();
  String body = (status == 200) ? http.getString() : "";
  http.end();
  if (status != 200 || !body.length()) return;

  JsonDocument mf;
  if (deserializeJson(mf, body)) return;
  String remoteVer = mf["version"] | "";
  String expectedSha = mf["sha256"] | "";
  expectedSha.toLowerCase();
  uint32_t fwSize = mf["size"] | 0;
  if (!shouldApplyOta(FIRMWARE_VERSION, remoteVer.c_str(), expectedSha.c_str(), fwSize, nextPart->size)) return;

  Serial.printf("OTA_START from=%s to=%s size=%lu\n", FIRMWARE_VERSION, remoteVer.c_str(), (unsigned long)fwSize);
  if (client->isConnected()) {
    cmdChar = nullptr;
    client->disconnect();
  }

  WiFiClientSecure dlTls;
  dlTls.setCACert(ROOT_CA);
  dlTls.setHandshakeTimeout(10);
  HTTPClient dl;
  dl.useHTTP10(true);
  dl.setConnectTimeout(8000);
  dl.setTimeout(20000);
  if (!dl.begin(dlTls, binaryUrl)) { Serial.println("OTA_BEGIN_HTTP_FAIL"); return; }
  dl.addHeader("Authorization", String("Bearer ") + INGEST_TOKEN);
  dl.addHeader("X-Firmware-Version", FIRMWARE_VERSION);
  int dlStatus = dl.GET();
  if (dlStatus != 200) {
    Serial.printf("OTA_HTTP_FAIL status=%d\n", dlStatus);
    dl.end();
    return;
  }
  if (!Update.begin(fwSize, U_FLASH)) {
    Serial.printf("OTA_UPDATE_BEGIN_FAIL err=%u\n", unsigned(Update.getError()));
    dl.end();
    return;
  }

  mbedtls_md_context_t mdCtx;
  mbedtls_md_init(&mdCtx);
  const mbedtls_md_info_t *mdInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!mdInfo || mbedtls_md_setup(&mdCtx, mdInfo, 0) != 0 || mbedtls_md_starts(&mdCtx) != 0) {
    mbedtls_md_free(&mdCtx);
    Update.abort();
    dl.end();
    return;
  }

  WiFiClient *stream = dl.getStreamPtr();
  stream->setTimeout(15000);
  static uint8_t buf[2048];
  uint32_t written = 0;
  bool ok = true;
  while (written < fwSize) {
    size_t toRead = min(sizeof(buf), size_t(fwSize - written));
    size_t n = stream->readBytes(buf, toRead);
    if (n == 0) {
      ok = false;
      break;
    }
    if (Update.write(buf, n) != n) {
      ok = false;
      break;
    }
    mbedtls_md_update(&mdCtx, buf, n);
    written += uint32_t(n);
    yield();
  }
  dl.end();

  uint8_t digest[32];
  mbedtls_md_finish(&mdCtx, digest);
  mbedtls_md_free(&mdCtx);
  char hexSha[65];
  for (int i = 0; i < 32; i++) snprintf(hexSha + i * 2, 3, "%02x", digest[i]);
  hexSha[64] = '\0';

  if (!ok || written != fwSize || expectedSha != String(hexSha)) {
    Serial.printf("OTA_VERIFY_FAIL ok=%d written=%lu/%lu sha=%s\n", ok ? 1 : 0,
                  (unsigned long)written, (unsigned long)fwSize, hexSha);
    Update.abort();
    return;
  }
  if (!Update.end(true)) {
    Serial.printf("OTA_END_FAIL err=%u\n", unsigned(Update.getError()));
    Update.abort();
    return;
  }
  Serial.printf("OTA_APPLIED version=%s restarting\n", remoteVer.c_str());
  Serial.flush();
  delay(200);
  ESP.restart();
}

void setup() {
  Serial.begin(115200);
  preferences.begin("bookoo", false);
  queueMutex = xSemaphoreCreateMutex();
  queueBuffer = static_cast<Sample *>(ps_malloc(capacity * sizeof(Sample)));
  if (!queueBuffer) {
    capacity = 512;
    queueBuffer = static_cast<Sample *>(malloc(capacity * sizeof(Sample)));
  }
  if (!queueMutex || !queueBuffer) { Serial.println("BUFFER_INIT_FAILED"); while (true) delay(1000); }
  char id[33];
  snprintf(id, sizeof(id), "%08lx%08lx%08lx%08lx", (unsigned long)esp_random(),
           (unsigned long)esp_random(), (unsigned long)esp_random(), (unsigned long)esp_random());
  bootId = id;
  scaleAddress = preferences.getString("scale", "");
  BLEDevice::init("BOOKOO-Bridge");
  client = BLEDevice::createClient();
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t) {
    Serial.printf("WIFI_CONNECTED ip=%s\n", WiFi.localIP().toString().c_str());
  }, ARDUINO_EVENT_WIFI_STA_GOT_IP);
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t info) {
    Serial.printf("WIFI_DISCONNECTED reason=%u\n", info.wifi_sta_disconnected.reason);
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  JsonDocument saved;
  deserializeJson(saved, preferences.getString("wifi", "{}"));
  String ssid = saved["ssid"] | "";
  String password = saved["password"] | "";
  configured = ssid.length() && String(INGEST_URL).startsWith("https://") && strlen(INGEST_TOKEN) >= 32 && strlen(ROOT_CA);
  if (configured) {
    WiFi.begin(ssid.c_str(), password.c_str());
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com", "ntp.aliyun.com");
  }
  Serial.printf("BOOKOO_READY ver=%s configured=%d capacity=%u\n", FIRMWARE_VERSION, configured, unsigned(capacity));
}

void loop() {
  readProvisioning();
  if (!configured) { delay(20); return; }
  uint32_t now = millis();
  if (WiFi.status() == WL_CONNECTED && time(nullptr) >= 1704067200 && now >= 20000 && !otaMarkedValid) {
    esp_ota_mark_app_valid_cancel_rollback();
    otaMarkedValid = true;
  }
  if (WiFi.status() != WL_CONNECTED && now - lastWifi > 15000) {
    lastWifi = now;
    WiFi.reconnect();
  }
  if (!client->isConnected()) {
    if (cmdChar) {
      cmdChar = nullptr;
      xSemaphoreTake(queueMutex, portMAX_DELAY);
      autoStop.reset();
      xSemaphoreGive(queueMutex);
    }
    if (now - lastScan > 5000) {
      lastScan = now;
      connectScale();
    }
  } else if (cmdChar) {
    bool sendStop = false;
    uint8_t attempt = 0;
    uint32_t tMs = 0;
    int32_t pCg = 0, wCg = 0;
    uint64_t upMs = esp_timer_get_time() / 1000;
    xSemaphoreTake(queueMutex, portMAX_DELAY);
    if (autoStop.pollStopDue(upMs)) {
      sendStop = true;
      attempt = autoStop.stopAttempts;
      tMs = autoStop.prevTimerMs;
      pCg = autoStop.peakCg;
      wCg = autoStop.lastWeightCg;
    }
    xSemaphoreGive(queueMutex);
    if (sendStop) {
      uint8_t cmd[sizeof(BOOKOO_STOP_TIMER_CMD)];
      memcpy(cmd, BOOKOO_STOP_TIMER_CMD, sizeof(cmd));
      bool withResp = !cmdChar->canWriteNoResponse();
      cmdChar->writeValue(cmd, sizeof(cmd), withResp);
      Serial.printf("AUTO_STOP_SENT attempt=%u timer_ms=%lu peak_cg=%ld weight_cg=%ld\n",
                    unsigned(attempt), (unsigned long)tMs, (long)pCg, (long)wCg);
    }
  }
  if (uint32_t(millis() - lastUpload) >= retryMs) {
    uploadSamples();
    lastUpload = millis();
  }
  uint32_t otaWait = otaFirstCheckDone ? OTA_INTERVAL_MS : OTA_FIRST_DELAY_MS;
  if (WiFi.status() == WL_CONNECTED && time(nullptr) >= 1704067200 &&
      uint32_t(millis() - lastOtaCheck) >= otaWait) {
    lastOtaCheck = millis();
    otaFirstCheckDone = true;
    checkAndApplyOta();
  }
  delay(10);
}
