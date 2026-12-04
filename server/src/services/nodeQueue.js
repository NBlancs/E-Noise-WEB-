// Work for the same node runs one task after another (in order), so the
// confirmation engine and the audio label handling never run at the same
// moment for one table. Different nodes still run in parallel.
//
// Used by mqttClient.js (every telemetry/status message) and by
// telemetryService.ingestAudioClip (storing a clip's label). Without the
// second one, a label could be stored between the engine reading the labels
// and the incident starting to wait for one, and then never be used.

const queues = new Map();

/**
 * Runs `task` after every earlier task for `nodeId` has finished. Returns a
 * promise with the task's result (or its error). A failed task does not stop
 * the tasks queued after it.
 */
export function runInNodeQueue(nodeId, task) {
  const key = nodeId.toLowerCase(); // table lookup is case-insensitive
  const previous = queues.get(key) || Promise.resolve();
  const result = previous.then(task);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

/** Drain work accepted before the broker connection closed. */
export function drainNodeQueues() {
  return Promise.all(queues.values());
}
