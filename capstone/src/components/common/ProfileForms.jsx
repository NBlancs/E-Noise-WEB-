import { useState } from "react";
import { Input } from "./FormFields";
import { passwordIssue } from "../../utils/validation";
import { setToken } from "../../services/apiClient";

const EMPTY = { current: "", next: "", confirm: "", code: "" };

// Change-password form shared by the admin and client profile pages.
// Step 1: current + new password -> onRequestCode emails a 6-digit code.
// Step 2: the code -> onSubmit({ current_password, new_password, code }).
export function ChangePasswordForm({ onRequestCode, onSubmit }) {
  const [form, setForm] = useState(EMPTY);
  const [step, setStep] = useState("passwords"); // passwords | code
  const [errors, setErrors] = useState({});
  const [message, setMessage] = useState(null);
  const [saving, setSaving] = useState(false);
  const update = field => value => setForm(prev => ({ ...prev, [field]: value }));
  const passwords = () => ({ current_password: form.current, new_password: form.next });

  const sendCode = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const result = await onRequestCode(passwords());
      setStep("code");
      setForm(prev => ({ ...prev, code: "" }));
      setMessage({ ok: true, text: result?.message || "We emailed you a 6-digit code." });
    } catch (err) {
      setMessage({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const submit = async event => {
    event.preventDefault();
    const next = {};
    if (step === "passwords") {
      if (!form.current) next.current = "Enter your current password.";
      const issue = passwordIssue(form.next);
      if (issue) next.next = issue;
      else if (form.next === form.current) next.next = "New password must differ from the current one.";
      if (form.next !== form.confirm) next.confirm = "Passwords do not match.";
    } else if (!/^\d{6}$/.test(form.code.trim())) {
      next.code = "Enter the 6-digit code from the email.";
    }
    setErrors(next);
    if (Object.keys(next).length) return;
    if (step === "passwords") return sendCode();

    setSaving(true);
    setMessage(null);
    try {
      const result = await onSubmit({ ...passwords(), code: form.code.trim() });
      // Other devices are signed out; this session continues with a fresh token.
      if (result?.token) setToken(result.token);
      setMessage({ ok: true, text: "Password updated. Other devices were signed out." });
      setForm(EMPTY);
      setStep("passwords");
    } catch (err) {
      setMessage({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const startOver = () => {
    setStep("passwords");
    setErrors({});
    setMessage(null);
    setForm(prev => ({ ...prev, code: "" }));
  };

  const locked = step === "code";
  return (
    <form onSubmit={submit} noValidate>
      <Input label="Current password" type="password" autoComplete="current-password" value={form.current} onChange={update("current")} error={errors.current} disabled={locked} />
      <Input label="New password" type="password" autoComplete="new-password" value={form.next} onChange={update("next")} error={errors.next} hint="At least 8 characters." disabled={locked} />
      <Input label="Confirm new password" type="password" autoComplete="new-password" value={form.confirm} onChange={update("confirm")} error={errors.confirm} disabled={locked} />
      {locked && (
        <Input label="Verification code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="6-digit code"
          value={form.code} onChange={value => update("code")(value.replace(/\D/g, ""))} error={errors.code} autoFocus />
      )}
      {message && <div className={`alert ${message.ok ? "alert-success" : "alert-error"}`} role="status">{message.text}</div>}
      <div className="form-actions">
        {locked && (
          <>
            <button type="button" className="btn" onClick={startOver} disabled={saving}>Start over</button>
            <button type="button" className="btn" onClick={sendCode} disabled={saving}>Resend code</button>
          </>
        )}
        <button className="btn btn-primary" disabled={saving}>
          {saving ? (locked ? "Saving..." : "Sending code...") : locked ? "Change password" : "Send code"}
        </button>
      </div>
    </form>
  );
}
