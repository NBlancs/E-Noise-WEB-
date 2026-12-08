import { LOGO_FULL } from "../brand/Brand";

// Centered card used by every sign-in / registration / email-link page:
// a big faint E-Noise logo fills the page background around the card
// (styles.css .auth-shell::before), and the small logo sits on top of the card.
// subtitle: small label above the title ("Admin", "Client"...).
// icon: optional state icon next to the title (e.g. ti-mail).
export function AuthLayout({ subtitle, icon, title, intro, children, onSubmit }) {
  const content = (
    <>
      <div className="auth-brand">
        <img src={LOGO_FULL} alt="E-Noise" className="auth-logo" width="122" height="100" />
      </div>
      {subtitle && <div className="auth-eyebrow">{subtitle}</div>}
      {title && <h1 className="auth-title">{icon && <i className={`ti ${icon}`} aria-hidden="true" />} {title}</h1>}
      {intro && <p className="auth-intro">{intro}</p>}
      {children}
    </>
  );
  return (
    <main className="auth-shell">
      {onSubmit
        ? <form className="auth-card" onSubmit={onSubmit} noValidate>{content}</form>
        : <div className="auth-card">{content}</div>}
    </main>
  );
}
