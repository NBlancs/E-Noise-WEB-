// One hardware-paced ADC stream feeds two independent paths. The level path
// uses calibrated mV at 4 kHz. The audio path reads raw counts only after an
// authorized backend request and keeps at most one clip in volatile memory.
#if ENOISE_AUDIO_CAPTURE
constexpr size_t ADC_FRAME_BYTES = ADC_FRAME_SAMPLES * SOC_ADC_DIGI_RESULT_BYTES;
constexpr size_t ADC_POOL_FRAMES = 64;
constexpr uint32_t ADC_STALL_US = 100000;
constexpr uint32_t AUDIO_MIN_GAP_MS = 5000;
constexpr uint32_t AUDIO_MAX_AGE_MS = 8500; // backend's unchanged acceptance window is 10 s
constexpr size_t AUDIO_BYTES = AUDIO_NUM_SAMPLES * sizeof(int16_t);
// PubSubClient uses a 16-bit length when it builds the MQTT publish header.
static_assert(AUDIO_BYTES + AUDIO_WAV_HEADER_BYTES + sizeof(audioTopic) + 2 <= UINT16_MAX,
              "The timed WAV and topic must fit in the streaming MQTT packet.");

adc_continuous_handle_t adcStream = nullptr;
adc_cali_handle_t adcCalibration = nullptr;
QueueHandle_t adcFrameTimes = nullptr;
uint32_t adcLastReadUs = 0;
volatile uint32_t adcMissedFrames = 0;
portMUX_TYPE adcTimingMux = portMUX_INITIALIZER_UNLOCKED;

struct CapturedAudio {
  int64_t startAfterUs;
  uint32_t requestMs;
  uint32_t session;
  uint32_t observedRate;
  uint32_t durationUs;
  int16_t samples[AUDIO_NUM_SAMPLES];
};

CapturedAudio* collectingAudio = nullptr; // owned by the Arduino loop until hand-off
AudioDecimator audioDecimator;
AudioTiming audioTiming;
size_t collectedSamples = 0;
std::atomic<bool> audioUploading{false};
uint32_t lastAudioRequestMs = 0;

bool IRAM_ATTR onAdcFrame(adc_continuous_handle_t, const adc_continuous_evt_data_t*, void*) {
  const int64_t atUs = esp_timer_get_time();
  BaseType_t wake = pdFALSE;
  if (xQueueSendFromISR(adcFrameTimes, &atUs, &wake) != pdTRUE) {
    portENTER_CRITICAL_ISR(&adcTimingMux);
    ++adcMissedFrames;
    portEXIT_CRITICAL_ISR(&adcTimingMux);
  }
  return wake == pdTRUE;
}

bool IRAM_ATTR onAdcOverflow(adc_continuous_handle_t, const adc_continuous_evt_data_t*, void*) {
  portENTER_CRITICAL_ISR(&adcTimingMux);
  ++adcMissedFrames;
  portEXIT_CRITICAL_ISR(&adcTimingMux);
  return false;
}

uint32_t readAdcMissedFrames() {
  portENTER_CRITICAL(&adcTimingMux);
  const uint32_t missed = adcMissedFrames;
  portEXIT_CRITICAL(&adcTimingMux);
  return missed;
}

bool startAdcStream() {
  adcFrameTimes = xQueueCreate(ADC_POOL_FRAMES, sizeof(int64_t));
  if (!adcFrameTimes) return false;

  adc_continuous_handle_cfg_t handleConfig{};
  handleConfig.max_store_buf_size = ADC_FRAME_BYTES * ADC_POOL_FRAMES;
  handleConfig.conv_frame_size = ADC_FRAME_BYTES;
  if (adc_continuous_new_handle(&handleConfig, &adcStream) != ESP_OK) return false;

  adc_digi_pattern_config_t pattern{};
  pattern.atten = ADC_ATTEN_DB_12;
  pattern.channel = ADC_CHANNEL_6; // GPIO34, ADC1
  pattern.unit = ADC_UNIT_1;
  pattern.bit_width = ADC_BITWIDTH_12;
  adc_continuous_config_t streamConfig{};
  streamConfig.pattern_num = 1;
  streamConfig.adc_pattern = &pattern;
  streamConfig.sample_freq_hz = ADC_STREAM_HZ;
  streamConfig.conv_mode = ADC_CONV_SINGLE_UNIT_1;
  streamConfig.format = ADC_DIGI_OUTPUT_FORMAT_TYPE1;
  if (adc_continuous_config(adcStream, &streamConfig) != ESP_OK) return false;

  adc_cali_line_fitting_config_t calConfig{};
  calConfig.unit_id = ADC_UNIT_1;
  calConfig.atten = ADC_ATTEN_DB_12;
  calConfig.bitwidth = ADC_BITWIDTH_12;
  calConfig.default_vref = 1100;
  if (adc_cali_create_scheme_line_fitting(&calConfig, &adcCalibration) != ESP_OK) return false;

  const adc_continuous_evt_cbs_t callbacks = {onAdcFrame, onAdcOverflow};
  if (adc_continuous_register_event_callbacks(adcStream, &callbacks, nullptr) != ESP_OK) return false;
  adcLastReadUs = micros();
  return adc_continuous_start(adcStream) == ESP_OK;
}

void discardAudio() {
  if (!collectingAudio) return;
  audioDecimator = {};
  memset(collectingAudio->samples, 0, sizeof(collectingAudio->samples));
  free(collectingAudio);
  collectingAudio = nullptr;
}

void useOneshotAdc(const char* reason) {
  if (adcStream) {
    adc_continuous_stop(adcStream);
    adc_continuous_deinit(adcStream);
    adcStream = nullptr;
  }
  if (adcFrameTimes) {
    vQueueDelete(adcFrameTimes);
    adcFrameTimes = nullptr;
  }
  if (adcCalibration) {
    adc_cali_delete_scheme_line_fitting(adcCalibration);
    adcCalibration = nullptr;
  }
  discardAudio();
  analogReadResolution(12);
  analogSetPinAttenuation(MIC_PIN, ADC_11db);
  levelFilter = {};
  resetLevelWindow();
  lastTelemetryAt = millis();
  Serial.printf("[level] Using oneshot ADC; audio disabled (%s).\n", reason);
}

void startRequestedAudio(uint32_t requestMs, uint32_t session) {
  if (!adcStream || !brokerAudio || calibrationMode || collectingAudio || audioUploading.load()) return;
  const uint32_t now = millis();
  if (now - requestMs > 500 || (lastAudioRequestMs && now - lastAudioRequestMs < AUDIO_MIN_GAP_MS)) return;
  lastAudioRequestMs = now;
  collectingAudio = static_cast<CapturedAudio*>(malloc(sizeof(CapturedAudio)));
  if (!collectingAudio) {
    Serial.println("[audio] Skipped: insufficient heap for a clip.");
    return;
  }
  collectingAudio->startAfterUs = esp_timer_get_time() + ADC_FRAME_US;
  collectingAudio->requestMs = requestMs;
  collectingAudio->session = session;
  collectedSamples = 0;
  audioTiming = {};
  audioDecimator = {};
}

bool audioMaySend(const CapturedAudio& clip) {
  return !calibrationMode.load() && brokerSession.load() == clip.session &&
         millis() - clip.requestMs < AUDIO_MAX_AGE_MS;
}

// The network task owns this queue's consumer and the secure MQTT socket.
void sendBrokerAudio() {
  CapturedAudio* clip;
  if (!brokerAudio || xQueueReceive(brokerAudio, &clip, 0) != pdTRUE) return;
  if (audioMaySend(*clip) && mqtt.connected()) {
    const uint32_t started = millis();
    centerPcm(clip->samples, AUDIO_NUM_SAMPLES);
    uint8_t header[AUDIO_WAV_HEADER_BYTES];
    buildWavHeader(header, AUDIO_BYTES, clip->observedRate, clip->durationUs);
    bool ok = mqtt.beginPublish(audioTopic, sizeof(header) + AUDIO_BYTES, false) &&
              audioMaySend(*clip) && mqtt.write(header, sizeof(header)) == sizeof(header);
    const auto* bytes = reinterpret_cast<const uint8_t*>(clip->samples);
    for (size_t offset = 0; ok && offset < AUDIO_BYTES; offset += 1024) {
      const size_t size = min(size_t{1024}, AUDIO_BYTES - offset);
      ok = audioMaySend(*clip) && mqtt.write(bytes + offset, size) == size;
    }
    if (ok) {
      mqtt.endPublish();
    } else {
      // A partial MQTT packet can't be followed by telemetry on this socket.
      tlsClient.stop();
      updateBrokerConnection(false);
    }
    Serial.printf("[audio] upload_ok=%u upload_ms=%" PRIu32 "\n", static_cast<unsigned>(ok), millis() - started);
  } else {
    Serial.println("[audio] Upload skipped: expired, disconnected, or calibration mode.");
  }
  memset(clip->samples, 0, sizeof(clip->samples));
  free(clip);
  audioUploading.store(false);
}

void finishRequestedAudio() {
  const uint32_t missed = readAdcMissedFrames();
  const uint32_t rate = audioTiming.observedPcmHz();
  const double adcIntervalUs = audioTiming.durationUs() /
    static_cast<double>(audioTiming.frames * ADC_FRAME_SAMPLES);
  const bool valid = collectedSamples == AUDIO_NUM_SAMPLES && audioTiming.usable(missed);
  audioDecimator = {};
  Serial.printf("[audio] pcm_samples=%u duration_us=%" PRId64 " observed_adc_hz=%.2f observed_pcm_hz=%" PRIu32
                " mean_adc_interval_us=%.3f mean_pcm_interval_us=%.3f frame_min_us=%" PRIu32
                " frame_max_us=%" PRIu32 " frame_jitter_peak_us=%" PRIu32 " late_frame_intervals=%" PRIu32
                " frame_loss_events=%" PRIu32 " complete=%u\n",
                static_cast<unsigned>(collectedSamples), audioTiming.durationUs(), 1000000.0 / adcIntervalUs,
                rate, adcIntervalUs, adcIntervalUs * AUDIO_DECIMATION, audioTiming.minFrameUs,
                audioTiming.maxFrameUs, audioTiming.peakJitterUs, audioTiming.lateFrames, missed,
                static_cast<unsigned>(valid));
  if (valid && audioMaySend(*collectingAudio)) {
    collectingAudio->observedRate = rate;
    collectingAudio->durationUs = static_cast<uint32_t>(audioTiming.durationUs());
    audioUploading.store(true);
    if (xQueueSend(brokerAudio, &collectingAudio, 0) == pdTRUE) {
      collectingAudio = nullptr;
      return;
    }
    audioUploading.store(false);
  }
  discardAudio();
}

void sampleAdcStream() {
  // DMA data and ISR timestamps are paired in order. A lost frame invalidates
  // that pairing and any clip. Fall back to the normal level-only ADC path.
  const uint32_t missed = readAdcMissedFrames();
  if (missed) {
    Serial.printf("[audio] Frame stream interrupted: frame_loss_events=%" PRIu32
                  " captured_pcm_samples=%u\n", missed, static_cast<unsigned>(collectedSamples));
    useOneshotAdc("DMA frame loss");
    return;
  }
  if (collectingAudio && !audioMaySend(*collectingAudio)) discardAudio();
  for (unsigned frame = 0; frame < 4; ++frame) {
    int64_t frameAtUs;
    if (xQueueReceive(adcFrameTimes, &frameAtUs, 0) != pdTRUE) {
      if (static_cast<uint32_t>(micros() - adcLastReadUs) > ADC_STALL_US) useOneshotAdc("DMA stalled");
      break;
    }
    adcLastReadUs = micros();
    alignas(adc_digi_output_data_t) uint8_t bytes[ADC_FRAME_BYTES];
    uint32_t readBytes = 0;
    if (adc_continuous_read(adcStream, bytes, sizeof(bytes), &readBytes, 0) != ESP_OK || readBytes != sizeof(bytes)) {
      useOneshotAdc("DMA read failed");
      return;
    }
    const bool record = collectingAudio && audioTiming.startUs != 0;
    for (size_t i = 0; i < ADC_FRAME_SAMPLES; ++i) {
      adc_digi_output_data_t value;
      memcpy(&value, bytes + i * SOC_ADC_DIGI_RESULT_BYTES, SOC_ADC_DIGI_RESULT_BYTES);
      if (value.type1.channel != ADC_CHANNEL_6) {
        useOneshotAdc("unexpected DMA ADC channel");
        return;
      }
      const uint16_t raw = value.type1.data;
      if (i % (ADC_STREAM_HZ / (1000000 / LEVEL_SAMPLE_INTERVAL_US)) == 0) {
        int mv = 0;
        if (adc_cali_raw_to_voltage(adcCalibration, raw, &mv) == ESP_OK) {
          const uint32_t inputMv = mv > 0 ? static_cast<uint32_t>(mv) : 0;
          levelWindow.add(inputMv, levelFilter.filter(static_cast<float>(inputMv), LEVEL_SAMPLE_INTERVAL_US));
        }
      }
      if (record) {
        int16_t pcm;
        if (collectedSamples == 0 && i == 0) audioDecimator.seed(raw);
        if (audioDecimator.add(raw, pcm)) collectingAudio->samples[collectedSamples++] = pcm;
      }
    }
    if (record) {
      audioTiming.addFrame(frameAtUs);
      if (audioTiming.frames == AUDIO_FRAMES) finishRequestedAudio();
    } else if (collectingAudio && frameAtUs >= collectingAudio->startAfterUs) {
      // Skip the boundary frame so the clip starts after the request.
      audioTiming.start(frameAtUs);
    }
  }
}
#endif

void setupMicrophone() {
#if ENOISE_AUDIO_CAPTURE
  if (startAdcStream()) return;
  useOneshotAdc("DMA initialization failed");
#else
  analogReadResolution(12);
  analogSetPinAttenuation(MIC_PIN, ADC_11db);
#endif
}

void serviceMicrophone() {
#if ENOISE_AUDIO_CAPTURE
  if (adcStream) {
    sampleAdcStream();
    return;
  }
#endif
  sampleLevel();
}
