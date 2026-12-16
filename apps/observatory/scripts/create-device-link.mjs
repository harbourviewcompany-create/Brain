// Run only in a trusted administrative terminal with the existing production
// operator environment loaded. Never save the output to logs, issues or source.
import { createHmac, randomBytes } from "node:crypto";

const origin = "https://brain-seven-puce.vercel.app";
const accessKey = process.env.OBSERVATORY_ACCESS_KEY?.trim();
const secret = process.env.OBSERVATORY_SESSION_SECRET?.trim();
if (!accessKey || !secret) {
  console.error("Load the existing production operator environment in a private terminal.");
  process.exit(1);
}
const expiry = String(Math.floor(Date.now() / 1000) + 300);
const nonce = randomBytes(16).toString("base64url");
const signature = createHmac("sha256", secret)
  .update(JSON.stringify(["device-link-v1", origin, expiry, nonce, accessKey]))
  .digest("base64url");
process.stdout.write(origin + "/login#device=" + [expiry, nonce, signature].join(".") + "\n");
