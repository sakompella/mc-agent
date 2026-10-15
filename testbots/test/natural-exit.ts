import { parseBotName } from "../src/bot-name.ts";
import { joinServer } from "../src/test-bot.ts";
import { startLocalServer } from "./local-server.ts";

const name = parseBotName("tb_alpha").unwrap();

const server = await startLocalServer();

const bot = (await joinServer({ host: "127.0.0.1", port: server.port }, name)).unwrap();

await bot.leave();

await bot.leave();

server.close();

const refused = await joinServer({ host: "127.0.0.1", port: 1 }, name, 2_000);

if (refused.isOk()) throw new Error("expected the connection to be refused");
