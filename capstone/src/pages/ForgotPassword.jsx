import { useState } from "react";
import { Link } from "react-router-dom";
import { Input } from "../components/common/FormFields";
import { AuthLayout } from "../components/common/AuthLayout";
import { authApi } from "../services/auth";
import { clientApi } from "../services/client";
import { isValidEmail } from "../utils/validation";
import { PATHS } from "../utils/routes";

// "Forgot password": emails a one-time link to choose a new password.
// role is "client" or "admin". The answer is the same whether or not the
// email has an account.
export default function ForgotPassword({ role = "client" }) {
  const isAdmin = role === "admin";
  const api = isAdmin ? authApi : clientApi;
  const signIn = isAdmin ? PATHS.adminLogin : PATHS.clientLogin;
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);

  const submit = async event => {
    event.preventDefault();
    if (!isValidEmail(email)) return setError("Enter a valid email address.");
    setError("");
    setSending(true);
    try {
      await api.forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  if (sent) {
    return (
      <AuthLayout subtitle={isAdmin ? "Admin" : "Client"} icon="ti-mail" title="Check your email"
        intro={`If ${email.trim()} has an account, we sent a link to choose a new password. It expires in 1 hour.`}>
        <div className="alert alert-info">No email after a few minutes? Check your spam folder, or try again.</div>
        <button type="button" className="btn btn-block" onClick={() => setSent(false)}>Try again</button>
        <div className="auth-switch"><Link to={signIn}>Back to sign in</Link></div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout subtitle={isAdmin ? "Admin" : "Client"} title="Forgot password" intro="Enter your email and we'll send you a link to choose a new password." onSubmit={submit}>
      <Input label="Email" type="email" autoComplete="email" value={email} onChange={setEmail} required />
      {error && <div className="form-error" role="alert">{error}</div>}
      <button className="btn btn-primary btn-block" disabled={sending}>{sending ? "Sending..." : "Send reset link"}</button>
      <div className="auth-switch"><Link to={signIn}>Back to sign in</Link></div>
    </AuthLayout>
  );
}
