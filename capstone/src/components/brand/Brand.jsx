import { useEffect, useState } from "react";

// E-Noise logo pieces. Files live in public/logo/.
export const LOGO_FULL = "/logo/enoise-logo-transparent.svg";
export const LOGO_ICON = "/logo/enoise-icon.svg";

/** Icon + "E-NOISE" wordmark (sidebar, client header). compact = icon only. */
export function BrandMark({ compact = false }) {
  return (
    <div className="brand-mark" role="img" aria-label="E-Noise">
      <img src={LOGO_ICON} alt="" className="brand-icon" width="38" height="38" />
      {!compact && (
        <span className="brand-text">
          <span className="brand-word">E-NOISE</span>
          <span className="brand-tag">Noise Monitoring</span>
        </span>
      )}
    </div>
  );
}

const SPLASH_KEY = "enoise_splash_seen";
const SPLASH_MS = 1800; // fade-in, blink, ring pulse, fade-out
const REDUCED_MS = 450; // reduce motion: a quick fade only
const FADE_MS = 400;

function splashSeen() {
  try {
    return sessionStorage.getItem(SPLASH_KEY) === "1";
  } catch {
    return true;
  }
}

// Logo animation on the first visit of a browser session. It is an overlay:
// the page underneath loads and signs in at the same time, so nothing waits
// for it. A click skips it.
export function SplashScreen() {
  const [phase, setPhase] = useState(() => (splashSeen() ? "done" : "show"));
  const [reduced] = useState(() => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

  useEffect(() => {
    if (phase === "done") return undefined;
    try {
      sessionStorage.setItem(SPLASH_KEY, "1");
    } catch {
      /* no storage: it shows again next time, which is harmless */
    }
    const total = reduced ? REDUCED_MS : SPLASH_MS;
    const leave = setTimeout(() => setPhase(p => (p === "done" ? p : "leaving")), total - FADE_MS);
    const done = setTimeout(() => setPhase("done"), total);
    return () => {
      clearTimeout(leave);
      clearTimeout(done);
    };
    // Runs once: the timers are set when the splash first shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phase === "done") return null;
  return (
    <div className={`splash ${phase === "leaving" ? "is-leaving" : ""} ${reduced ? "is-reduced" : ""}`} aria-hidden="true" onClick={() => setPhase("done")}>
      <svg className="splash-logo" viewBox="60 180 960 790" role="presentation">
        <image href={LOGO_FULL} x="60" y="180" width="960" height="790" />
        {/* Eyelids: close and open once over each eye. */}
        <defs>
          <clipPath id="splash-eye-l"><circle cx="400" cy="500" r="131" /></clipPath>
          <clipPath id="splash-eye-r"><circle cx="680" cy="500" r="131" /></clipPath>
        </defs>
        <rect className="splash-lid" clipPath="url(#splash-eye-l)" x="268" y="368" width="264" height="264" />
        <rect className="splash-lid" clipPath="url(#splash-eye-r)" x="548" y="368" width="264" height="264" />
        {/* Sound rings: green, yellow, red pulse in turn. */}
        <g transform="translate(100 770) rotate(-29)" fill="none" strokeLinecap="round">
          <path className="splash-ring r1" d="M908.3 -28.3 A40 40 0 0 1 908.3 28.3" stroke="#3FA34D" />
          <path className="splash-ring r2" d="M935.2 -55.2 A78 78 0 0 1 935.2 55.2" stroke="#F5C518" />
          <path className="splash-ring r3" d="M962 -82 A116 116 0 0 1 962 82" stroke="#E0453A" />
        </g>
      </svg>
    </div>
  );
}
