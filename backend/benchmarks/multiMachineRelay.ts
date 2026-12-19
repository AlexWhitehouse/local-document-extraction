import { isString } from "../../shared/json";
import { createConnection, createServer, type Socket, type NetConnectOpts } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";

// Only the coordinator knows the actual Unix socket and RustFS listener.
// Authenticate before opening an upstream connection, including for fragmented hellos.
export async function relay(
  host: string,
  target: NetConnectOpts,
  options: {
    port?: number;
    accept?: string;
    send?: string;
    delayMs?: number;
  } = {},
) {
  const sockets = new Set<Socket>();
  const traffic = { connections: 0, sent: 0, received: 0 };

  const server = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());

    function connect() {
      const upstream = createConnection(target);
      traffic.connections++;
      upstream.on("error", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());

      if (options.send) upstream.write(options.send);

      function forward(source: Socket, destination: Socket, direction: "sent" | "received") {
        source.on("data", (chunk: Buffer) => {
          traffic[direction] += chunk.length;

          function write() {
            if (!destination.destroyed && !destination.write(chunk)) {
              source.pause();
              destination.once("drain", () => source.resume());
            }
          }

          if (options.delayMs) setTimeout(write, options.delayMs);
          else write();
        });
      }

      forward(client, upstream, "sent");
      forward(upstream, client, "received");
    }

    if (!options.accept) return connect();
    const expected = Buffer.from(options.accept);
    client.setTimeout(5000, () => client.destroy());

    function authenticate() {
      const hello: Buffer | null = client.read(expected.length);

      if (!hello) return;
      client.off("readable", authenticate);
      client.setTimeout(0);

      if (!timingSafeEqual(hello, expected)) return client.destroy();
      connect();
      client.resume();
    }

    client.on("readable", authenticate);
  });

  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const address = server.address();

  if (!address || isString(address)) throw new Error("Expected TCP listener");

  return {
    port: address.port,
    traffic,
    close() {
      server.close();

      for (const socket of sockets) socket.destroy();
    },
  };
}
