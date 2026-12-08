import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Input } from "../components/common/FormFields";
import { AuthLayout } from "../components/common/AuthLayout";
import { LoadingState } from "../components/common/UiStates";
import { authApi } from "../services/auth";
import { clientApi } from "../services/client";
import { passwordIssue } from "../utils/validation";
import { PATHS } from "../utils/routes";

// Opened from the "Forgot password" email: choose a new password. The link
// works once and expires after 1 hour. role is "client" or "admin".
export default function ResetPassword({ role = "client" }) {
  const isAdmin = role === "admin";
  const api = isAdmin ? authApi : clientApi;
  const signIn = isAdmin ? PATHS.adminLogin : PATHS.clientLogin;
  const forgot = isAdmin ? PATHS.adminForgotPassword : PATHS.clientForgotPassword;
  const subtitle = isAdmin ? "Admin" : "Client";

  const [params] = useSearchParams();
  const token = params.get("token") || "";
  const checked = useRef({ token: null, promise: null });
  const [state, setState] = useState("checking"); // checking | valid | invalid | expired | complete | error
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!token) return setState("invalid");
    // Check the link once per token (React runs effects twice in development).
    if (checked.current.token !== token) checked.current = { token, promise: api.checkResetLink(token) };
    let active = true;
    checked.current.promise
      .then(() => active && setState("valid"))
      .catch(err => active && setState(err.status === 410 ? "expired" : err.status === 404 ? "invalid" : "error"));
    return () => { active = false; };
  }, [token, api]);

  const submit = async event => {
    event.preventDefault();
    const errors = {};
    const issue = passwordIssue(password);
    if (issue) errors.password = issue;
    if (password !== confirm) errors.confirm = "Passwords do not match.";
    setFieldErrors(errors);
    setError("");
    if (Object.keys(errors).length) return;

    setSaving(true);
    try {
      await api.resetPassword(token, password);
      setState("complete");
    } catch (err) {
      if (err.status === 410) setState("expired");
      else if (err.status === 404) setState("invalid");
      else setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (state === "checking") return <AuthLayout subtitle={subtitle}><LoadingState label="Checking link..." /></AuthLayout>;

  if (state === "complete") {
    return (
      <AuthLayout subtitle={subtitle} icon="ti-circle-check" title="Password changed" intro="Sign in with your new password. Other devices were signed out.">
        <Link className="btn btn-primary btn-block" to={signIn}>Sign in</Link>
      </AuthLayout>
    );
  }

  if (state !== "valid") {
    const title = state === "expired" ? "Reset link expired" : state === "error" ? "Couldn't check this link" : "Reset link is invalid";
    const intro = state === "error" ? "Server unreachable. Try again in a minute." : "Links work once and expire after 1 hour. Ask for a new one.";
    return (
      <AuthLayout subtitle={subtitle} icon="ti-alert-triangle" title={title} intro={intro}>
        <Link className="btn btn-primary btn-block" to={forgot}>Send a new link</Link>
        <div className="auth-switch"><Link to={signIn}>Back to sign in</Link></div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout subtitle={subtitle} icon="ti-lock" title="Choose a new password" onSubmit={submit}>
      <Input label="New password" type="password" autoComplete="new-password" value={password} onChange={setPassword} hint="At least 8 characters." error={fieldErrors.password} required />
      <Input label="Confirm new password" type="password" autoComplete="new-password" value={confirm} onChange={setConfirm} error={fieldErrors.confirm} required />
      {error && <div className="form-error" role="alert">{error}</div>}
      <button className="btn btn-primary btn-block" disabled={saving}>{saving ? "Saving..." : "Change password"}</button>
      <div className="auth-switch"><Link to={signIn}>Cancel</Link></div>
    </AuthLayout>
  );
}
