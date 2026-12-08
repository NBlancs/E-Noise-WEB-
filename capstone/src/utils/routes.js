// Where each kind of user starts and signs in. Plain functions (no React),
// so they can be tested with `npm test` (node --test) in capstone/.
//
// The client login is the home page ("/"); the admin pages have their own
// sign-in at /admin/login. The server checks the role on every request; these
// rules only decide which page the browser shows.

export const PATHS = {
  clientLogin: "/",
  clientRegister: "/client/register",
  clientSetPassword: "/client/set-password",
  clientForgotPassword: "/client/forgot-password",
  clientResetPassword: "/client/reset-password",
  clientHome: "/client/dashboard",
  adminLogin: "/admin/login",
  adminRegister: "/admin/register",
  adminVerifyEmail: "/admin/verify-email",
  adminForgotPassword: "/admin/forgot-password",
  adminResetPassword: "/admin/reset-password",
  adminHome: "/overview"
};

// Old addresses (bookmarks, emails sent before this version) -> new ones.
// The query string (e.g. ?token=...) is kept by the redirect.
export const LEGACY_REDIRECTS = {
  "/login": PATHS.adminLogin,
  "/register": PATHS.adminRegister,
  "/verify-email": PATHS.adminVerifyEmail,
  "/client/login": PATHS.clientLogin,
  "/client/verify-email": PATHS.clientSetPassword
};

/** The dashboard for a signed-in role ("admin" | "client"). */
export function homeFor(role) {
  return role === "client" ? PATHS.clientHome : PATHS.adminHome;
}

/** The sign-in page that protects pages of `role`. */
export function loginFor(role) {
  return role === "client" ? PATHS.clientLogin : PATHS.adminLogin;
}

export function isClientPath(pathname = "") {
  return pathname === "/client" || pathname.startsWith("/client/");
}

const SIGN_IN_PAGES = new Set([
  PATHS.clientLogin, PATHS.clientRegister, PATHS.clientSetPassword, PATHS.adminLogin, PATHS.adminRegister, PATHS.adminVerifyEmail,
  PATHS.clientForgotPassword, PATHS.clientResetPassword, PATHS.adminForgotPassword, PATHS.adminResetPassword,
  ...Object.keys(LEGACY_REDIRECTS)
]);

/**
 * After signing in: back to the page the user asked for, but only if it
 * belongs to their role (a client is never sent to an admin page, or the
 * reverse) and isn't a sign-in page. Otherwise their own dashboard.
 */
export function afterLogin(role, requested) {
  if (typeof requested !== "string" || !requested.startsWith("/") || SIGN_IN_PAGES.has(requested)) return homeFor(role);
  return isClientPath(requested) === (role === "client") ? requested : homeFor(role);
}

/**
 * A signed-in user opened a page of the other role (e.g. typed the URL):
 * where to send them instead. null = they may stay.
 */
export function redirectForWrongRole(currentRole, pageRole) {
  if (!currentRole || currentRole === pageRole) return null;
  return homeFor(currentRole);
}
