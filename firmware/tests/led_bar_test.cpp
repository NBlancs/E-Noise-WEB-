#include "../enoise_node/led_bar.h"
#include <cassert>
#include <iomanip>
#include <iostream>
#include <limits>
#include <string>

void testConfigAndLink() {
  LedBarConfig current;
  assert(current.version == 0 && current.warning == 68 && current.critical == 75);
  assert(current.gain == 1 && current.offset == 0 && current.greenFloor == 50 && current.redStep == 5);
  LedBarConfig candidate = current;
  candidate.version = 12;
  candidate.warning = 65;
  assert(decideConfig(current, candidate) == ConfigDecision::Apply);
  current = candidate;
  assert(decideConfig(current, candidate) == ConfigDecision::Unchanged);
  candidate.warning = 66;
  assert(decideConfig(current, candidate) == ConfigDecision::Reject);
  candidate.version = 11;
  assert(decideConfig(current, candidate) == ConfigDecision::Reject);
  candidate.version = 13;
  assert(decideConfig(current, candidate) == ConfigDecision::Apply);
  candidate.warning = candidate.critical;
  assert(decideConfig(current, candidate) == ConfigDecision::Reject);
  candidate = current;
  candidate.version++;
  candidate.gain = std::numeric_limits<double>::infinity();
  assert(decideConfig(current, candidate) == ConfigDecision::Reject);
  double value;
  assert(readConfigNumber("-0.25", value) && value == -0.25);
  assert(readConfigNumber("1e-7", value) && value == 1e-7);
  const char* invalidNumbers[] = {nullptr, "", "68x", "nan", " 68", "0x1", "1e999"};
  for (const char* invalid : invalidNumbers) {
    assert(!readConfigNumber(invalid, value));
  }

  // Model the bytes coming back from Preferences on a reboot.
  StoredLedConfig written;
  std::strcpy(written.nodeId, "NODE-001");
  written.config = current;
  StoredLedConfig restored;
  std::memcpy(&restored, &written, sizeof(restored));
  assert(validStoredConfig(restored, "NODE-001"));
  assert(decideConfig(restored.config, current) == ConfigDecision::Unchanged);
  assert(!validStoredConfig(restored, "NODE-002"));
  restored.schema++;
  assert(!validStoredConfig(restored, "NODE-001"));
  assert(!validStoredConfig(StoredLedConfig{}, "NODE-001"));

  LedLink link;
  assert(!link.canDisplay(0));
  link.setConnected(true, 50);
  assert(!link.canDisplay(50));
  link.receiveCommand(60);
  assert(link.canDisplay(30059));
  assert(link.shouldBlank(30060));
  link.receiveCommand(35000);
  assert(link.canDisplay(35001));
  link.setConnected(false, 36000);
  assert(!link.canDisplay(36000));
  assert(!link.shouldBlank(64999));
  assert(link.shouldBlank(65000)); // command expiry can come before disconnect expiry
  assert(link.shouldBlank(66000));
  link.setConnected(true, 67000);
  assert(!link.canDisplay(67000));
  link.receiveCommand(UINT32_MAX - 10);
  assert(link.canDisplay(5)); // millis wraps
}

int main() {
  testConfigAndLink();
  std::cout << std::setprecision(17);
  LedBarConfig c;
  char mode;
  double input;
  std::string text;
  while (std::cin >> mode) {
    double* values[] = {&input, &c.warning, &c.critical, &c.gain, &c.offset, &c.greenFloor, &c.redStep};
    for (double* value : values) {
      if (!(std::cin >> text) || !readConfigNumber(text.c_str(), *value)) return 1;
    }
    const double level = mode == 'R' ? adjustedLevel(input, c) : input;
    const auto counts = computeLedBar(level, c);
    std::cout << level << ' ' << counts.green << ' ' << counts.yellow << ' ' << counts.red << '\n';
  }
  return std::cin.eof() ? 0 : 1;
}
