import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

type Scope = {
  user: string;
  prompt: string;
  ratio: string;
  apiKey: string;
  secret?: string;
};

// Pixel Router deduplicates a submission only within the original API key.
// Bind the credential inside the MAC, never in the browser-visible payload.
function sign(scope: Scope, payload: string) {
  const { user, prompt, ratio, apiKey, secret } = scope;
  if (!apiKey.startsWith("pr_live_"))
    throw Error("Set a live PIXELROUTER_API_KEY");
  return createHmac("sha256", secret || apiKey)
    .update(
      JSON.stringify(["pixelrouter", apiKey, user, prompt, ratio, payload]),
    )
    .digest();
}

export function issueTicket(scope: Scope, model: string) {
  const payload = randomUUID() + ":" + model;
  return sign(scope, payload).toString("hex") + ":" + payload;
}

export function ticketModel(scope: Scope, ticket: string) {
  if (!/^[a-f0-9]{64}:[a-f0-9-]{36}:.+$/.test(ticket)) return;
  const payload = ticket.slice(65);
  if (
    timingSafeEqual(
      sign(scope, payload),
      Buffer.from(ticket.slice(0, 64), "hex"),
    )
  )
    return payload.slice(37);
}
