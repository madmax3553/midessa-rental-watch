import type { AppConfig } from "./types.ts";

export async function sendResendEmail(
  config: AppConfig,
  payload: { subject: string; html: string; text: string }
): Promise<void> {
  const { resendApiKey, resendFrom, emailTo } = config.secrets;
  if (!resendApiKey || !emailTo) {
    console.log("[email] Skipped: RESEND_API_KEY or EMAIL_TO not set in .env");
    return;
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: resendFrom,
      to: [emailTo],
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend API error (${res.status}): ${body.slice(0, 300)}`);
  }

  console.log(`[email] Sent digest to ${emailTo} via Resend`);
}

export async function sendNtfyPush(
  config: AppConfig,
  payload: { title: string; message: string; clickUrl?: string; priority?: string }
): Promise<void> {
  const { ntfyServer, ntfyTopic, ntfyToken } = config.secrets;
  if (!ntfyTopic) {
    console.log("[ntfy] Skipped: NTFY_TOPIC not set in .env");
    return;
  }

  const headers: Record<string, string> = {
    Title: payload.title,
    Priority: payload.priority ?? "default",
    Tags: "house",
  };
  if (payload.clickUrl) headers.Click = payload.clickUrl;
  if (ntfyToken) headers.Authorization = `Bearer ${ntfyToken}`;

  const res = await fetch(`${ntfyServer}/${encodeURIComponent(ntfyTopic)}`, {
    method: "POST",
    headers,
    body: payload.message,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`ntfy error (${res.status}): ${body.slice(0, 300)}`);
  }

  console.log(`[ntfy] Pushed alert to ${ntfyServer}/${ntfyTopic}`);
}
