import { connect, createServer } from "node:net";

const port = 4096;
const server = Bun.spawn(
  ["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(port), "--log-level", "info"],
  {
    stdio: ["ignore", "inherit", "inherit"],
  },
);
createServer((client) => {
  const upstream = connect(port, "127.0.0.1");
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.pipe(upstream).pipe(client);
}).listen("/run/eval/sock/server.sock");
process.on("SIGTERM", () => server.kill());
process.exit(await server.exited);
