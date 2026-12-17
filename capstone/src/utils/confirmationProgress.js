// Older servers and demo tables expose timestamps instead of progress_seconds.
// Never advance a frozen sensor from the browser's wall clock.
export function confirmationProgress(m) {
  if (Number.isFinite(m.progress_seconds)) return m.progress_seconds;
  const elapsed = Math.floor((Date.parse(m.last_loud_at) - Date.parse(m.since)) / 1000);
  return Number.isFinite(elapsed) ? Math.max(0, Math.min(elapsed, m.loud_seconds ?? elapsed)) : 0;
}
