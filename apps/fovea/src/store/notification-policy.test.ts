import { expect, test } from "nsh/test";
import { NotificationPolicy } from "./notification-policy";

test("notification policy de-duplicates ids and enforces the sliding budget", () => {
  const policy = new NotificationPolicy();
  const start = 1_000_000;
  expect(policy.allow("permission:1", start)).toBe(true);
  expect(policy.allow("permission:1", start + 1000)).toBe(false);
  expect(policy.allow("permission:2", start + 1000)).toBe(true);
  expect(policy.allow("permission:3", start + 2000)).toBe(true);
  expect(policy.allow("permission:4", start + 3000)).toBe(false);
  expect(policy.allow("permission:4", start + 61_000)).toBe(true);
  expect(policy.allow("permission:1", start + 11 * 60_000)).toBe(true);
});
