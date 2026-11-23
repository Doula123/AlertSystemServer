# Bike incident server: first connection test

This small Node.js server responds to `GET /health` with:

```json
{"status":"ok","service":"bike-incident-server"}
```

It checks request/reply communication. Incident storage, cancellation deadlines,
email notifications, the dashboard and calibration commands come later.
It uses Node's built-in HTTP library and has no external dependencies.

## Run on your computer

Open a terminal in this folder and run `npm start`.
Visit `http://localhost:3000/health`. Press Ctrl+C in the terminal to stop it.

## Put this test server on Render

1. Create a GitHub repository containing the files from **this folder only**.
   The Arduino sketch is separate and currently contains your Wi-Fi password.
2. In Render, choose **New → Web Service** and connect that repository.
3. Choose **Node** as the language. Leave Root Directory empty if these files
   are at the repository root.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. Health Check Path: `/health`
7. The Free instance is sufficient for this initial connection test.
8. After deployment, open `https://YOUR-SERVICE.onrender.com/health` using
   the actual URL Render gives you. The JSON above should appear.

Then we can give that URL to the TTGO and print the server's response in Serial
Monitor. The TTGO sketch has not yet been changed to send server requests.

Free Render services sleep after 15 minutes without inbound traffic and may take
time to wake. This matters for later deadline/email work: a reliable notification
deadline cannot depend on an in-memory timer surviving service restarts or sleep.
That behavior is outside this first connection test.

References: [Render web services](https://render.com/docs/web-services),
[Node version configuration](https://render.com/docs/node-version),
[free service behavior](https://render.com/docs/free),
[Node HTTP API](https://nodejs.org/api/http.html).
