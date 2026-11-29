# Saved setup calibration (v3.4 / BIK4 / API 7)

Deploy this server and upload **both** updated sketches: `ProjectTest` on the bike and
`BikeLoRaBridge` on the bridge. BIK4 packets are 100 bytes; a BIK3 board cannot
communicate with a BIK4 board. No Wi-Fi/API/pairing credentials were changed.

1. Keep the device securely mounted, the bicycle upright and still, and monitoring disarmed.
2. Sign into the webpage, wait for a fresh device report, confirm the upright checkbox and click Calibrate.
3. The next normal status exchange carries the request through the bridge. The TTGO checks that it is disarmed, healthy, with its button released and no pending incidents.
4. It obtains one steady second of acceleration (up to 20 seconds to settle), writes a versioned reference into ESP32 NVS with Preferences, and verifies the write. The webpage reports success only after the matching result returns.
5. Hold the device button for five seconds to arm. Arming fills five seconds of recent history using the saved reference. Disarming, reset and ordinary power loss retain it. Recalibrate after remounting.

A failed recalibration keeps the previous reference. Erasing all flash removes it.
A fresh device with no valid saved reference cannot arm. The device cannot tell
whether the bicycle really is upright: correct mounting/setup remains the user’s responsibility.

Commands require an authenticated dashboard session and same-origin request. They
are tied to the current bike boot, repeated safely, and expire after 60 seconds.
The device rejects old status replies and duplicate calibration requests. Commands
are intentionally not resumed after either server or bike restart. Server command
tracking is temporary; the actual reference lives on the TTGO. Incident/settings
database persistence and editable email recipients remain separate pending work.

Physical checks still needed: first setup; reset and arm while tilted without
changing the reference; explicit recalibration; refusal while armed/offline; and
the normal incident/cancellation/email flow with both updated boards.

# Private web dashboard

The existing Render service now serves the dashboard at `/`. Set a separate
`DASHBOARD_PASSWORD` (at least 12 characters) in Render's Environment settings,
then sign in using that password. Do not use the TTGO's device API key as the
dashboard password. The dashboard alone needs no firmware change; saved setup calibration requires the two firmware uploads above. No EmailJS template change is needed for calibration.

The page shows device connection, last reported operating state, phone-location
availability, buzzer/calibration status, and the most recent incident with its
email outcome and location link. It refreshes every 5 seconds. Device status
is offline after 60 seconds without a report; old state/location availability
is labelled as last known. A browser/server connection failure is separate from
an offline device. Incident locations are fixed snapshots, not live tracking.
Email-service acceptance is not a delivery receipt.

`dashboard.js` implements a separate login, snapshot endpoint and authenticated setup request.
The three files in `public/` are plain HTML, CSS and browser JavaScript. Session
cookies are HttpOnly, Secure and SameSite=Strict, expire after 8 hours, and are
invalidated by sign-out or server restart. The password stays in server environment
configuration. Nothing in the public files contains credentials or incident data.
The device API still requires its existing `X-Device-Key`; a dashboard login cannot
create/cancel incidents. Password guesses are limited to 10 failures per minute
for this single-user prototype. The existing server timer runs independently of
the webpage. Tests use fake data/email senders.

Recipient editing and final email-result retrieval on the TTGO remain separate features.
The dashboard observes operation and now supports setup calibration;
the physical button still arms/disarms and requests cancellation. Incident storage
still has the deployment limitations documented below.

## Device status update — API 6

The existing incident/location/email endpoints remain supported. `POST /devices/bike-001/status` and `GET /devices/bike-001/status` use `X-Device-Key` authentication. The webpage uses its separate dashboard session endpoint; the device API key is never embedded in browser code.

POST body (the bridge builds this automatically):

```json
{"deviceId":"bike-001","bootId":"1234567890abcdef","sequence":7,"uptimeMs":15000,"operatingState":"monitoring","phoneLocation":"available","calibrationReady":true,"buzzerOn":false,"pendingIncidents":0}
```

Operating states: `disarmed`, `calibrating`, `filling_history`, `monitoring`, `evaluating`, `warning`, `fault`. Phone states: `bluetooth_off`, `disconnected`, `waiting`, `available`, `stale`. The status describes the latest device observation, not phone GPS accuracy. It contains no live coordinates. Incident location remains a separate frozen snapshot.

GET returns `deviceId`, `online`, `lastSeenAtMs`, `ageMs`, `serverTimeMs`, `offlineAfterMs: 60000`, and `lastReport` (null before the first report). `lastReport` contains the fields above. Keep it labelled last-known if offline. Online means a fresh device report arrived through the whole LoRa/bridge/Internet path within the last 60 seconds; it is not a guarantee of immediate reachability.

The bike sends status every 15 seconds and after changes (minimum 2-second spacing). An active incident's ordinary retry includes the latest status as `deviceStatus` in `POST /incidents`, avoiding an additional heartbeat. Such a snapshot is optional for old HTTPS clients. A heartbeat cannot create an incident, reset a cancellation deadline or send email. `devices.js` contains validation, ordering and freshness logic; live state is in RAM, so a server restart starts unknown instead of falsely online.

Increasing status sequences apply across all packets from a bike boot. Duplicate/older reports do not refresh last-seen or replace current state, and delayed reports from up to 32 retired boot IDs are ignored. This is limited prototype ordering, not durable anti-replay protection across server restarts. Old status attached to a valid cancellation never blocks cancellation. GET/POST return `X-Device-Boot-Id` and `X-Device-Status-Sequence` for the latest stored report; the bridge checks them before acknowledging a heartbeat. Status does not fetch final email outcome to the TTGO. BIK4 status replies now carry setup calibration commands as described above.

Deploy API 6 first, then upload BIK3/v3.2 on both TTGOs. `/health` includes `deviceStatusSupported: true`, `deviceStatusIntervalMs: 15000`, and `deviceOfflineAfterMs: 60000`. Sources installed locally are not automatically deployed to Render. Run `npm test`; tests use fake email sending. Test actual hardware separately, including no-incidents-while-disarmed, online/offline recovery, warning cancellation and sampling gaps under BLE/LoRa activity.

# Phone location update — API 5

Incident reports now accept optional `location: { latitude, longitude, receivedAgeMs }`, or `null`/an omitted field when no location is available. Coordinates must be finite and in range; reception age is an integer from 0 to 60000 ms. The TTGO captures these fields once at warning creation. Retries must keep the same snapshot for the same incident ID; changed coordinates/age are rejected with 409 rather than moving an existing incident.

Authenticated incident reads include the stored snapshot. `X-Location-Status` is `included` or `unavailable`. `/health` reports `apiVersion: 6` and `phoneLocationSupported: true`. The existing cancellation timer and email behaviour are unchanged. Old clients without location remain supported.

The email includes the phone coordinates and a Google Maps link, or says location unavailable. `receivedAgeMs` describes how long before warning creation the BLE packet arrived, not when GPS measured the position. The email identifies the position as a phone-reported snapshot with unknown measurement time/accuracy. It is not live tracking. The existing EmailJS `{{message}}` template is sufficient.

Deploy this server update before uploading the matching BIK3 bridge and v3.2 detector. Source changes alone do not update Render. No live email is sent by the test suite. Durable server storage and recipient configuration remain pending.

The documentation below describes the existing incident/email API; references to API 4 are from the previous milestone.

# Bike incident server: reporting, cancellation and email

The TTGO reports a warning to Render, and a button press requests cancellation
of that same incident. After its 15-second cancellation deadline, the server can
request an alert through EmailJS using your connected Gmail account. The web
dashboard and persistent setup calibration are described above.

## Set up the existing Render service

1. Push the updated server files to the connected `AlertSystemServer` repository.
2. In Render, open the service's **Environment** settings and add
   **DEVICE_API_KEY**. Use the value after `DEVICE_API_KEY=` in your local `.env`
   file; the matching value is already in the TTGO sketch. Keep `.env` private.
3. Keep Build Command `npm install`, Start Command `npm start`, and Health Check
   Path `/health`. Save the environment change and deploy the updated code.
4. Open `https://alertsystemserver.onrender.com/health`. It should include
   `"apiVersion":6` and `"incidentApiReady":true`.
5. Upload firmware v3.2, arm normally, wait for READY, and send `t`. Briefly press
   the button while the server window is active. It should stop the buzzer immediately;
   Serial Monitor then reports the server's cancellation outcome.

`t` creates a labelled `manual_test` record. A qualifying automatic detection
creates `suspected_fall`. Either can send an email after expiry if email is configured.
The manual-test email is clearly labelled TEST.

## EmailJS setup (no purchased domain)

1. Create a free EmailJS account and connect Gmail under **Email Services**.
   Confirm that its service test email arrives. This verifies the provider connection,
   not yet the complete TTGO-to-server alert workflow.
2. Under **Email Templates**, create and save one alert template:
   - Subject: `[Bike project] {{alert_title}}`
   - Message body: `{{message}}` (plain text, or place it in a paragraph in the editor).
   - To Email: your own email address for initial tests; later your chosen contact.
   - From Name: `Bike Incident Detector`; From Email: **Use Default Email Address**.
   - Leave Reply-To, CC and BCC empty; no auto-reply template is needed.
3. In EmailJS **Account > Security**, allow API requests for non-browser applications.
   This allows the Render server to make the HTTPS request. If you enable private-key
   authentication, also supply its private key using the setting below.
4. In Render **AlertSystemServer > Environment**, add:
   - `EMAILJS_SERVICE_ID`: from Email Services.
   - `EMAILJS_TEMPLATE_ID`: from the saved template's settings.
   - `EMAILJS_PUBLIC_KEY`: from EmailJS Account.
   - `EMAILJS_PRIVATE_KEY`: only if private-key authentication is enabled in EmailJS.
   Keep these settings on the server; don't put them in the TTGO or GitHub.
   Keep the existing `DEVICE_API_KEY` unchanged. Save and redeploy.
5. `/health` should show `"emailConfigured":true`. This means settings are present;
   a successful incident email is still needed to verify they work.

The recipient is currently fixed in the EmailJS template, not taken from a request
sent by the TTGO. Changing it through the project webpage is a later feature.
For local testing, use the same environment setting names in the ignored `.env`.
No email settings means new records have `notificationStatus: "disabled"`.
Old disabled/legacy test records are never sent retroactively when email is enabled.

### Test the complete alert path

1. Open `/health` to wake Render and confirm API 6 and email configuration. Upload
   firmware v3.2, power the LoRa bridge with Wi-Fi, arm the device and wait for READY.
2. Send `t`, then press the button while the server countdown is active. Expect
   cancellation accepted and no alert email for that incident ID.
3. After READY returns, send `t` and do not cancel. The server should log
   `EMAIL <id>: SENDING` after its deadline, followed by `ACCEPTED (HTTP 200)`.
   Check your inbox/spam folder for a TEST email with the same incident ID.
4. `accepted` means EmailJS acknowledged the send, not proof of inbox delivery.
   A local buzzer timeout alone is not proof that the server sent an email.
5. In a local test configuration, use an invalid EmailJS key to verify a failed
   request is reported without claiming success. Restore valid settings afterward.

The server checks due emails every second, so the request normally begins within
about one second after the 15-second deadline, while the process is running.
Email arrival can take longer. No webpage needs to remain open for this timer.
The current firmware does not yet poll the final email result; inspect Render logs,
EmailJS history, the inbox, or authenticated `GET /incidents/ID`.

## How the email code works

`email.js` has two parts: `createEmailSender()` builds the message and makes one
HTTPS request using Node's built-in `fetch`; `EmailNotifier.tick()` finds an expired,
uncancelled incident and records the send attempt before making that request.
`server.js` calls it once per second. No extra npm package is needed.

Notification states are `waiting`, `sending`, `accepted`, `failed`, `unknown`,
`cancelled` and `disabled`. An explicit provider rejection is `failed`; a network
timeout or interrupted send is `unknown`, because the email may already have been
sent. This prototype does not automatically retry email attempts: inspect EmailJS
history before deciding whether another test is needed. Retried TTGO reports never
restart the deadline or resend an already attempted email while its record exists.
Requests are spaced at least one second apart to respect EmailJS's API limit.

## Run and test locally

Use Node 22. Run `npm start` in this folder; it loads `.env` if present.
Run `npm test` for storage, deadline, retry, authentication and real HTTP tests.
The server uses Node's built-in libraries; no external packages are required.

`server.js` handles HTTP and starts the email timer; `incidents.js` stores records
and applies cancellation deadlines; `email.js` handles notification attempts.
The two test files check these behaviors with a fake email provider, so `npm test`
does not send real emails or use account credentials.

## Requests and replies

All incident routes require the `X-Device-Key` header. `/health` is public.

- `POST /incidents`: save one incident; HTTP 201 for a new record, 200 for a retry.
- `POST /incidents/ID/cancel`: HTTP 200 if cancelled, 409 if the deadline has
  passed, or 404 if the record does not exist. Send `{}` as the JSON body.
- `GET /incidents/ID`: inspect that record (useful for testing and later status polling).

Creation sends these fields:

```json
{
  "incidentId": "1234567890abcdef00000001",
  "deviceId": "bike-001",
  "kind": "manual_test",
  "cancelRequested": false,
  "peakDeviationG": 0,
  "tiltDegrees": 0
}
```

The ID is generated once by the TTGO from a random boot ID and event counter;
retries and cancellation keep using it. Server replies include the same ID,
status, receive time, cancellation deadline, cancellation time, metrics, current
server time (`serverTimeMs`) and time left (`remainingMs`).
`X-Incident-Id`, `X-Incident-Status` and `X-Cancellation-Remaining-Ms` response
headers let the firmware validate the incident acknowledgement and follow its
countdown without parsing JSON. Closed records report zero remaining time. Deadlines are
Unix milliseconds on the server clock.
`notificationStatus` and the `X-Notification-Status` header expose the email result
for the same incident. API 4 preserves the existing incident status/timer headers.

## Timing and failure behavior

The server starts a **15-second cancellation window on first receipt**. It owns
the deadline; the client cannot select or extend it. Any legacy
`warningRemainingMs` request field is ignored. Retries of an existing ID retain
the first deadline. Replies calculate current status and time left immediately
before sending, so a delayed retry can report an already expired incident.

The TTGO starts buzzing immediately, then follows the server's returned time left.
It subtracts time spent processing/queuing the reply, but response transit time is
not measured; the local countdown is approximate. The server is authoritative
about whether a cancellation arrives in time.

Before the first valid acknowledgement, the TTGO shows "waiting for server" and
keeps buzzing until a button press or a server reply. There is no independent
15-second timer during an outage. The button stops the buzzer immediately and
queues cancellation; it never waits for the reply. Once the server deadline is
known, its local countdown continues even if Wi-Fi disconnects. Late replies for
cancelled or different local warnings cannot turn the buzzer back on.

Cancellation arriving at or after the server deadline is too late. A repeated
cancellation of an already cancelled record is accepted. Cancellation made before
any successful upload can be recorded in the first report. The server never
reopens a cancelled or expired record. A restarted server cannot reconstruct a
missing record from a cancellation request alone; that returns 404.

Firmware keeps local sensing and the button running while its background sender
waits for HTTP. It retains up to four pending incidents in RAM, retries temporary
failures, reports permanent errors, and never silently overwrites a pending ID.
A TTGO reset loses its RAM outbox. Server HTTP 401 means the keys differ; 503 can
mean the server key has not been configured or the prototype's storage is full.

## Storage and next milestone

Records are written to `data/incidents.json` before acknowledging them. The path
can be changed with `DATA_FILE`. A file write failure returns an error and is
not reported as a successful save. The small prototype is limited to 1000 records
and one server process.

**Render Free storage is temporary.** Its file can disappear on restart or
redeployment. Losing records also loses pending alerts and duplicate suppression.
Durable storage remains pending. No paid service is provisioned by this code.
Free services can sleep; the email timer cannot run while the process is stopped
or asleep. Open `/health` before the first physical test to wake the service.
This is a single-process demonstration, not an always-available emergency service.
If a waiting record survives a restart, it can be sent late; the message includes
the original receipt time and deadline. A send interrupted by restart is marked
unknown and is not automatically repeated.

References: [Render web services](https://render.com/docs/web-services),
[Render filesystem persistence](https://render.com/docs/disks),
[free service behavior](https://render.com/docs/free),
[EmailJS send API](https://www.emailjs.com/docs/rest-api/send/),
[EmailJS server access](https://github.com/emailjs-com/emailjs-nodejs),
[EmailJS templates](https://www.emailjs.com/docs/tutorial/creating-email-template/).
