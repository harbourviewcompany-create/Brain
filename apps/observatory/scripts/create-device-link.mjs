// Run only in a trusted administrative terminal with the existing production
// operator environment loaded. Never save the output to logs, issues or source.
import { createHmac, randomBytes } from "node:crypto";

const origin = "https://brain-seven-puce.vercel.app";
const accessKey = process.env.OBSERVATORY_ACCESS_KEY?.trim();
if (!accessKey || !/^[A-Za-z0-9_-]{43,}$/.test(accessKey)) {
  console.error("Load the existing high-entropy production operator credential in a private terminal.");
  process.exit(1);
}
const expiry = String(Math.floor(Date.now() / 1000) + 300);
const nonce = randomBytes(16).toString("base64url");
const signature = createHmac("sha256", accessKey)
  .update(JSON.stringify(["device-link-operator-v2", origin, expiry, nonce]))
  .digest("base64url");
process.stdout.write(origin + "/login#device=" + [expiry, nonce, signature].join(".") + "\n");
