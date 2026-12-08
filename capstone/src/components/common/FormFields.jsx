import { useId, useState } from "react";
import { DB_UNIT } from "../../utils/formatting";
import { PH_PREFIX, phDigitsInput } from "../../utils/validation";

// Shared form controls. Each one has a label linked to the input (good for
// screen readers and for tapping the label on phones) and can show an
// error message under the field.

function Field({ id, label, hint, error, children }) {
  return (
    <div className="form-group">
      {label && <label className="form-label" htmlFor={id}>{label}</label>}
      {children}
      {error ? <small className="field-error" id={`${id}-error`}>{error}</small> : hint && <div className="form-hint">{hint}</div>}
    </div>
  );
}

// A password field gets an eye button to show or hide what was typed.
export function Input({ label, hint, error, onChange, type = "text", ...props }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const isPassword = type === "password";
  const input = (
    <input
      id={id}
      className="form-input"
      type={isPassword && shown ? "text" : type}
      aria-invalid={error ? "true" : undefined}
      aria-describedby={error ? `${id}-error` : undefined}
      onChange={e => onChange(e.target.value)}
      {...props}
    />
  );
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      {isPassword ? (
        <div className="password-field">
          {input}
          <button
            type="button"
            className="password-toggle"
            onClick={() => setShown(s => !s)}
            aria-label={shown ? "Hide password" : "Show password"}
            aria-pressed={shown}
            aria-controls={id}
            title={shown ? "Hide password" : "Show password"}
            disabled={props.disabled}
          >
            <i className={`ti ${shown ? "ti-eye-off" : "ti-eye"}`} aria-hidden="true" />
          </button>
        </div>
      ) : input}
    </Field>
  );
}

// Philippine contact number: a fixed "+63" in front of a box that keeps
// only the 10 digits after it (pasting "+63 917..." or "0917..." works too).
export function PhoneInput({ label, hint = "+63 and 10 digits, e.g. 9171234567", error, digits, onChange, ...props }) {
  const id = useId();
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <div className="phone-field">
        <span className="phone-prefix" aria-hidden="true">{PH_PREFIX}</span>
        <input
          id={id}
          className="form-input"
          type="tel"
          inputMode="numeric"
          autoComplete="tel-national"
          placeholder="9171234567"
          value={digits}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={e => onChange(phDigitsInput(e.target.value))}
          {...props}
        />
      </div>
    </Field>
  );
}

export function Select({ label, hint, error, value, onChange, options, ...props }) {
  const id = useId();
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <select id={id} className="form-select" value={value} onChange={e => onChange(e.target.value)} aria-invalid={error ? "true" : undefined} {...props}>
        {options.map(option => {
          const opt = typeof option === "object" ? option : { value: option, label: option };
          return <option key={opt.value} value={opt.value}>{opt.label}</option>;
        })}
      </select>
    </Field>
  );
}

export function Textarea({ label, hint, error, value, onChange, ...props }) {
  const id = useId();
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <textarea id={id} className="form-textarea" value={value} onChange={e => onChange(e.target.value)} {...props} />
    </Field>
  );
}

export function Slider({ label, hint, min, max, step = 1, value, onChange, unit = DB_UNIT }) {
  const id = useId();
  return (
    <Field id={id} label={label} hint={hint}>
      <div className="slider-wrap">
        <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(Number(e.target.value))} />
        <span className="slider-val">{value} {unit}</span>
      </div>
    </Field>
  );
}
