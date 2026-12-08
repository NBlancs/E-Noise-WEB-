// Contact numbers: "+63" followed by exactly 10 digits (same rule as the server).
import { test } from "node:test";
import assert from "node:assert/strict";
import { phDigits, phDigitsInput, phContactIssue, phContact } from "../src/utils/validation.js";

test("a full number is read from the usual ways people write it", () => {
  for (const raw of ["+639171234567", "+63 917 123 4567", "639171234567", "09171234567", "0917-123-4567", "9171234567"]) {
    assert.equal(phDigits(raw), "9171234567", raw);
  }
  for (const raw of ["", "0917", "+63917123456", "+6391712345678", "+1 917 123 4567", "0917-OLD"]) {
    assert.equal(phDigits(raw), null, raw);
  }
});

test("the digits box keeps at most 10 digits and drops everything else", () => {
  assert.equal(phDigitsInput("917"), "917");
  assert.equal(phDigitsInput("91a7"), "917");
  assert.equal(phDigitsInput("917123456789"), "9171234567");
  assert.equal(phDigitsInput("+63 917 123 4567"), "9171234567", "pasting the full number keeps the right digits");
});

test("exactly 10 digits, or none (the number is optional)", () => {
  assert.equal(phContactIssue(""), null);
  assert.equal(phContactIssue("9171234567"), null);
  assert.match(phContactIssue("917123456"), /10 digits/);
  assert.equal(phContact("9171234567"), "+639171234567");
  assert.equal(phContact(""), "");
});
