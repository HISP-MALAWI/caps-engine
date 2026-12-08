import { StepPermanentError, type StepHandler } from "@/services/worker/types/service.ts";
import { assertEwarsApiConfigured } from "../client.ts";
import { waitForEwarsJob } from "../jobs.ts";
import { ewarsPollConfigSchema } from "../schemas/config.ts";

function isJobInput(input: unknown): input is { jobId: string } {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    "jobId" in input &&
    typeof input.jobId === "string" &&
    input.jobId.trim().length > 0
  );
}

export const ewarsPoll: StepHandler = {
  async execute(ctx) {
    const parsed = ewarsPollConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new StepPermanentError(`Invalid ewars-poll config: ${parsed.error.message}`);
    }
    if (!isJobInput(ctx.input)) {
      throw new StepPermanentError("EWARS poll requires a jobId from the previous step");
    }
    try {
      assertEwarsApiConfigured();
    } catch (error) {
      throw new StepPermanentError(error instanceof Error ? error.message : String(error));
    }

    const envelope = await waitForEwarsJob(ctx, ctx.input.jobId, "job", parsed.data.polling);
    return {
      jobId: envelope.job_id,
      type: envelope.type,
      status: envelope.status,
      result: envelope.result,
    };
  },
};
