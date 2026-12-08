import { definePlugin } from "@/shared/handlers/plugin.ts";
import { ewarsPollConfigSchema } from "../schemas/config.ts";

export default definePlugin({
  key: "ewars-poll",
  displayName: "EWARS job poll",
  description:
    "Waits for an EWARS job started by a previous step to complete before passing its result to the next step",
  tags: ["ewars", "polling"],
  outputs: {
    fields: [
      { key: "jobId", label: "Job ID", type: "string" },
      { key: "status", label: "Status", type: "string" },
    ],
  },
  schemas: { config: ewarsPollConfigSchema },
  load: async () => (await import("./index.ts")).ewarsPoll,
});
