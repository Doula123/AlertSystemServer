# Bike incident server: reporting and cancellation

The TTGO reports a warning to Render, and a button press requests cancellation
of that same incident. This milestone implements checklist items 1 and 2. Email,
the dashboard and persistent setup calibration are still pending.

## Set up the existing Render service

1. Push the updated server files to the connected `AlertSystemServer` repository.
2. In Render, open the service's **Environment** settings and add
   **DEVICE_API_KEY**. Use the value after `DEVICE_API_KEY=` in your local `.env`
   file; the matching value is already in the TTGO sketch. Keep `.env` private.
3. Keep Build Command `npm install`, Start Command `npm start`, and Health Check
   Path `/health`. Save the environment change and deploy the updated code.
4. Open `https://alertsystemserver.onrender.com/health`. It should include
   `"apiVersion":3` and `"incidentApiReady":true`.
5. Upload firmware v2.6, arm normally, wait for READY, and send `t`. Briefly press
   the button while the server window is active. It should stop the buzzer immediately;
   Serial Monitor then reports the server's cancellation outcome.

`t` creates a labelled `manual_test` record. A qualifying automatic detection
creates `suspected_fall`. Neither sends email in this version.

## Run and test locally

Use Node 22. Run `npm start` in this folder; it loads `.env` if present.
Run `npm test` for storage, deadline, retry, authentication and real HTTP tests.
The server uses Node's built-in libraries; no external packages are required.

The files have three jobs: `server.js` handles HTTP, `incidents.js` stores and
updates records, and `incidents.test.js` checks the behavior.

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
redeployment. Durable storage and reliable email delivery remain to be added
before the complete alert workflow is finished. No paid service is provisioned
by this code. Free services can also sleep; open `/health` before the first
physical test to wake the service.

An uncancelled record is reported as `expired` when inspected after its deadline;
there is no notification timer or email sender yet. Every record explicitly says
`"notificationStatus":"not_implemented"`.

References: [Render web services](https://render.com/docs/web-services),
[Render filesystem persistence](https://render.com/docs/disks),
[free service behavior](https://render.com/docs/free).
