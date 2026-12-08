#pragma once

#include <cmath>
#include <cstdint>

constexpr uint32_t LEVEL_SAMPLE_INTERVAL_US = 250;
constexpr uint32_t LEVEL_MIN_SAMPLES = 2000;
constexpr float LEVEL_HPF_RC_US = 1000000.0f / (2.0f * 3.14159265358979323846 * 150.0f);

// Conservative headroom flags based on the Arduino-ESP32 documented
// classic ESP32 range at 11 dB attenuation. They indicate possible
// ADC limiting, including readings near either end of that range.
constexpr uint32_t ADC_LOW_HEADROOM_MV = 150;
constexpr uint32_t ADC_HIGH_HEADROOM_MV = 3100;

struct LevelWindow {
  uint32_t samples = 0;
  uint32_t minMv = UINT32_MAX;
  uint32_t maxMv = 0;
  uint32_t lowSamples = 0;
  uint32_t highSamples = 0;
  double sum = 0;
  double sumSq = 0;

  void add(uint32_t inputMv, float filteredMv) {
    ++samples;
    if (inputMv < minMv) minMv = inputMv;
    if (inputMv > maxMv) maxMv = inputMv;
    if (inputMv <= ADC_LOW_HEADROOM_MV) ++lowSamples;
    if (inputMv >= ADC_HIGH_HEADROOM_MV) ++highSamples;
    sum += filteredMv;
    sumSq += static_cast<double>(filteredMv) * filteredMv;
  }

  bool ready() const { return samples >= LEVEL_MIN_SAMPLES; }
  bool possibleClipping() const { return lowSamples > 0 || highSamples > 0; }

  float acRmsMv() const {
    if (samples == 0) return 0;
    const double mean = sum / samples;
    const double variance = sumSq / samples - mean * mean;
    return static_cast<float>(std::sqrt(variance > 0 ? variance : 0));
  }
};

struct LevelHighPass {
  float previousIn = 0;
  float previousOut = 0;
  bool seeded = false;

  float filter(float inputMv, uint32_t elapsedUs) {
    float out = 0;
    if (seeded) {
      const float a = LEVEL_HPF_RC_US / (LEVEL_HPF_RC_US + static_cast<float>(elapsedUs));
      out = a * (previousOut + inputMv - previousIn);
    }
    previousIn = inputMv;
    previousOut = out;
    seeded = true;
    return out;
  }
};

// Preserve the existing provisional transfer curve. The knots specify
// relative estimated levels and are not measured microphone/SPL pairs.
inline float rmsToDb(float rmsMv) {
  struct Point { float mv; float level; };
  constexpr Point curve[] = {{2, 35}, {10, 50}, {50, 65}, {250, 80}};
  constexpr unsigned count = sizeof(curve) / sizeof(curve[0]);
  if (rmsMv < 0.01f) rmsMv = 0.01f;
  unsigned i = 0;
  while (i < count - 2 && rmsMv > curve[i + 1].mv) ++i;
  const float x = 20.0f * std::log10(rmsMv);
  const float left = 20.0f * std::log10(curve[i].mv);
  const float right = 20.0f * std::log10(curve[i + 1].mv);
  const float db = curve[i].level + (x - left) * (curve[i + 1].level - curve[i].level) / (right - left);
  return db < 30 ? 30 : db > 100 ? 100 : db;
}
