import { mcsdk } from "mcsdk";

const logged = await mcsdk.log.info("example.started", { file: "main.ts" });

console.log(logged.isOk() ? `logged as span ${logged.value.span}` : `not logged: ${logged.error.kind}`);
