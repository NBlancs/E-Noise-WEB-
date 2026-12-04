// Only this task owns the primary Wi-Fi/MQTT client. Reconnects and socket
// I/O can wait here without running on the ADC and LED loop.
void updateBrokerConnection(bool connected) {
  const uint32_t session = brokerSession.load();
  if (static_cast<bool>(session & 1) != connected) brokerSession.store(session + 1);
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (length == 0 || length > MQTT_BUFFER_BYTES) return;
  BrokerCommand command{};
  command.session = brokerSession.load();
  command.receivedAt = millis();
  command.length = length;
  if (strcmp(topic, ledTopic) == 0) command.type = BrokerCommandType::Led;
  else if (strcmp(topic, configTopic) == 0) command.type = BrokerCommandType::Config;
#if ENOISE_AUDIO_CAPTURE
  else if (strcmp(topic, audioRequestTopic) == 0) command.type = BrokerCommandType::AudioRequest;
#endif
  else return;
  memcpy(command.payload, payload, length);
  if (xQueueSend(brokerCommands, &command, 0) != pdTRUE && command.type != BrokerCommandType::AudioRequest) {
    brokerCommandOverflow = true;
  }
}

void processBrokerCommands() {
  if (!brokerCommands) return;
  BrokerCommand command;
  for (unsigned i = 0; i < 2 && xQueueReceive(brokerCommands, &command, 0) == pdTRUE; ++i) {
    syncBrokerSession();
    if (command.session == monitoringSession && (monitoringSession & 1)) applyBrokerCommand(command);
  }
}

void sendBrokerMessages() {
  const uint32_t session = brokerSession.load();
  BrokerConfigAck ack;
  if (xQueueReceive(brokerAcks, &ack, 0) == pdTRUE && ack.session == session) {
    char payload[48];
    snprintf(payload, sizeof(payload), "{\"config_version\":%" PRIu32 "}", ack.version);
    mqtt.publish(configAckTopic, payload, false);
  }

  BrokerReading reading;
  if (xQueueReceive(brokerReadings, &reading, 0) != pdTRUE || calibrationMode.load() || reading.session != session ||
      millis() - reading.generatedAt > 3000) return;
#if ENOISE_LATENCY
  const uint32_t publishedAt = millis();
  const bool sent = mqtt.publish(telemetryTopic, reading.payload, false);
  if (sent) {
    portENTER_CRITICAL(&latencyMux);
    pendingTelemetry[reading.seq % LATENCY_PENDING_COUNT] = {reading.seq, publishedAt};
    portEXIT_CRITICAL(&latencyMux);
  }
  Serial.printf("[latency:esp32] {\"event\":\"%s\",\"node_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%" PRIu32
                ",\"generated_ms\":%" PRIu32 ",\"publish_ms\":%" PRIu32 ",\"generated_to_publish_ms\":%" PRIu32 "}\n",
                sent ? "publish" : "publish_failed", NODE_ID, telemetryBootId, reading.seq,
                reading.generatedAt, publishedAt, publishedAt - reading.generatedAt);
#else
  mqtt.publish(telemetryTopic, reading.payload, false);
#endif
}

void runBroker(void*) {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  tlsClient.setCACert(MQTT_CA_CERT);
  tlsClient.setHandshakeTimeout(5);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(10);
  if (!mqtt.setBufferSize(MQTT_BUFFER_BYTES)) Serial.println("[config] Could not enlarge the MQTT receive buffer.");

  for (;;) {
    maintainWifi();
    updateBrokerConnection(mqtt.connected());
    maintainMqtt();
    if (mqtt.connected()) {
      mqtt.loop();
      if (brokerCommandOverflow) {
        // Recover config and authorization through the existing reconnect
        // flow instead of silently losing an ordered control message.
        brokerCommandOverflow = false;
        tlsClient.stop();
        Serial.println("[mqtt] Control queue full; reconnecting.");
      } else if (mqtt.connected()) {
        sendBrokerMessages();
      }
    }
    updateBrokerConnection(mqtt.connected());
#if ENOISE_AUDIO_CAPTURE
    sendBrokerAudio();
#endif
    vTaskDelay(1);
  }
}
