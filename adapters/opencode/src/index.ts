import { server } from "./v1.ts";
import { setup } from "./v2.ts";

/** OpenCode 2 reads "id" and "setup". OpenCode 1 reads "server". */
export default { id: "herd", setup, server };
