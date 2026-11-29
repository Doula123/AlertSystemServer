// EmailJS sends using the Gmail account and recipient configured in its dashboard.
// HTTPS works on Render Free; no SMTP library or extra package is needed.
export function createEmailSender(env = process.env, request = fetch) {
  const service = env.EMAILJS_SERVICE_ID?.trim();
  const template = env.EMAILJS_TEMPLATE_ID?.trim();
  const publicKey = env.EMAILJS_PUBLIC_KEY?.trim();
  const privateKey = env.EMAILJS_PRIVATE_KEY?.trim();
  if (!service && !template && !publicKey && !privateKey) return null;
  if (!service || !template || !publicKey)
    throw new Error("Set EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID and EMAILJS_PUBLIC_KEY together.");

  return async (incident) => {
    const manual = incident.kind === "manual_test";
    const location = incident.location;
    const positionText = location ? [
      `Last phone-reported location: ${location.latitude.toFixed(6)}, ${location.longitude.toFixed(6)}`,
      `View location: https://maps.google.com/?q=${location.latitude.toFixed(6)},${location.longitude.toFixed(6)}`,
      "This is a location snapshot from the phone, not live tracking. It may not be the rider's current location.",
    ].join("\n") : "Phone location unavailable when the warning started.";
    const body = {
      service_id: service, template_id: template, user_id: publicKey,
      ...(privateKey ? { accessToken: privateKey } : {}),
      template_params: {
        alert_title: manual ? "TEST alert - cancellation window ended" : "Possible bicycle incident",
        message: [
          manual ? "This is a manual test of the SOEN 422 bicycle incident prototype." :
            "Your bicycle device reported a possible fall.",
          "The server did not receive a cancellation before its 15-second deadline.",
          manual ? "This is a test message; no action is required." : "Please check on the rider.",
          `Time recorded by the server (UTC): ${new Date(incident.receivedAtMs).toISOString()}`,
          positionText,
          "This prototype does not confirm a crash or contact emergency services.",
          `Device: ${incident.deviceId}\nIncident reference: ${incident.incidentId}`,
        ].join("\n\n"),
      },
    };
    try {
      const response = await request("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
      const text = (await response.text()).trim();
      if (response.status === 200 && (text === "OK" || text === '"OK"'))
        return { notificationStatus: "accepted", notificationHttpStatus: 200 };
      // Do not copy provider response bodies into logs; they may include account details.
      return {
        notificationStatus: response.status >= 400 && response.status < 500 ? "failed" : "unknown",
        notificationHttpStatus: response.status,
      };
    } catch {
      // A lost reply cannot tell us whether the email was sent. Do not blindly resend it.
      return { notificationStatus: "unknown", notificationHttpStatus: null };
    }
  };
}

export class EmailNotifier {
  constructor(store, sendEmail, log = console.log) {
    this.store = store;
    this.sendEmail = sendEmail;
    this.log = log;
    this.busy = false;
    this.nextAttemptMs = 0;
    // Restart during a send: its outcome is unknown. Check EmailJS history manually.
    for (const record of store.records.values()) {
      if (record.notificationStatus === "sending") {
        store.save({ ...record, notificationStatus: "unknown" });
        log(`EMAIL ${record.incidentId}: UNKNOWN after restart; check EmailJS history.`);
      }
    }
  }

  async tick() {
    if (!this.sendEmail || this.busy || this.store.now() < this.nextAttemptMs) return;
    const due = [...this.store.records.values()].find((record) =>
      record.notificationStatus === "waiting" && this.store.current(record).status === "expired");
    if (!due) return;

    this.busy = true;
    try {
      // Claim on disk BEFORE the network call. Repeated ticks/incident reports cannot resend it.
      const claimed = this.store.save({ ...due, status: "expired", notificationStatus: "sending",
        notificationAttemptAtMs: this.store.now() });
      this.log(`EMAIL ${due.incidentId}: SENDING after cancellation deadline.`);
      const result = await this.sendEmail(claimed);
      const current = this.store.records.get(due.incidentId);
      this.store.save({ ...current, ...result, notificationFinishedAtMs: this.store.now() });
      this.log(`EMAIL ${due.incidentId}: ${result.notificationStatus.toUpperCase()}` +
        (result.notificationHttpStatus ? ` (HTTP ${result.notificationHttpStatus})` : "") +
        (result.notificationStatus === "accepted" ? " - provider accepted; check recipient inbox." :
          " - check EmailJS history/settings; no automatic resend."));
    } catch {
      // If saving failed after sending, the stored 'sending' claim prevents another attempt.
      this.log(`EMAIL ${due.incidentId}: processing/storage error; check incident status and EmailJS history.`);
    } finally {
      this.nextAttemptMs = this.store.now() + 1000; // EmailJS allows one request per second.
      this.busy = false;
    }
  }
}
