import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { operator } from "../auth/principal";
import { resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { botStatus } from "../db/schema";
import { saveSlack } from "../modules/slack";
import { resetDatabase } from "../test/helpers";
import { Bot, otherBotAlive } from "./bot";

beforeEach(async () => {
  await resetDatabase();
});

describe("otherBotAlive", () => {
  it("counts other bot processes that reported recently and are connected or connecting", async () => {
    const now = Date.now();
    const report = (instanceId: string, state: string, secondsAgo: number) => ({
      instanceId,
      state,
      startedAt: new Date(now - 600_000),
      lastHeartbeatAt: new Date(now - secondsAgo * 1000),
    });
    const db = getDb();
    await db.insert(botStatus).values([report("me", "connected", 1), report("stopped", "disconnected", 1)]);
    expect(await otherBotAlive(db, "me", now)).toBe(false);

    await db.insert(botStatus).values(report("crashed", "connected", 90));
    expect(await otherBotAlive(db, "me", now)).toBe(false);

    await db.insert(botStatus).values(report("running", "connecting", 10));
    expect(await otherBotAlive(db, "me", now)).toBe(true);
  });
});

/** Slack's part of a Socket Mode connection; `open` holds the app token of every open connection. */
async function startSocketMode() {
  const open = new Map<Duplex, string>();
  const server = http.createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    const token = String(request.headers.authorization).replace("Bearer ", "");
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({ ok: true, user_id: "UBOT", url: `ws://127.0.0.1:${port}/?token=${token}` }),
    );
  });
  server.on("upgrade", (request, socket: Duplex) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const hello = Buffer.from(JSON.stringify({ type: "hello" }));
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
    open.set(socket, new URL(request.url!, "http://localhost").searchParams.get("token")!);
    socket.on("data", (frame: Buffer) => {
      // The close frame (opcode 8) is answered; then the connection ends.
      if ((frame[0]! & 15) !== 8) return;
      open.delete(socket);
      socket.end(Buffer.from([0x88, 2, 3, 232]));
    });
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
    tokens: () => [...open.values()],
    stop: () => {
      for (const socket of open.keys()) socket.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("Slack connection", () => {
  let slack: Awaited<ReturnType<typeof startSocketMode>>;
  let bot: Bot;

  beforeEach(async () => {
    slack = await startSocketMode();
    process.env.SLACK_API_URL = slack.url;
    resetConfigForTests();
    bot = new Bot();
  });
  afterEach(async () => {
    await bot.stop();
    slack.stop();
    delete process.env.SLACK_API_URL;
    resetConfigForTests();
  });

  it("reconnects when the Slack tokens change", async () => {
    const admin = operator("test");
    await saveSlack(admin, { botToken: "xoxb-old-token-1", appToken: "xapp-old-token-1" });
    await bot.start();
    await vi.waitFor(() => expect(slack.tokens()).toEqual(["xapp-old-token-1"]), 5_000);

    await saveSlack(admin, { botToken: "xoxb-new-token-2", appToken: "xapp-new-token-2" });
    await vi.waitFor(() => expect(slack.tokens()).toEqual(["xapp-new-token-2"]), 10_000);
  }, 20_000);
});
