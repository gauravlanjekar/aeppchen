import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { alert, warnBeforeExpiry } from "../src/alerts.ts";

const logged = (work: () => void) => {
  const log = mock.method(console, "error", () => {});
  try { work(); return log.mock.calls.map((c) => String(c.arguments[0])); } finally { log.mock.restore(); }
};

test("an admin is reminded before the client secret expires, once a day at most", () => {
  const days: number[] = [];
  for (let day = 0; day < 45; day++) {
    const messages = logged(() => {
      for (let minute = 2; minute < 24 * 60; minute += 5) warnBeforeExpiry("2027-06-30", new Date(Date.UTC(2027, 4, 20 + day, 0, minute)));
    });
    assert.ok(messages.length <= 1);
    if (messages.length) days.push(day);
  }
  // From 20 May: 30, 14, 7, 3, 2 and 1 days before, on the day itself, and every day after it.
  assert.deepEqual(days, [11, 27, 34, 38, 39, 40, 41, 42, 43, 44]);
  assert.deepEqual(logged(() => warnBeforeExpiry(undefined, new Date(Date.UTC(2027, 0, 1, 3, 2)))), []);
});

test("T-007 #11: a fault of the data service is logged after the words ALERT data:", () => {
  assert.deepEqual(logged(() => alert("data", "x")), ["ALERT data: x"]);
});

test("Terraform listens for the words that are logged", () => {
  const terraform = readFileSync(new URL("../../../infra/terraform/alerts.tf", import.meta.url), "utf8");
  assert.ok(terraform.includes('pattern        = "\\"ALERT ${each.key}:\\""'));
  for (const [kind, lambda] of [["login", "control_plane"], ["secret-expiry", "control_plane"], ["data", "data"]] as const) {
    assert.match(logged(() => alert(kind, "x"))[0]!, new RegExp(`^ALERT ${kind}:`));
    // In the log of the Lambda that writes them.
    assert.match(terraform, new RegExp(`^    ${kind} = \\{\\n +log_group += aws_cloudwatch_log_group\\.${lambda}\\.name$`, "m"));
  }
});
