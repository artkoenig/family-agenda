import { createServer, type Server, type Socket } from "node:net";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectPostgres, type PostgresConnection } from "../src";

/**
 * Just enough of a Postgres server for the driver: accepts every connection, answers every query
 * with no rows, and can shut down its open connections the way Postgres does when it restarts.
 */
function fakePostgres(): { server: Server; restart(): void } {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let started = false;
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const header = started ? 1 : 0;
        if (buffered.length < header + 4) return;
        const length = buffered.readInt32BE(header);
        if (buffered.length < header + length) return;
        const type = started ? String.fromCharCode(buffered[0] ?? 0) : "startup";
        buffered = buffered.subarray(header + length);
        if (type === "startup") {
          started = true;
          socket.write(Buffer.concat([message("R", int32(0)), readyForQuery()]));
        } else if (type === "Q") {
          socket.write(Buffer.concat([message("C", cString("SELECT 0")), readyForQuery()]));
        } else if (type === "X") {
          socket.end();
        }
      }
    });
  });
  return {
    server,
    restart() {
      const terminating = message("E", Buffer.concat([field("S", "FATAL"), field("C", "57P01"), field("M", "terminating connection due to administrator command"), Buffer.from([0])]));
      for (const socket of sockets) socket.end(terminating);
    },
  };
}

const int32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
const cString = (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([0])]);
const field = (code: string, text: string) => Buffer.concat([Buffer.from(code), cString(text)]);
const message = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const readyForQuery = () => message("Z", Buffer.from("I"));

const servers: Server[] = [];
const connections: PostgresConnection[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function listening(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("The fake Postgres has no port.");
  return address.port;
}

describe("a connection to Postgres", () => {
  it("survives Postgres closing its idle connections on a restart, logs it once, and queries again", async () => {
    const postgres = fakePostgres();
    const port = await listening(postgres.server);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const connection = connectPostgres(`postgres://family:secret@127.0.0.1:${port}/family`);
      connections.push(connection);
      await connection.db.execute(sql`SELECT 1`);

      postgres.restart();
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledOnce();
      });

      expect(warn.mock.calls[0]?.[0]).toContain("terminating connection due to administrator command");
      await expect(connection.db.execute(sql`SELECT 1`)).resolves.toBeDefined();
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });
});
