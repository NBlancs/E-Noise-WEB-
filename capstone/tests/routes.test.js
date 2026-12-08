// Route rules of the website (src/utils/routes.js). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { PATHS, LEGACY_REDIRECTS, homeFor, loginFor, afterLogin, redirectForWrongRole, isClientPath } from "../src/utils/routes.js";

test("the client login is the first screen; admins sign in at /admin/login", () => {
  assert.equal(PATHS.clientLogin, "/");
  assert.equal(PATHS.adminLogin, "/admin/login");
  assert.equal(loginFor("client"), "/");
  assert.equal(loginFor("admin"), "/admin/login");
});

test("a valid session goes straight to that role's dashboard", () => {
  assert.equal(homeFor("client"), "/client/dashboard");
  assert.equal(homeFor("admin"), "/overview");
});

test("old addresses and email links still land on the right page", () => {
  assert.equal(LEGACY_REDIRECTS["/login"], "/admin/login");
  assert.equal(LEGACY_REDIRECTS["/register"], "/admin/register");
  assert.equal(LEGACY_REDIRECTS["/verify-email"], "/admin/verify-email", "admin verification emails sent before this version");
  assert.equal(LEGACY_REDIRECTS["/client/login"], "/");
  assert.equal(LEGACY_REDIRECTS["/client/verify-email"], "/client/set-password");
  // The server builds these links (authService.js, clientService.js); the website must have both pages.
  assert.equal(PATHS.adminVerifyEmail, "/admin/verify-email");
  assert.equal(PATHS.clientSetPassword, "/client/set-password");
  // Reset links built by passwordRecoveryService.js.
  assert.equal(PATHS.adminResetPassword, "/admin/reset-password");
  assert.equal(PATHS.clientResetPassword, "/client/reset-password");
});

test("after signing in, a password reset page is never the destination", () => {
  for (const page of [PATHS.clientForgotPassword, PATHS.clientResetPassword, PATHS.adminForgotPassword, PATHS.adminResetPassword]) {
    assert.equal(afterLogin("client", page), "/client/dashboard");
    assert.equal(afterLogin("admin", page), "/overview");
  }
});

test("admin pages reject clients and client pages reject admins, also for a typed URL", () => {
  assert.equal(redirectForWrongRole("client", "admin"), "/client/dashboard");
  assert.equal(redirectForWrongRole("admin", "client"), "/overview");
  assert.equal(redirectForWrongRole("admin", "admin"), null);
  assert.equal(redirectForWrongRole("client", "client"), null);
});

test("after signing in, only a page of your own role is restored", () => {
  assert.equal(afterLogin("client", "/client/violations"), "/client/violations");
  assert.equal(afterLogin("client", "/incidents"), "/client/dashboard", "a client is never sent to an admin page");
  assert.equal(afterLogin("admin", "/incidents"), "/incidents");
  assert.equal(afterLogin("admin", "/client/profile"), "/overview", "an admin is never sent to a client page");
  assert.equal(afterLogin("admin", "/"), "/overview");
  assert.equal(afterLogin("client", undefined), "/client/dashboard");
  assert.equal(afterLogin("admin", "/admin/login"), "/overview");
  assert.equal(afterLogin("client", "https://evil.example"), "/client/dashboard");
  assert.equal(isClientPath("/client"), true);
  assert.equal(isClientPath("/clients"), false);
});
