/** Terraform turns log lines that start this way into emails. Keep the words in step with infra/terraform/alerts.tf. */
export const alert = (kind: "login" | "secret-expiry" | "data", message: string) => console.error(`ALERT ${kind}: ${message}`);

/** The scheduled job runs every 5 minutes. This picks one run a day. */
export const isDailyRun = (time: Date) => time.getUTCHours() === 3 && time.getUTCMinutes() < 5;

const WARN_DAYS = [30, 14, 7, 3, 2, 1, 0];

/** `expires` is the date an admin entered, such as 2027-06-30. */
export function warnBeforeExpiry(expires: string | undefined, now: Date) {
  if (!expires || !isDailyRun(now)) return;
  const days = Math.ceil((Date.parse(expires) - now.getTime()) / 86_400_000);
  if (days < 0 || WARN_DAYS.includes(days)) {
    alert("secret-expiry", `the login provider's client secret ${days < 0 ? "expired" : "expires"} on ${expires}`);
  }
}
