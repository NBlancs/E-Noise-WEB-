/*
 * Project E-Noise - ESP32 sensor node firmware
 * ---------------------------------------------
 * One node per table. Each node:
 *   1. Samples the MAX4466 microphone continuously (no blocking
 *      sampling window) and once per second publishes the RMS level of the
 *      last second as an estimated dB value.
 *   2. Publishes that reading over MQTT (TLS, broker certificate checked).
 *   3. Drives the 5 green / 3 yellow / 2 red LEDs from either a backend
 *      count command or the locally applied LED configuration. The backend
 *      authorizes the critical bulb through the existing LED topic.
 *   4. Publishes a retained {"online":true} status and sets {"online":false}
 *      as its MQTT Last Will, so the dashboard sees power/Wi-Fi loss.
 *      The ordinary LEDs blank after 30 s without an MQTT connection or
 *      backend heartbeat. The critical bulb stops on a detected disconnect.
 *      After reconnecting, a fresh command enables the local bar again.
 *   5. When the backend asks (only while the table is already loud), records
 *      two seconds of audio from the shared ADC stream. The network task sends
 *      the RAM-only WAV on the authenticated MQTT connection for classification.
 *
 * Setup:
 *   - Copy secrets.example.h to secrets.h and fill in Wi-Fi, broker details
 *     and the broker's root CA certificate (MQTT_CA_CERT).
 *   - Board: "ESP32 Dev Module" (ESP32-WROOM-32 / DevKitV1).
 *   - Libraries: PubSubClient (Nick O'Leary) 2.8, ArduinoJson (Benoit Blanchon) 7.x.
 *   - Compile: arduino-cli compile --fqbn esp32:esp32:esp32 firmware/enoise_node
 *
 * Wiring:
 *   MAX4466 OUT -> GPIO34 (ADC1 channel 6, input-only). ADC1 is required:
 *                  ADC2 pins (GPIO 0, 2, 4, 12-15, 25-27) cannot be read
 *                  while Wi-Fi is on.
 *   MAX4466 VCC -> 3V3, GND -> common GND. Set the gain trimmer manually
 *   and keep it fixed during testing and the demo. See docs/CALIBRATION.md.
 *   11 LEDs, each through a 220-330 ohm resistor to GND, anodes to:
 *     Green:    GPIO 4, 5, 18, 19, 21
 *     Yellow:   GPIO 22, 23, 32
 *     Red:      GPIO 25, 26
 *     Critical: GPIO 27 (blinks locally while the backend says "critical")
 *
 * Calibration mode (docs/CALIBRATION.md): type "cal" + Enter in the Serial
 * Monitor (115200 baud) to switch it on/off, or build with
 * -DCALIBRATION_MODE=1. It prints the uncorrected level once per second and
 * publishes NO telemetry, so playing test tones creates no events. The broker
 * connection can stay up while the dashboard marks the readings stale.
 *
 * Wi-Fi, TLS and MQTT run in a separate network task. Each
 * reconnect attempt is spaced out with a growing delay (2 s, 4 s, 8 s ...
 * up to 60 s). The LED authorization and offline failsafe still apply. The
 * clock (needed to check the broker's TLS certificate) comes from three NTP
 * servers, asked again every 30 s until one answers. A hardware watchdog
 * restarts the node if loop() is stuck for 30 s.
 *
 * Build with -DENOISE_LATENCY=1 to log the baseline timings over Serial.
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <time.h>
#include <math.h>
#include <inttypes.h>
#include <atomic>
#include <esp_adc/adc_continuous.h>
#include <esp_adc/adc_cali_scheme.h>
#include <esp_timer.h>
#include "audio_capture.h"
#include "led_bar.h"
#include "level_measurement.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "secrets.h is missing: copy secrets.example.h to secrets.h and fill in your Wi-Fi and broker details."
#endif

// Sent in every reading ("fw") and shown on the table page. Bump it for every
// build you flash, and flash the same version to every node.
#define FIRMWARE_VERSION "1.7.0"

#ifndef CALIBRATION_MODE
#define CALIBRATION_MODE 0
#endif

#ifndef ENOISE_AUDIO_CAPTURE
#define ENOISE_AUDIO_CAPTURE 1
#endif

#ifndef ENOISE_LATENCY
#define ENOISE_LATENCY 0
#endif

#ifndef MQTT_CA_CERT
#error "MQTT_CA_CERT is missing from secrets.h: paste the broker's root CA certificate (PEM). See secrets.example.h."
#endif

// ---------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------
const unsigned long TELEMETRY_INTERVAL_MS = 1000;   // one reading per second
const unsigned long RETRY_MIN_MS = 2000;            // first reconnect delay
const unsigned long RETRY_MAX_MS = 60000;           // longest reconnect delay
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 15000; // give WiFi.begin this long before retrying
constexpr int32_t MQTT_IO_TIMEOUT_MS = 2000;
const long LED_COMMAND_MAX_AGE_S = 15;              // ignore LED commands older than this (by their "ts")
const unsigned long NTP_RETRY_MS = 30000;           // ask the NTP servers again while the clock isn't set
const uint32_t WATCHDOG_TIMEOUT_MS = 30000;         // restart if the monitoring loop is stuck

// ---------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------
const int MIC_PIN = 34;
// ADC1 = GPIO 32-39 on the classic ESP32. ADC2 shares hardware with Wi-Fi.
static_assert(MIC_PIN >= 32 && MIC_PIN <= 39, "MIC_PIN must be an ADC1 pin (GPIO32-39): ADC2 cannot be read while Wi-Fi is on.");
// GPIO5 is a boot strapping pin; an LED load on it is fine at boot.
const int GREEN_PINS[5] = {4, 5, 18, 19, 21};
const int YELLOW_PINS[3] = {22, 23, 32};
const int RED_PINS[2] = {25, 26};
const int CRITICAL_PIN = 27;

// ---------------------------------------------------------------------
// Sound level: RMS over the whole second, AC part only
// ---------------------------------------------------------------------
// Calibrated ADC1 mV at 4 kHz, from DMA or the nonblocking oneshot fallback.
// level_measurement.h defines the
// 150 Hz high-pass, DC removal, RMS, and provisional dB (est.) conversion.
#ifndef ENOISE_LEVEL_DIAGNOSTICS
#define ENOISE_LEVEL_DIAGNOSTICS 0
#endif

// ---------------------------------------------------------------------
// State
// ---------------------------------------------------------------------
WiFiClientSecure tlsClient;
PubSubClient mqtt(tlsClient);

// Only the network task touches MQTT/TLS. The monitoring loop owns the ADC,
// LEDs, and NVS. All cross-task messages are bounded and session-tagged.
constexpr size_t MQTT_BUFFER_BYTES = 512;
enum class BrokerCommandType : uint8_t { Led, Config, AudioRequest };
struct BrokerCommand {
  BrokerCommandType type;
  uint32_t session;
  uint32_t receivedAt;
  unsigned int length;
  byte payload[MQTT_BUFFER_BYTES];
};
struct BrokerReading {
  uint32_t session;
  uint32_t seq;
  uint32_t generatedAt;
  char payload[144];
};
struct BrokerConfigAck {
  uint32_t session;
  uint32_t version;
};
struct CapturedAudio;
QueueHandle_t brokerCommands = nullptr, brokerReadings = nullptr, brokerAcks = nullptr;
#if ENOISE_AUDIO_CAPTURE
QueueHandle_t brokerAudio = nullptr;
#endif
std::atomic<uint32_t> brokerSession{0}; // odd = connected, even = disconnected
uint32_t monitoringSession = 0;
bool brokerCommandOverflow = false;

// Topic names, built once in setup() (fixed buffers, no heap use later).
static_assert(sizeof(NODE_ID) <= 101, "NODE_ID must fit the configured ID and topic buffers.");
char telemetryTopic[128], statusTopic[128], ledTopic[128], audioRequestTopic[128], audioTopic[128];
char configTopic[128], configAckTopic[128];

unsigned long wifiNextAttemptAt = 0;
unsigned long wifiRetryDelay = RETRY_MIN_MS;
unsigned long mqttNextAttemptAt = 0;
unsigned long mqttRetryDelay = RETRY_MIN_MS;

bool ledCritical = false;
bool blinkOn = false;
unsigned long lastBlinkToggle = 0;
unsigned long lastTelemetryAt = 0;
LedBarConfig ledConfig;
LedLink ledLink;
bool ledsBlanked = true;
bool backendControlsLedBar = false;
bool haveLatestReading = false;
double latestRawDb = 0;
std::atomic<bool> calibrationMode{CALIBRATION_MODE != 0};
uint32_t telemetrySequence = 0;
char telemetryBootId[9];

#if ENOISE_LATENCY
struct PendingTelemetry {
  uint32_t seq;
  uint32_t publishedAt;
};
constexpr size_t LATENCY_PENDING_COUNT = 32;
constexpr uint32_t LATENCY_MAX_AGE_MS = 60000;
PendingTelemetry pendingTelemetry[LATENCY_PENDING_COUNT] = {};
portMUX_TYPE latencyMux = portMUX_INITIALIZER_UNLOCKED;
#endif

LevelHighPass levelFilter;
LevelWindow levelWindow;
uint32_t levelWindowStartedUs = 0;
uint32_t lastLevelSampleUs = 0;

void setup() {
  Serial.setTxBufferSize(1024);
  Serial.begin(115200);

  snprintf(telemetryTopic, sizeof(telemetryTopic), "enoise/%s/telemetry", NODE_ID);
  snprintf(statusTopic, sizeof(statusTopic), "enoise/%s/status", NODE_ID);
  snprintf(ledTopic, sizeof(ledTopic), "enoise/%s/led", NODE_ID);
  snprintf(audioRequestTopic, sizeof(audioRequestTopic), "enoise/%s/audio-request", NODE_ID);
  snprintf(audioTopic, sizeof(audioTopic), "enoise/%s/audio", NODE_ID);
  snprintf(configTopic, sizeof(configTopic), "enoise/%s/config", NODE_ID);
  snprintf(configAckTopic, sizeof(configAckTopic), "enoise/%s/config-ack", NODE_ID);

  Serial.printf("[boot] E-Noise node %s, firmware %s%s\n", NODE_ID, FIRMWARE_VERSION, calibrationMode ? " (calibration mode)" : "");
  setupLedPins();
  allLedsOff();
  loadLedConfig();
  setupMicrophone();
  ledLink.disconnectedAt = millis();
  setupWatchdog();

  snprintf(telemetryBootId, sizeof(telemetryBootId), "%08" PRIx32, esp_random());
  brokerCommands = xQueueCreate(8, sizeof(BrokerCommand));
  brokerReadings = xQueueCreate(1, sizeof(BrokerReading));
  brokerAcks = xQueueCreate(1, sizeof(BrokerConfigAck));
#if ENOISE_AUDIO_CAPTURE
  brokerAudio = xQueueCreate(1, sizeof(CapturedAudio*));
  if (!brokerAudio) Serial.println("[audio] Upload queue unavailable.");
#endif
  if (!brokerCommands || !brokerReadings || !brokerAcks ||
      xTaskCreatePinnedToCore(runBroker, "enoise-mqtt", 6144, nullptr, 2, nullptr, 0) != pdPASS) {
    Serial.println("[mqtt] Network task unavailable; monitoring continues with offline LED failsafe.");
  }
  resetLevelWindow();
  lastTelemetryAt = millis();
}

void loop() {
  esp_task_wdt_reset();
  serviceMicrophone();
  handleSerialCommands();
  syncBrokerSession();
  processBrokerCommands();
  updateLedFailsafe();
  updateCriticalBlink();

  const uint32_t now = millis();
  if (now - lastTelemetryAt >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryAt = now;
    float db;
    if (finishLevelWindow(&db) && !calibrationMode) publishTelemetry(db, millis());
  }
}

// ---------------------------------------------------------------------
// Wi-Fi and MQTT (network task only)
// ---------------------------------------------------------------------
unsigned long nextDelay(unsigned long current) {
  unsigned long next = current * 2;
  return next > RETRY_MAX_MS ? RETRY_MAX_MS : next;
}

void maintainWifi() {
  static bool clockRequested = false;
  static unsigned long clockRequestedAt = 0;
  if (WiFi.status() == WL_CONNECTED) {
    wifiRetryDelay = RETRY_MIN_MS;
    // Certificate checking needs a roughly correct clock (SNTP, non-blocking).
    // Three servers; if none has answered after 30 s, start SNTP again. A
    // network that blocks NTP (UDP 123) keeps the node offline: use a phone
    // hotspot (DEFENSE_CHECKLIST.md).
    if (!clockRequested || (!clockIsSet() && millis() - clockRequestedAt >= NTP_RETRY_MS)) {
      if (clockRequested) Serial.println("[ntp] No time from the NTP servers yet; asking again.");
      configTime(0, 0, "pool.ntp.org", "time.google.com", "time.cloudflare.com");
      clockRequested = true;
      clockRequestedAt = millis();
    }
    return;
  }
  clockRequested = false;
  unsigned long now = millis();
  if ((long)(now - wifiNextAttemptAt) < 0) return; // still waiting before the next try

  Serial.printf("[wifi] Connecting to %s (next retry in %lu s)...\n", WIFI_SSID, (WIFI_CONNECT_TIMEOUT_MS + wifiRetryDelay) / 1000);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  // Give this attempt time to finish, then back off further if it didn't.
  wifiNextAttemptAt = now + WIFI_CONNECT_TIMEOUT_MS + wifiRetryDelay;
  wifiRetryDelay = nextDelay(wifiRetryDelay);
}

bool clockIsSet() {
  return time(nullptr) > 1700000000; // after 2023-11: NTP has answered
}

void maintainMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  unsigned long now = millis();
  if ((long)(now - mqttNextAttemptAt) < 0) return;
  if (!clockIsSet()) return; // TLS certificate dates can't be checked yet

  char clientId[48];
  snprintf(clientId, sizeof(clientId), "enoise-%s-%04lx", NODE_ID, (unsigned long)(esp_random() & 0xffff));
  Serial.printf("[mqtt] Connecting as %s...\n", clientId);

  // Last Will: if the node disappears without saying goodbye, the broker
  // publishes this (retained) for us.
  const char* offlinePayload = "{\"online\":false}";
  // Pass the timeout to the secure client itself. Its connect(host, port)
  // overload otherwise uses the default TLS socket timeout of 30 seconds.
  const bool tlsConnected = tlsClient.connect(MQTT_HOST, MQTT_PORT, MQTT_IO_TIMEOUT_MS);
  const bool ok = tlsConnected && mqtt.connect(clientId, MQTT_USERNAME, MQTT_PASSWORD, statusTopic, 1, true, offlinePayload);

  if (ok) {
    updateBrokerConnection(true);
    Serial.println("[mqtt] Connected. LEDs wait for a fresh command.");
    mqttRetryDelay = RETRY_MIN_MS;
    mqtt.subscribe(ledTopic, 1);
#if ENOISE_AUDIO_CAPTURE
    mqtt.subscribe(audioRequestTopic, 1);
#endif
    mqtt.subscribe(configTopic, 1);
    mqtt.publish(statusTopic, "{\"online\":true}", true);
  } else {
    if (tlsConnected) {
      Serial.printf("[mqtt] Failed, rc=%d. Retrying in %lu s.\n", mqtt.state(), mqttRetryDelay / 1000);
    } else {
      char errorMessage[96];
      Serial.printf("[mqtt] TLS failed, rc=%d. Retrying in %lu s.\n",
                    tlsClient.lastError(errorMessage, sizeof(errorMessage)), mqttRetryDelay / 1000);
    }
    tlsClient.stop();
    mqttNextAttemptAt = millis() + mqttRetryDelay;
    mqttRetryDelay = nextDelay(mqttRetryDelay);
  }
}

// ---------------------------------------------------------------------
// Sound level
// ---------------------------------------------------------------------
void resetLevelWindow() {
  levelWindow = {};
  levelWindowStartedUs = micros();
  lastLevelSampleUs = levelWindowStartedUs;
}

// One ADC sample if it is time for the next one. Never waits.
void sampleLevel() {
  const uint32_t nowUs = micros();
  const uint32_t dtUs = nowUs - lastLevelSampleUs;
  if (dtUs < LEVEL_SAMPLE_INTERVAL_US) return;
  lastLevelSampleUs = nowUs;
  // analogReadMilliVolts applies the chip's factory ADC calibration, so
  // the value is in real millivolts rather than raw counts.
  const uint32_t mv = analogReadMilliVolts(MIC_PIN);
  levelWindow.add(mv, levelFilter.filter(static_cast<float>(mv), dtUs));
}

// Closes the one-second window. Returns false (no reading) when too few
// samples were collected. Otherwise *dbOut is the estimated level.
bool finishLevelWindow(float* dbOut) {
  const LevelWindow completed = levelWindow;
  const uint32_t elapsedUs = static_cast<uint32_t>(micros()) - levelWindowStartedUs;
  resetLevelWindow();

  if (!completed.ready()) {
    Serial.printf("[level] Only %" PRIu32 " samples in %" PRIu32 " us (need %" PRIu32 "): reading skipped.\n",
                  completed.samples, elapsedUs, LEVEL_MIN_SAMPLES);
    return false;
  }

  const float rmsMv = completed.acRmsMv();
  *dbOut = rmsToDb(rmsMv);
  if (calibrationMode || ENOISE_LEVEL_DIAGNOSTICS) {
    Serial.printf("[%s] node=%s fw=%s raw_db=%.1f rms_mv=%.2f samples=%" PRIu32
                  " window_us=%" PRIu32 " min_mv=%" PRIu32 " max_mv=%" PRIu32
                  " low_samples=%" PRIu32 " high_samples=%" PRIu32 " possible_clipping=%u\n",
                  calibrationMode ? "cal" : "level", NODE_ID, FIRMWARE_VERSION, *dbOut, rmsMv,
                  completed.samples, elapsedUs, completed.minMv, completed.maxMv,
                  completed.lowSamples, completed.highSamples, static_cast<unsigned>(completed.possibleClipping()));
  }
  return true;
}

// Serial commands: "cal" (toggle), "cal on", "cal off". Read without waiting.
void handleSerialCommands() {
  static char line[16];
  static uint8_t len = 0;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (len < sizeof(line) - 1) line[len++] = c;
      continue;
    }
    line[len] = '\0';
    len = 0;
    if (strcmp(line, "cal") == 0) calibrationMode = !calibrationMode;
    else if (strcmp(line, "cal on") == 0) calibrationMode = true;
    else if (strcmp(line, "cal off") == 0) calibrationMode = false;
    else continue;
#if ENOISE_AUDIO_CAPTURE
    if (calibrationMode) discardAudio();
#endif
    Serial.printf("[cal] Calibration mode %s: telemetry is %s.\n", calibrationMode ? "ON" : "OFF", calibrationMode ? "NOT published" : "published again");
  }
}

// ---------------------------------------------------------------------
// Telemetry reports the raw estimate plus the version used for the local bar.
// No timestamp (no clock needed by the backend): it uses the arrival time.
// No classification: YAMNet runs on the server.
// ---------------------------------------------------------------------
void publishTelemetry(float dbLevel, uint32_t generatedAt) {
  if (++telemetrySequence == 0) ++telemetrySequence; // reserve zero for no sequence
  // Both sides use precisely the same unadjusted, one-decimal reading.
  char raw[12];
  snprintf(raw, sizeof(raw), "%.1f", dbLevel);
  latestRawDb = std::strtod(raw, nullptr);
  haveLatestReading = true;
#if ENOISE_LATENCY
  const uint32_t gpioStartedAt = micros();
  if (renderLatestReading()) {
    const uint32_t gpioUs = static_cast<uint32_t>(micros()) - gpioStartedAt;
    const uint32_t elapsedMs = static_cast<uint32_t>(millis()) - generatedAt;
    Serial.printf("[latency:esp32] {\"event\":\"local_led\",\"node_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%" PRIu32
                  ",\"generated_to_local_gpio_ms\":%" PRIu32 ",\"local_render_us\":%" PRIu32 "}\n",
                  NODE_ID, telemetryBootId, telemetrySequence, elapsedMs, gpioUs);
  }
#else
  renderLatestReading();
#endif
  if (!(monitoringSession & 1) || !brokerReadings) return;
  BrokerReading reading{};
  reading.session = monitoringSession;
  reading.seq = telemetrySequence;
  reading.generatedAt = generatedAt;
  snprintf(reading.payload, sizeof(reading.payload),
           "{\"db_level\":%s,\"fw\":\"%s\",\"seq\":%" PRIu32 ",\"boot_id\":\"%s\",\"config_version\":%" PRIu32 "}",
           raw, FIRMWARE_VERSION, telemetrySequence, telemetryBootId, ledConfig.version);
  // Never replay a backlog of stale readings when the network recovers.
  xQueueOverwrite(brokerReadings, &reading);
}

void loadLedConfig() {
  Preferences prefs;
  if (!prefs.begin("enoise-led", true)) return; // no saved revision yet
  StoredLedConfig saved;
  if (prefs.getBytesLength("config") == sizeof(saved) &&
      prefs.getBytes("config", &saved, sizeof(saved)) == sizeof(saved) && validStoredConfig(saved, NODE_ID)) {
    ledConfig = saved.config;
  }
  prefs.end();
}

void saveLedConfig() {
  Preferences prefs;
  StoredLedConfig saved{};
  snprintf(saved.nodeId, sizeof(saved.nodeId), "%s", NODE_ID);
  saved.config = ledConfig;
  if (prefs.begin("enoise-led", false)) {
    const size_t written = prefs.putBytes("config", &saved, sizeof(saved));
    prefs.end();
    if (written == sizeof(saved)) return;
  }
  Serial.println("[config] NVS write failed. Using the new configuration in RAM.");
}

void publishConfigAck() {
  if (!(monitoringSession & 1) || !brokerAcks) return;
  const BrokerConfigAck ack{monitoringSession, ledConfig.version};
  xQueueOverwrite(brokerAcks, &ack);
}

void receiveLedConfig(const JsonDocument& doc) {
  LedBarConfig candidate;
  if (!doc["config_version"].is<uint32_t>() ||
      !readConfigNumber(doc["warning_threshold"].as<const char*>(), candidate.warning) ||
      !readConfigNumber(doc["critical_threshold"].as<const char*>(), candidate.critical) ||
      !readConfigNumber(doc["calibration_gain"].as<const char*>(), candidate.gain) ||
      !readConfigNumber(doc["calibration_offset_db"].as<const char*>(), candidate.offset) ||
      !readConfigNumber(doc["green_floor"].as<const char*>(), candidate.greenFloor) ||
      !readConfigNumber(doc["red_step"].as<const char*>(), candidate.redStep)) {
    Serial.println("[config] Missing or invalid fields.");
    return;
  }
  candidate.version = doc["config_version"].as<uint32_t>();
  switch (decideConfig(ledConfig, candidate)) {
    case ConfigDecision::Apply:
      ledConfig = candidate;
      renderLatestReading();
      saveLedConfig();
      break;
    case ConfigDecision::Reject:
      Serial.println("[config] Ignoring invalid, outdated, or conflicting configuration.");
      break;
    case ConfigDecision::Unchanged:
      break;
  }
  publishConfigAck();
}

#if ENOISE_LATENCY
void logLedTiming(uint32_t seq, const char* bootId, uint32_t receivedAt, uint32_t updatedAt, uint32_t gpioUs) {
  if (seq == 0 || strcmp(bootId, telemetryBootId) != 0) return;
  portENTER_CRITICAL(&latencyMux);
  PendingTelemetry& pending = pendingTelemetry[seq % LATENCY_PENDING_COUNT];
  const uint32_t roundTripMs = receivedAt - pending.publishedAt;
  const bool valid = pending.seq == seq && roundTripMs <= LATENCY_MAX_AGE_MS;
  if (valid) pending.seq = 0; // a duplicate command can still operate the LEDs
  portEXIT_CRITICAL(&latencyMux);
  if (!valid) return;
  Serial.printf("[latency:esp32] {\"event\":\"led\",\"node_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%" PRIu32
                ",\"receive_ms\":%" PRIu32 ",\"gpio_done_ms\":%" PRIu32 ",\"round_trip_ms\":%" PRIu32
                ",\"receive_to_gpio_ms\":%" PRIu32 ",\"gpio_us\":%" PRIu32 "}\n",
                NODE_ID, telemetryBootId, seq, receivedAt, updatedAt, roundTripMs, updatedAt - receivedAt, gpioUs);
}
#endif

// ---------------------------------------------------------------------
// Messages from the backend
// ---------------------------------------------------------------------
void applyBrokerCommand(const BrokerCommand& command) {
  const bool isConfig = command.type == BrokerCommandType::Config;
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, command.payload, command.length);
  if (err) {
    Serial.printf("[mqtt] Bad config or LED payload: %s\n", err.c_str());
    return;
  }
#if ENOISE_AUDIO_CAPTURE
  if (command.type == BrokerCommandType::AudioRequest) {
    if (strcmp(doc["request"] | "", "capture") == 0) startRequestedAudio(command.receivedAt, command.session);
    return;
  }
#endif
  if (isConfig) {
    receiveLedConfig(doc);
    return;
  }
  if (!doc["critical"].is<bool>()) return;
  const bool hasLedCounts = doc["green"].is<int>() && doc["yellow"].is<int>() && doc["red"].is<int>();
  if (!hasLedCounts && (!doc["green"].isNull() || !doc["yellow"].isNull() || !doc["red"].isNull())) return;
  const char* commandBootId = doc["boot_id"].as<const char*>();
  if (commandBootId && strcmp(commandBootId, telemetryBootId) != 0) return;
  // An old command (e.g. a state the broker kept from before a reconnect)
  // is ignored: the LEDs wait for a fresh one. Commands without "ts" (backend
  // older than this firmware) are still accepted.
  long ts = doc["ts"] | 0L;
  if (ts > 0 && clockIsSet()) {
    long age = (long)time(nullptr) - ts;
    if (age > LED_COMMAND_MAX_AGE_S) {
      Serial.printf("[mqtt] Ignoring an LED command %ld s old.\n", age);
      return;
    }
  }

  const uint32_t now = millis();
  const bool wasAuthorized = ledLink.canDisplay(now);
  const bool modeChanged = backendControlsLedBar != hasLedCounts;
  backendControlsLedBar = hasLedCounts;
  ledLink.receiveCommand(now);
#if ENOISE_LATENCY
  const uint32_t gpioStartedAt = micros();
#endif
  setCriticalAuthorization(doc["critical"].as<bool>());
  if (backendControlsLedBar) {
    if (!calibrationMode) renderLedCounts({doc["green"].as<int>(), doc["yellow"].as<int>(), doc["red"].as<int>()});
  } else if (!wasAuthorized || modeChanged) {
    renderLatestReading();
  }
#if ENOISE_LATENCY
  const uint32_t gpioUs = static_cast<uint32_t>(micros()) - gpioStartedAt;
  logLedTiming(doc["seq"] | uint32_t{0}, doc["boot_id"] | "", command.receivedAt, millis(), gpioUs);
#endif
}

// ---------------------------------------------------------------------
// LEDs
// ---------------------------------------------------------------------
void setupLedPins() {
  for (int i = 0; i < 5; i++) pinMode(GREEN_PINS[i], OUTPUT);
  for (int i = 0; i < 3; i++) pinMode(YELLOW_PINS[i], OUTPUT);
  for (int i = 0; i < 2; i++) pinMode(RED_PINS[i], OUTPUT);
  pinMode(CRITICAL_PIN, OUTPUT);
}

void setLedRow(const int* pins, int count, int activeCount) {
  activeCount = constrain(activeCount, 0, count);
  for (int i = 0; i < count; i++) digitalWrite(pins[i], i < activeCount ? HIGH : LOW);
}

void renderLedCounts(LedCounts counts) {
  setLedRow(GREEN_PINS, 5, counts.green);
  setLedRow(YELLOW_PINS, 3, counts.yellow);
  setLedRow(RED_PINS, 2, counts.red);
  ledsBlanked = false;
}

bool renderLatestReading() {
  if (backendControlsLedBar || calibrationMode || ledConfig.version == 0 ||
      !haveLatestReading || !ledLink.canDisplay(millis())) return false;
  renderLedCounts(computeLedBar(adjustedLevel(latestRawDb, ledConfig), ledConfig));
  return true;
}

void setCriticalAuthorization(bool authorized) {
  ledCritical = authorized;
  if (!authorized) {
    blinkOn = false;
    digitalWrite(CRITICAL_PIN, LOW);
  }
}

// The backend decides when to blink. The node implements the blink cadence.
void updateCriticalBlink() {
  if (!ledCritical) return;
  unsigned long now = millis();
  if (now - lastBlinkToggle >= 400) {
    lastBlinkToggle = now;
    blinkOn = !blinkOn;
    digitalWrite(CRITICAL_PIN, blinkOn ? HIGH : LOW);
  }
}

void allLedsOff() {
  setLedRow(GREEN_PINS, 5, 0);
  setLedRow(YELLOW_PINS, 3, 0);
  setLedRow(RED_PINS, 2, 0);
  setCriticalAuthorization(false);
  ledsBlanked = true;
}

// Backup rule: no LED command for 30 s even though MQTT is connected (the
// backend is down, or calibration mode publishes no readings): LEDs off.
void updateLedFailsafe() {
  if ((ledsBlanked && !ledCritical) || !ledLink.shouldBlank(millis())) return;
  Serial.println("[led] No fresh backend heartbeat: LEDs off.");
  allLedsOff();
}

void syncBrokerSession() {
  const uint32_t session = brokerSession.load();
  if (session == monitoringSession) return;
  const uint32_t now = millis();
  // Treat a reconnection as new even if the loop never saw the intermediate
  // disconnected state. A command from the old session cannot enable LEDs.
  ledLink.setConnected(false, now);
  monitoringSession = session;
  haveLatestReading = false;
  if (session & 1) {
    ledLink.setConnected(true, now);
    allLedsOff();
    publishConfigAck();
  } else {
    setCriticalAuthorization(false);
  }
}

// Hardware watchdog for the monitoring loop. Socket waits run elsewhere.
void setupWatchdog() {
  esp_task_wdt_config_t config = {
    .timeout_ms = WATCHDOG_TIMEOUT_MS,
    .idle_core_mask = 0,
    .trigger_panic = true
  };
  // The Arduino core usually starts the watchdog already: change its timeout.
  if (esp_task_wdt_reconfigure(&config) != ESP_OK) esp_task_wdt_init(&config);
  esp_task_wdt_add(NULL); // watch loop()'s task
}
