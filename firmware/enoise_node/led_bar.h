#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>

struct LedBarConfig {
  double warning = 68;
  double critical = 75;
  double gain = 1;
  double offset = 0;
  double greenFloor = 50;
  double redStep = 5;
  uint32_t version = 0;
};

struct LedCounts {
  int green;
  int yellow;
  int red;
};

inline bool readConfigNumber(const char* text, double& value) {
  if (!text || !*text) return false;
  // The broker sends canonical decimal strings produced by Number.toString.
  if (*text != '-' && (*text < '0' || *text > '9')) return false;
  if (text[std::strspn(text, "0123456789.eE+-")] != '\0') return false;
  char* end;
  value = std::strtod(text, &end);
  return end != text && *end == '\0' && std::isfinite(value);
}

inline bool isValidConfig(const LedBarConfig& c) {
  const auto within = [](double v, double low, double high) { return v >= low && v <= high; };
  return c.version != 0 && within(c.warning, 0, 150) && within(c.critical, 0, 150) &&
         c.warning < c.critical && within(c.gain, 0.5, 2) && within(c.offset, -40, 40) &&
         within(c.greenFloor, 0, 150) && within(c.redStep, 0, 50);
}

enum class ConfigDecision { Reject, Unchanged, Apply };

inline ConfigDecision decideConfig(const LedBarConfig& current, const LedBarConfig& candidate) {
  if (!isValidConfig(candidate) || candidate.version < current.version) return ConfigDecision::Reject;
  if (candidate.version > current.version) return ConfigDecision::Apply;
  return candidate.warning == current.warning && candidate.critical == current.critical &&
         candidate.gain == current.gain && candidate.offset == current.offset &&
         candidate.greenFloor == current.greenFloor && candidate.redStep == current.redStep
    ? ConfigDecision::Unchanged : ConfigDecision::Reject;
}

// Store one versioned blob so a partial write cannot mix revisions. Bind
// it to the MQTT node ID in case a board is reassigned.
struct StoredLedConfig {
  uint32_t schema = 1;
  char nodeId[101] = {};
  LedBarConfig config;
};

inline bool validStoredConfig(const StoredLedConfig& stored, const char* nodeId) {
  return stored.schema == 1 && stored.nodeId[100] == '\0' &&
         std::strcmp(stored.nodeId, nodeId) == 0 && isValidConfig(stored.config);
}

inline double adjustedLevel(double raw, const LedBarConfig& config) {
  // Force a rounded multiply before adding, as in the backend's JS code.
  volatile double scaled = config.gain * raw;
  const double cents = std::min(200.0, std::max(0.0, scaled + config.offset)) * 100.0;
  const double whole = std::floor(cents);
  return (whole + (cents - whole >= 0.5 ? 1.0 : 0.0)) / 100.0;
}

inline LedCounts computeLedBar(double level, const LedBarConfig& config) {
  if (level < config.warning) {
    const double floor = std::min(config.greenFloor, config.warning - 10.0);
    volatile double steps = ((level - floor) / (config.warning - floor)) * 5.0;
    const int green = 1 + static_cast<int>(std::floor(steps + 1e-9));
    return {std::min(5, std::max(1, green)), 0, 0};
  }
  if (level < config.critical) {
    const int yellow = 1 + static_cast<int>(std::floor(((level - config.warning) / (config.critical - config.warning)) * 3.0));
    return {5, std::min(3, std::max(1, yellow)), 0};
  }
  return {5, 3, level >= config.critical + config.redStep ? 2 : 1};
}

// A fresh backend command enables the local bar. During a disconnect it
// freezes for the existing grace period and requires a fresh command when
// the connection returns.
struct LedLink {
  static constexpr uint32_t TimeoutMs = 30000;
  bool connected = false;
  bool authorized = false;
  bool hasReceivedCommand = false;
  uint32_t authorizedAt = 0;
  uint32_t disconnectedAt = 0;

  void setConnected(bool online, uint32_t now) {
    if (connected == online) return;
    connected = online;
    authorized = false;
    if (!online) disconnectedAt = now;
  }

  void receiveCommand(uint32_t now) {
    if (!connected) return;
    authorized = true;
    hasReceivedCommand = true;
    authorizedAt = now;
  }

  bool canDisplay(uint32_t now) const {
    return connected && authorized && now - authorizedAt < TimeoutMs;
  }

  bool shouldBlank(uint32_t now) const {
    if (connected) return !canDisplay(now);
    return now - disconnectedAt >= TimeoutMs ||
           (hasReceivedCommand && now - authorizedAt >= TimeoutMs);
  }
};
