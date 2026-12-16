import { connectLocal } from "@casediff/adapters/firebase";
import { createApi } from "./index.js";

const firebase = connectLocal();
const app = await createApi(firebase);
app.addHook("onClose", async () => firebase.close());
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close();
  });
}
const address = await app.listen({ host: "127.0.0.1", port: 3000 });
console.log(`CaseDiff local API · ${address}/openapi.json`);
