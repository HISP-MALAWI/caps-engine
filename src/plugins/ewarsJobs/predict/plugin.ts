import { definePlugin } from "@/shared/handlers/plugin.ts";
import { ewarsPredictConfigSchema } from "../schemas/config.ts";

export default definePlugin({
  key: "ewars-predict",
  displayName: "EWARS prediction",
  description:
    "Builds a prospective weekly CSV from DHIS2 analytics, submits an EWARS prediction job, waits for its snapshot, and imports mapped predictions into DHIS2",
  tags: ["ewars", "prediction", "dhis2"],
  outputs: {
    fields: [
      { key: "imported", label: "Values imported", type: "number" },
      { key: "updated", label: "Values updated", type: "number" },
      { key: "conflicts", label: "Import conflicts", type: "number" },
      { key: "skipped", label: "Null predictions skipped", type: "number" },
    ],
  },
  schemas: { config: ewarsPredictConfigSchema },
  load: async () => (await import("./index.ts")).ewarsPredict,
});
