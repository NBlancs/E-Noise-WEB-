#include "../enoise_node/audio_capture.h"

#include <cassert>
#include <cmath>
#include <iostream>

AudioTiming fixture(uint32_t intervalUs) {
  AudioTiming timing;
  timing.start(5000);
  for (unsigned i = 1; i <= AUDIO_FRAMES; ++i) timing.addFrame(5000 + i * intervalUs);
  return timing;
}

double toneRms(double hz) {
  AudioDecimator filter;
  filter.seed(2048);
  double energy = 0;
  for (unsigned i = 0; i < ADC_STREAM_HZ; ++i) {
    const auto adc = static_cast<uint16_t>(std::lround(2048 + 1024 * std::sin(2 * std::acos(-1) * hz * i / ADC_STREAM_HZ)));
    int16_t pcm;
    if (filter.add(adc, pcm) && i >= ADC_FRAME_SAMPLES) energy += (pcm - 8192.0) * (pcm - 8192.0);
  }
  return std::sqrt(energy / ((ADC_STREAM_HZ - ADC_FRAME_SAMPLES) / AUDIO_DECIMATION));
}

int main() {
  const auto nominal = fixture(4000);
  assert(nominal.durationUs() == 2000000 && nominal.observedPcmHz() == 16000);
  assert(nominal.usable(0) && !nominal.usable(1));
  assert(nominal.minFrameUs == 4000 && nominal.maxFrameUs == 4000 && nominal.peakJitterUs == 0);
  const auto slower = fixture(4040);
  assert(slower.durationUs() == 2020000 && slower.observedPcmHz() == 15842 && slower.usable(0));
  assert(fixture(4200).observedPcmHz() == 15238 && !fixture(4200).usable(0));
  AudioTiming jitter;
  jitter.start(2000000);
  for (unsigned i = 1; i <= AUDIO_FRAMES; ++i) {
    jitter.addFrame(2000000 + 4000 * i + (i == 10 ? 2400 : 0));
  }
  assert(jitter.observedPcmHz() == 16000 && jitter.lateFrames == 1 && !jitter.usable(0));
  assert(jitter.minFrameUs == 1600 && jitter.maxFrameUs == 6400 && jitter.peakJitterUs == 2400);

  AudioDecimator decimator;
  decimator.seed(4095);
  int16_t pcm = 0;
  assert(!decimator.add(4095, pcm));
  assert(decimator.add(4095, pcm) && pcm == 16380);
  assert(toneRms(1000) > 2750);
  assert(toneRms(11500) < toneRms(1000) * 0.01);
  int16_t samples[] = {4000, 8000, 12000};
  centerPcm(samples, 3);
  assert(samples[0] == -16000 && samples[1] == 0 && samples[2] == 16000);
  int16_t limiting[] = {INT16_MIN, INT16_MAX};
  centerPcm(limiting, 2);
  assert(limiting[0] == INT16_MIN && limiting[1] == INT16_MAX);

  uint8_t header[AUDIO_WAV_HEADER_BYTES] = {};
  buildWavHeader(header, AUDIO_NUM_SAMPLES * sizeof(int16_t), slower.observedPcmHz(), static_cast<uint32_t>(slower.durationUs()));
  assert(std::memcmp(header, "RIFF", 4) == 0 && std::memcmp(header + 8, "WAVEfmt ", 8) == 0);
  assert(header[20] == 1 && header[22] == 1 && header[32] == 2 && header[34] == 16);
  assert((header[24] | header[25] << 8) == 15842);
  assert((header[28] | header[29] << 8) == 31684);
  assert(std::memcmp(header + 36, "enrt", 4) == 0 && header[40] == 8);
  assert((header[44] | header[45] << 8) == 32000);
  assert((header[48] | header[49] << 8 | header[50] << 16) == 2020000);
  assert(std::memcmp(header + 52, "data", 4) == 0);
  assert((header[56] | header[57] << 8) == 64000);
  std::cout << "ADC clock, jitter, frame-loss gate, decimator, PCM and WAV tests passed.\n";
}
