#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

constexpr uint32_t ADC_STREAM_HZ = 32000;
constexpr uint32_t ADC_FRAME_SAMPLES = 128;
constexpr uint32_t ADC_FRAME_US = ADC_FRAME_SAMPLES * 1000000 / ADC_STREAM_HZ;
constexpr uint32_t AUDIO_DECIMATION = 2;
constexpr uint32_t AUDIO_CAPTURE_SECONDS = 2;
constexpr uint32_t AUDIO_FRAMES = AUDIO_CAPTURE_SECONDS * ADC_STREAM_HZ / ADC_FRAME_SAMPLES;
constexpr uint32_t AUDIO_NUM_SAMPLES = AUDIO_FRAMES * ADC_FRAME_SAMPLES / AUDIO_DECIMATION;

// Observe the ADC clock independently of the WAV header. DMA callbacks mark
// frame boundaries. Their spacing includes interrupt latency, so frame jitter
// is observable here and individual conversion jitter is not.
struct AudioTiming {
  int64_t startUs = 0;
  int64_t endUs = 0;
  uint32_t frames = 0;
  uint32_t minFrameUs = UINT32_MAX;
  uint32_t maxFrameUs = 0;
  uint32_t peakJitterUs = 0;
  uint32_t lateFrames = 0;

  void start(int64_t atUs) {
    *this = {};
    startUs = endUs = atUs;
  }

  void addFrame(int64_t atUs) {
    const auto interval = static_cast<uint32_t>(atUs - endUs);
    const uint32_t jitter = interval > ADC_FRAME_US ? interval - ADC_FRAME_US : ADC_FRAME_US - interval;
    if (interval < minFrameUs) minFrameUs = interval;
    if (interval > maxFrameUs) maxFrameUs = interval;
    if (jitter > peakJitterUs) peakJitterUs = jitter;
    if (interval >= ADC_FRAME_US + ADC_FRAME_US / 2) ++lateFrames;
    ++frames;
    endUs = atUs;
  }

  int64_t durationUs() const { return endUs - startUs; }

  uint32_t observedPcmHz() const {
    const auto duration = durationUs();
    if (duration <= 0) return 0;
    return static_cast<uint32_t>((static_cast<int64_t>(frames) * ADC_FRAME_SAMPLES *
                                 (1000000 / AUDIO_DECIMATION) + duration / 2) / duration);
  }

  bool usable(uint32_t missedFrames) const {
    constexpr auto nominalPcmHz = ADC_STREAM_HZ / AUDIO_DECIMATION;
    const auto rate = observedPcmHz();
    return frames == AUDIO_FRAMES && missedFrames == 0 && lateFrames == 0 &&
           rate >= nominalPcmHz * 98 / 100 && rate <= nominalPcmHz * 102 / 100;
  }
};

// 31-tap Hamming-windowed sinc at 7.3 kHz, Q15, unity DC gain. Filter before
// dropping every second conversion; output scale matches the previous WAV.
struct AudioDecimator {
  uint16_t history[31] = {};
  uint8_t next = 0;
  bool takeSample = false;

  void seed(uint16_t raw) {
    for (auto& value : history) value = raw;
  }

  bool add(uint16_t raw, int16_t& output) {
    constexpr int16_t coefficients[] = {
      26, 63, -21, -145, -13, 316, 151, -570, -500, 869, 1239, -1153, -2899, 1356,
      10206, 14918, 10206, 1356, -2899, -1153, 1239, 869, -500, -570, 151, 316,
      -13, -145, -21, 63, 26
    };
    history[next] = raw;
    if (++next == 31) next = 0;
    takeSample = !takeSample;
    if (takeSample) return false;
    int32_t filtered = 0;
    uint8_t pos = next;
    for (const int16_t coefficient : coefficients) {
      filtered += coefficient * history[pos];
      if (++pos == 31) pos = 0;
    }
    // Leave headroom for the DC subtraction after capture and FIR overshoot.
    output = static_cast<int16_t>(filtered / 8192);
    return true;
  }
};

inline void centerPcm(int16_t* samples, size_t count) {
  int32_t sum = 0;
  for (size_t i = 0; i < count; ++i) sum += samples[i];
  const int32_t mean = sum / static_cast<int32_t>(count);
  for (size_t i = 0; i < count; ++i) {
    // 4x here plus the decimator's 4x scales 12-bit ADC counts (+-2048) to full 16-bit PCM (+-32768).
    const int32_t centered = 4 * (static_cast<int32_t>(samples[i]) - mean);
    samples[i] = centered < INT16_MIN ? INT16_MIN : centered > INT16_MAX ? INT16_MAX : centered;
  }
}

inline void writeWavInteger(uint8_t* out, uint32_t value, unsigned bytes) {
  for (unsigned i = 0; i < bytes; ++i) out[i] = (value >> (8 * i)) & 0xFF;
}

constexpr size_t AUDIO_WAV_HEADER_BYTES = 60;

inline void buildWavHeader(uint8_t* header, uint32_t dataBytes, uint32_t sampleRate, uint32_t durationUs) {
  std::memcpy(header, "RIFF", 4);
  writeWavInteger(header + 4, AUDIO_WAV_HEADER_BYTES - 8 + dataBytes, 4);
  std::memcpy(header + 8, "WAVEfmt ", 8);
  writeWavInteger(header + 16, 16, 4);
  writeWavInteger(header + 20, 1, 2); // PCM
  writeWavInteger(header + 22, 1, 2); // mono
  writeWavInteger(header + 24, sampleRate, 4);
  writeWavInteger(header + 28, sampleRate * 2, 4);
  writeWavInteger(header + 32, 2, 2); // block align
  writeWavInteger(header + 34, 16, 2);
  // Optional RIFF chunk. Standard WAV players skip it. The classifier checks
  // the reported frame count and duration against the declared WAV rate.
  std::memcpy(header + 36, "enrt", 4);
  writeWavInteger(header + 40, 8, 4);
  writeWavInteger(header + 44, dataBytes / sizeof(int16_t), 4);
  writeWavInteger(header + 48, durationUs, 4);
  std::memcpy(header + 52, "data", 4);
  writeWavInteger(header + 56, dataBytes, 4);
}
