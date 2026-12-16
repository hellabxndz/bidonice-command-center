import { createHmac } from "node:crypto";

/**
 * TikTok Shop request signature (as implemented by TikTok's published SDKs; verify against
 * the "Sign your API request" doc page before production):
 *   1. take all query params except `sign` and `access_token`, sorted by key
 *   2. concatenate as key+value
 *   3. prefix with the request path
 *   4. append the raw JSON body unless the request is multipart/form-data
 *   5. wrap with app_secret on both sides
 *   6. HMAC-SHA256 keyed with app_secret, hex encoded
 */
export function signRequest(args: {
  appSecret: string;
  path: string;
  query: Record<string, string | number | undefined>;
  body?: string;
  multipart?: boolean;
}): string {
  const keys = Object.keys(args.query)
    .filter((k) => k !== "sign" && k !== "access_token" && args.query[k] !== undefined)
    .sort();
  let input = args.path + keys.map((k) => `${k}${args.query[k]}`).join("");
  if (!args.multipart && args.body) input += args.body;
  input = args.appSecret + input + args.appSecret;
  return createHmac("sha256", args.appSecret).update(input).digest("hex");
}
