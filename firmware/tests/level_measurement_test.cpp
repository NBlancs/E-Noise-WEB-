#include "../enoise_node/level_measurement.h"
#include "../enoise_node/led_bar.h"
#include <algorithm>
#include <cassert>
#include <cstdio>
#include <iostream>
#include <vector>

// Compare candidate non-overlapping windows on the same synthetic input.
// Phase 5 uses the one-second result. The 250 ms result is for comparison.
uint32_t firstCritical(unsigned windowSamples, unsigned onset, unsigned loudSamples) {
  LevelHighPass highPass;
  LevelWindow measurement;
  const LedBarConfig config;
  constexpr int wave[] = {0, 1, 0, -1}; // 1 kHz tone on a 4 kHz sample clock
  for (unsigned i = 0; i < 12000; ++i) {
    const int amplitude = i >= onset && i - onset < loudSamples ? 420 : 12;
    const int mv = 1650 + amplitude * wave[i % 4];
    measurement.add(mv, highPass.filter(mv, LEVEL_SAMPLE_INTERVAL_US));
    if ((i + 1) % windowSamples == 0) {
      char raw[12];
      std::snprintf(raw, sizeof(raw), "%.1f", rmsToDb(measurement.acRmsMv()));
      const auto leds = computeLedBar(adjustedLevel(std::strtod(raw, nullptr), config), config);
      if (leds.red > 0 && i + 1 >= onset) return i + 1 - onset;
      measurement = {};
    }
  }
  return UINT32_MAX;
}

int main() {
  LevelWindow window;
  assert(window.acRmsMv() == 0 && !window.ready() && !window.possibleClipping());
  for (unsigned i = 0; i < LEVEL_MIN_SAMPLES - 1; ++i) window.add(1650, 1650);
  assert(!window.ready() && window.acRmsMv() == 0);
  window.add(1650, 1650);
  assert(window.ready() && window.minMv == 1650 && window.maxMv == 1650);

  // The centered RMS ignores a constant bias even with unequal sample counts.
  window = {};
  for (float sample : {1620.f, 1650.f, 1680.f}) window.add(static_cast<uint32_t>(sample), sample);
  assert(std::abs(window.acRmsMv() - std::sqrt(600.f)) < 1e-4f);
  assert(window.minMv == 1620 && window.maxMv == 1680 && !window.possibleClipping());

  LevelHighPass filter;
  assert(filter.filter(1650, 250) == 0);
  assert(filter.filter(1650, 250) == 0);
  assert(filter.filter(1750, 250) > 0);
  for (unsigned i = 0; i < 100; ++i) filter.filter(1750, 250);
  assert(std::abs(filter.previousOut) < 0.001f);
  filter = {};
  assert(filter.filter(2400, 250) == 0);
  const float shortGap = filter.filter(2500, 250);
  filter = {};
  filter.filter(2400, 250);
  assert(filter.filter(2500, 500) < shortGap);

  // Detect low and high headroom separately, including exact guard limits.
  window = {};
  window.add(151, -200);
  window.add(3099, 200);
  assert(!window.possibleClipping() && window.acRmsMv() == 200);
  window.add(150, 0);
  window.add(0, 0);
  assert(window.possibleClipping() && window.lowSamples == 2 && window.highSamples == 0);
  assert(window.minMv == 0);
  window = {};
  window.add(3100, 0);
  window.add(3300, 0);
  assert(window.possibleClipping() && window.lowSamples == 0 && window.highSamples == 2);
  assert(window.maxMv == 3300);
  window = {};
  assert(!window.possibleClipping());

  assert(rmsToDb(0) == 30 && rmsToDb(100000) == 100);
  assert(std::abs(rmsToDb(2) - 35) < 0.001f && std::abs(rmsToDb(10) - 50) < 0.001f);
  assert(std::abs(rmsToDb(50) - 65) < 0.001f && std::abs(rmsToDb(250) - 80) < 0.001f);
  assert(std::abs(rmsToDb(std::sqrt(10.f * 50.f)) - 57.5f) < 0.001f);
  float previous = rmsToDb(0);
  for (unsigned mv = 1; mv <= 3300; ++mv) {
    const float next = rmsToDb(static_cast<float>(mv));
    assert(next >= previous && next <= 100);
    previous = next;
  }

  unsigned transientCrossings[2] = {};
  unsigned windowIndex = 0;
  for (const unsigned windowSamples : {4000U, 1000U}) {
    std::vector<uint32_t> delays;
    for (unsigned offset = 0; offset < 4000; offset += 40) {
      const auto delay = firstCritical(windowSamples, 4000 + offset, 8000);
      assert(delay != UINT32_MAX);
      delays.push_back(delay);
      transientCrossings[windowIndex] += firstCritical(windowSamples, 4000 + offset, 400) != UINT32_MAX;
    }
    std::sort(delays.begin(), delays.end());
    double median = (delays[49] + delays[50]) * LEVEL_SAMPLE_INTERVAL_US / 2000.0;
    std::cout << "Synthetic " << windowSamples / 4 << " ms window: critical LED step delay "
              << median << " ms median, " << delays[94] / 4.0 << " ms P95, " << delays.back() / 4.0
              << " ms max; 100 ms burst crossings=" << transientCrossings[windowIndex++] << "/100.\n";
  }
  assert(transientCrossings[0] == 0 && transientCrossings[1] > 0);
  std::cout << "MAX4466 window, centered RMS, DC rejection, ADC headroom, and transfer curve tests passed.\n";
}
