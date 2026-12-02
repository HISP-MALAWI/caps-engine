import { definePlugin } from "@/shared/handlers/plugin.ts";
import { ewarsTrainConfigSchema } from "../schemas/config.ts";

export default definePlugin({
  key: "ewars-train",
  displayName: "EWARS model training",
  description:
    "Builds weekly EWARS training files from DHIS2 analytics and org-unit geometry, submits a training job, waits, and saves the completed result",
  tags: ["ewars", "training", "dhis2"],
  outputs: {
    fields: [
      { key: "districts", label: "Districts", type: "number" },
      { key: "periods", label: "Weekly periods", type: "number" },
    ],
  },
  schemas: { config: ewarsTrainConfigSchema },
  load: async () => (await import("./index.ts")).ewarsTrain,
});
