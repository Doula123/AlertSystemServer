import { createServer } from "node:http";

// Render supplies PORT. On your computer, the default is 3000.
const port = Number(process.env.PORT || 3000);

const server = createServer((request, response) => {
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");

  // Opening /health checks that the server can receive and answer a request.
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200);
    response.end(JSON.stringify({ status: "ok", service: "bike-incident-server" }));
    return;
  }

  response.writeHead(404);
  response.end(JSON.stringify({ error: "Not found. Use GET /health." }));
});

// 0.0.0.0 lets Render forward requests to this server.
server.listen(port, "0.0.0.0", () => {
  console.log(`Bike incident test server listening on port ${server.address().port}`);
});
