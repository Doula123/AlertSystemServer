const $ = (id) => document.getElementById(id);
let setupSubmitting = false, setupRequestId = 0;
let contactDirty = false, contactSubmitting = false;
let snapshot = null, receivedAt = 0, lastSuccess = null, connected = false, polling = false, signedIn = false;
let generation = 0;
const states = {
  disarmed: ["Disarmed", "Hold the device button for 5 seconds to arm."],
  calibrating: ["Calibrating", "Keep the mounted device upright and steady."],
  filling_history: ["Filling history", "Collecting recent movement before monitoring."],
  monitoring: ["Monitoring", "Watching for possible incidents."],
  evaluating: ["Checking motion", "Evaluating a possible incident for 5 seconds."],
  warning: ["Warning", "Press the device button to request cancellation."],
  fault: ["Sensor fault", "Check the sensor and its wiring."],
};
const phones = {
  bluetooth_off: ["Unavailable", "Bluetooth is not running on the device."],
  disconnected: ["Unavailable", "Connect your phone and enable location sharing."],
  waiting: ["Waiting for location", "Phone connected; waiting for a valid location packet."],
  available: ["Available", "A recent location packet was received from the phone."],
  stale: ["Unavailable", "The device has not received a recent location packet."],
};
const emails = {
  waiting: ["Waiting", "Email waits until the cancellation deadline has passed."],
  sending: ["Sending", "The server is requesting the email notification."],
  accepted: ["Accepted by email service", "The sending service accepted the email. Check the recipient’s inbox to confirm delivery."],
  failed: ["Sending failed", "The email service rejected the request."],
  unknown: ["Outcome unconfirmed", "The server could not confirm whether the email request succeeded."],
  cancelled: ["Not sent · cancelled", "The server accepted cancellation before the deadline."],
  disabled: ["Not enabled", "Email sending was not enabled for this incident."],
  not_implemented: ["Not enabled", "This incident was recorded before email sending was enabled."],
  no_recipient: ["Not sent · no contact", "No contact email was saved for this incident. Save a contact for future alerts."],
};
const text = (id, value) => { $(id).textContent = value; };
const dateText = (ms) => Number.isFinite(ms) ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "medium" }) : "—";
const ageText = (ms) => ms < 60000 ? `${Math.floor(ms / 1000)}s ago` : ms < 3600000 ? `${Math.floor(ms / 60000)}m ago` : `${Math.floor(ms / 3600000)}h ago`;

async function api(path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(path, { method: body === undefined ? "GET" : "POST",
      credentials: "same-origin", cache: "no-store", signal: controller.signal,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json", "X-Dashboard-Request": "1" }, body: JSON.stringify(body) }) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || "Request failed."), { status: response.status });
    return result;
  } finally { clearTimeout(timeout); }
}

function showLogin(message = "") {
  signedIn = false; generation++; snapshot = null; lastSuccess = null; connected = false;
  $("dashboard").hidden = true; $("sign-out").hidden = true; $("login-panel").hidden = false;
  $("password").value = "";
  $("contact-email").value = ""; contactDirty = false; text("contact-message", "");
  $("upright-confirmed").checked = false; text("setup-message", "");
  text("login-message", message);
  $("map-link").removeAttribute("href");
  for (const id of ["location-title", "location-detail", "incident-reference", "device-id", "incident-time", "deadline-value", "impact-value", "tilt-value"]) text(id, "");
}
function showDashboard() {
  const newlyOpened = !signedIn;
  signedIn = true; $("login-panel").hidden = true; $("dashboard").hidden = false; $("sign-out").hidden = false;
  $("password").value = "";
  if (newlyOpened) window.scrollTo(0, 0);
}

async function refresh() {
  if (polling) return;
  polling = true;
  const currentGeneration = generation;
  $("refresh-button").disabled = true;
  try {
    const data = await api("/api/dashboard");
    if (generation !== currentGeneration) return;
    snapshot = data; receivedAt = performance.now(); lastSuccess = Date.now(); connected = true;
    showDashboard(); $("fetch-error").hidden = true; render();
  } catch (error) {
    if (generation !== currentGeneration) return;
    if (error.status === 401) showLogin(signedIn ? "Your session ended. Please sign in again." : "");
    else if (!signedIn) text("login-message", "Unable to reach the server. Please try again.");
    else {
      connected = false; $("fetch-error").hidden = false;
      text("fetch-error", "The page cannot reach the server. Last received values are shown; current device and incident status are unconfirmed.");
      render();
    }
  } finally { polling = false; $("refresh-button").disabled = false; }
}

function render() {
  if (!snapshot || !signedIn) return;
  const { device, latestIncident: incident } = snapshot;
  const elapsed = Math.max(0, performance.now() - receivedAt);
  const age = device.ageMs === null ? null : device.ageMs + elapsed;
  const online = connected && age !== null && age < device.offlineAfterMs;
  const report = device.lastReport;
  const banner = $("connection-banner");
  banner.className = `connection-banner ${!connected || age === null ? "unknown" : online ? "" : "offline"}`;
  $("dashboard").classList.toggle("stale", !online);
  text("device-id", device.deviceId);
  text("connection-label", !connected ? "Server connection lost" : age === null ? "Waiting for the device" : online ? "Device online" : "Device offline");
  text("connection-detail", age === null ? "No device status has reached this server yet." :
    `Last device update ${ageText(age)}${online ? " · communicating through the LoRa bridge" : " · values below are last known"}`);
  text("refresh-note", lastSuccess ? `Page updated ${new Date(lastSuccess).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Updating");
  const state = states[report?.operatingState] || ["Unknown", "Waiting for the first device report."];
  text("operating-state", state[0]);
  text("operating-detail", report && !online ? "Last reported state. Current operation is unconfirmed." :
    report?.operatingState === "disarmed" && report.setupVersion === 1 && !report.calibrationReady
      ? "Complete setup calibration on this page before arming." : state[1]);
  const phone = phones[report?.phoneLocation] || ["Unknown", "Waiting for the first device report."];
  text("phone-state", report && !online ? `Last: ${phone[0]}` : phone[0]);
  text("phone-detail", report && !online ? "Phone availability has not been confirmed by a recent update." : phone[1]);
  text("buzzer-state", !report ? "Unknown" : `${online ? "" : "Last: "}${report.buzzerOn ? "Buzzer on" : "Buzzer off"}`);
  text("calibration-state", !report ? "Calibration status unknown." : `${online ? "" : "Last report: "}${report.calibrationReady ? "Orientation reference ready." : "Orientation reference not ready."}`);
  renderSetup(report, online, age);
  renderContact();
  $("email-disabled").hidden = snapshot.emailConfigured;
  $("incident-empty").hidden = !!incident; $("incident-content").hidden = !incident; $("incident-kind").hidden = !incident;
  text("incident-heading", incident ? "Latest reported event" : "No incidents reported");
  if (!incident) return;
  text("incident-kind", incident.kind === "manual_test" ? "Manual test" : "Automatic detection");
  const remaining = Math.max(0, incident.remainingMs - elapsed);
  let outcome, detail;
  if (incident.status === "cancelled") { outcome = "Cancelled"; detail = "The server accepted cancellation before its deadline."; }
  else if (incident.status === "expired") { outcome = "Cancellation window ended"; detail = "No cancellation was accepted before the deadline. See the email result below."; }
  else {
    outcome = !connected ? "Last result: Pending" : remaining > 0 ? `Cancellation window · ${Math.ceil(remaining / 1000)}s` : "Awaiting server update";
    detail = !connected ? "The latest incident result is unconfirmed." : remaining > 0 ? "Press the device button to request cancellation. The server decides whether it arrives in time." : "The displayed countdown has elapsed. Waiting for the server’s latest result.";
  }
  text("incident-status", outcome); $("incident-status").className = `outcome-label ${incident.status}`;
  text("incident-detail", detail);
  const email = incident.status === "expired" && incident.notificationStatus === "waiting"
    ? ["Queued for sending", "The cancellation window ended; the email is queued for sending."]
    : emails[incident.notificationStatus] || ["Unknown", "No email result is available for this incident."];
  text("email-result", email[0]); text("email-detail", `${connected ? "" : "Last reported result. "}${email[1]}`);
  text("incident-time", dateText(incident.receivedAtMs)); text("incident-reference", incident.incidentId);
  text("impact-value", `${incident.peakDeviationG.toFixed(3)} g`); text("tilt-value", `${incident.tiltDegrees.toFixed(1)}°`);
  text("deadline-value", dateText(incident.deadlineMs));
  const location = incident.location;
  $("map-link").hidden = !location;
  text("location-title", location ? `${location.latitude.toFixed(6)}, ${location.longitude.toFixed(6)}` : "Phone location unavailable");
  text("location-detail", location ? "The phone location saved when this warning started. This is a snapshot, not live tracking." : "No location was included when this incident started. Later phone updates do not change this incident.");
  if (location) $("map-link").href = `https://maps.google.com/?q=${location.latitude.toFixed(6)},${location.longitude.toFixed(6)}`;
  else $("map-link").removeAttribute("href");
}

function renderContact() {
  const contact = snapshot.contact;
  if (!contactDirty && !contactSubmitting && document.activeElement !== $("contact-email"))
    $("contact-email").value = contact?.recipientEmail || "";
  $("contact-save").disabled = !connected || contactSubmitting;
  $("contact-email").disabled = contactSubmitting;
  text("contact-status", !connected ? "Server connection lost. The saved contact cannot currently be confirmed." :
    !contact?.recipientEmail ? "Save a contact email before testing alerts. Detection and cancellation still work without a contact." :
    `Saved contact: ${contact.recipientEmail}. ${snapshot.storageMode === "postgres" ? "Saved across server restarts." : "Local storage only."}`);
}
$("contact-email").addEventListener("input", () => {
  contactDirty = true; text("contact-message", ""); $("contact-message").classList.remove("success");
});
$("contact-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (contactSubmitting || !signedIn || !connected) return;
  contactSubmitting = true; const version = generation;
  text("contact-message", "Saving contact…"); $("contact-message").classList.remove("success"); renderContact();
  try {
    const data = await api("/api/dashboard/contact", { recipientEmail: $("contact-email").value });
    if (generation !== version || !signedIn) return;
    snapshot.contact = data.contact; contactDirty = false;
    $("contact-email").value = data.contact.recipientEmail;
    // A concurrent poll might contain the pre-save value. Ignore that old snapshot.
    generation++;
    text("contact-message", "Contact saved. New incidents will use this address.");
    $("contact-message").classList.add("success");
  } catch (error) {
    if (generation === version && signedIn) {
      if (error.status === 401) showLogin("Your session ended. Sign in to save the contact.");
      else text("contact-message", error.status ? error.message : "Save result unconfirmed. Refresh and check the saved contact before trying again.");
    }
  } finally { contactSubmitting = false; if (signedIn && snapshot) renderContact(); }
});

const setupResults = {
  queued: "Request queued. Keep the mounted bicycle upright and still; waiting for the TTGO.",
  measuring: "Calibrating on the TTGO. Keep the mounted bicycle upright and still.",
  saved: "The TTGO confirmed that the upright reference was saved. Hold its button for five seconds to arm.",
  rejected: "Calibration was not started. Disarm the device, release its button and wait for incident communication to finish.",
  timed_out: "No steady reading was obtained within 20 seconds. Keep the assembly still and try again. Any previous reference is retained.",
  save_failed: "The TTGO could not confirm saving to flash. Check the device and retry. The previous reference remains in use.",
  sensor_fault: "Calibration stopped because of a sensor fault. Check the sensor and reset the TTGO.",
  interrupted: "The device restarted before this request completed. Check its saved-reference status and retry if needed.",
  unconfirmed: "The request result was not confirmed in time. Check the device and its latest saved-reference status before retrying."
};
function renderSetup(report, online, age) {
  const c = snapshot.calibration;
  const busy = c && ["queued", "measuring"].includes(c.status);
  if (c?.id === setupRequestId && !busy && !setupSubmitting) { text("setup-message", ""); setupRequestId = 0; }
  const supported = report?.setupVersion === 1;
  const canStart = online && age <= 30000 && supported && report.operatingState === "disarmed" &&
    !report.buzzerOn && report.pendingIncidents === 0 && !busy && !setupSubmitting;
  const unavailable = setupSubmitting ? "Sending your calibration request. Please wait." :
    !connected ? "Calibration is unavailable because the page cannot reach the server. Reconnect and refresh the page." :
    !report ? "Waiting for a device update. Power on the bike detector and LoRa bridge, and connect the bridge to Wi-Fi." :
    !online || age > 30000 ? "Calibration needs a recent device update. Check that the bike detector and LoRa bridge are powered on and the bridge is connected to Wi-Fi." :
    !supported ? "Calibration needs updated firmware on the bike detector and LoRa bridge. Upload the saved-calibration update, then wait for a new device report." :
    busy || report.operatingState === "calibrating" ? "Calibration is already in progress. Keep the bicycle upright and still, and wait for confirmation." :
    report.operatingState === "fault" ? "Calibration is unavailable because the device reports a sensor fault. Check the accelerometer connection and reset the bike TTGO." :
    report.operatingState === "warning" || report.buzzerOn ? "Finish or cancel the active warning before calibrating." :
    report.pendingIncidents > 0 ? "Waiting for incident communication to finish. Keep the bike detector and LoRa bridge powered on, with the bridge connected to Wi-Fi." :
    report.operatingState !== "disarmed" ? "Disarm the bike device by holding its button for five seconds, then wait for the page to update." : "";
  $("calibrate-button").disabled = !canStart;
  $("upright-confirmed").disabled = !canStart;
  text("setup-unavailable", unavailable);
  $("setup-unavailable").hidden = canStart;
  $("setup-status").hidden = !report && !c;
  let message = !report ? "Waiting for device status." : !supported ? "Setup calibration is not supported by the reported firmware." :
    !online ? "Device offline. Waiting for a fresh report before setup." :
    report.operatingState === "calibrating" ? "Calibrating on the TTGO. Keep the bicycle upright and still." :
    report.calibrationReady ? "Saved upright reference ready." : "Setup required before monitoring can be armed.";
  if (c) message += " " + (setupResults[c.status] || "");
  text("setup-status", message);
  $("calibrate-button").textContent = busy ? "Calibration in progress…" : report?.calibrationReady ? "Recalibrate upright position" : "Calibrate upright position";
}
$("setup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (setupSubmitting || $("calibrate-button").disabled || !$("upright-confirmed").checked) return;
  setupSubmitting = true; const version = generation;
  text("setup-message", "Sending calibration request…"); render();
  try {
    const data = await api("/api/dashboard/calibration", { uprightConfirmed: true });
    if (generation !== version || !signedIn) return;
    snapshot.calibration = data.calibration; setupRequestId = data.calibration.id;
    $("upright-confirmed").checked = false;
    text("setup-message", "Request sent. Success will appear only after the TTGO confirms it saved the reference.");
    render();
  } catch (error) {
    if (generation === version && signedIn) text("setup-message", error.status ? error.message : "Request result unknown. Refresh status before trying again.");
  } finally { setupSubmitting = false; if (signedIn) render(); }
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault(); $("login-button").disabled = true; text("login-message", "Signing in…");
  try { await api("/api/dashboard/login", { password: $("password").value }); generation++; showDashboard(); await refresh(); }
  catch (error) { text("login-message", error.status ? error.message : "Unable to reach the server. Please try again."); }
  finally { $("password").value = ""; $("login-button").disabled = false; }
});
$("sign-out").addEventListener("click", async () => {
  $("sign-out").disabled = true;
  try { await api("/api/dashboard/logout", {}); showLogin("Signed out."); }
  catch { $("fetch-error").hidden = false; text("fetch-error", "Could not sign out of the server. Please reconnect and try again."); }
  finally { $("sign-out").disabled = false; }
});
$("refresh-button").addEventListener("click", refresh);
document.addEventListener("visibilitychange", () => { if (!document.hidden && signedIn) void refresh(); });
setInterval(() => { if (signedIn && !document.hidden) void refresh(); }, 5000);
setInterval(render, 1000);
void refresh();
