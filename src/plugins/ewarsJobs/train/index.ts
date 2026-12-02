import {
  StepPermanentError,
  StepWaitingError,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import { resolvePullPeriods } from "@/services/worker/services/handlers/dhis2InstancePull/utils/periods.ts";
import { assertEwarsApiConfigured, submitTrainingJob } from "../client.ts";
import { prepareEwarsInputs, saveEwarsResult } from "../data.ts";
import { startWaitingForEwarsJob, waitForEwarsJob } from "../jobs.ts";
import { ewarsTrainConfigSchema } from "../schemas/config.ts";

export const ewarsTrain: StepHandler = {
  async execute(ctx) {
    const parsed = ewarsTrainConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new StepPermanentError(`Invalid ewars-train config: ${parsed.error.message}`);
    }
    try {
      assertEwarsApiConfigured();
    } catch (error) {
      throw new StepPermanentError(error instanceof Error ? error.message : String(error));
    }
    const config = parsed.data;
    const waitingJobId = ctx.waitState?.jobId;

    if (typeof waitingJobId !== "string" || waitingJobId.length === 0) {
      const task = await ctx.tasks.startTask("prepare-ewars-training-input");
      let input: Awaited<ReturnType<typeof prepareEwarsInputs>>;
      let geoJson: string;
      try {
        input = await prepareEwarsInputs(ctx, config, true);
        if (!input.geoJson) {
          throw new StepPermanentError("EWARS training requires district GeoJSON");
        }
        geoJson = input.geoJson;
        await task.succeed({ districts: input.districts, periods: input.periods.length });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        await task.fail(failure);
        throw error;
      }

      const submitTask = await ctx.tasks.startTask("submit-ewars-training-job", {
        districts: input.districts,
        periods: input.periods.length,
      });
      try {
        const jobId = await submitTrainingJob({
          csv: input.csv,
          geoJson,
          casesColumn: config.data.casesColumn,
          populationColumn: config.data.populationColumn,
          covariateColumns: config.data.covariates.map(({ column }) => column),
        });
        await submitTask.succeed({ jobId });
        await ctx.log("INFO", "EWARS training job submitted", { jobId });
        throw startWaitingForEwarsJob(jobId, "training", config.polling);
      } catch (error) {
        if (error instanceof StepWaitingError) throw error;
        const permanent = new StepPermanentError(
          `EWARS training submission failed; check the EWARS queue before retrying because the request may have been accepted: ${error instanceof Error ? error.message : String(error)}`
        );
        await submitTask.fail(permanent);
        throw permanent;
      }
    }

    const envelope = await waitForEwarsJob(
      ctx,
      waitingJobId,
      "training",
      config.polling
    );
    const result = envelope.result;
    if (
      typeof result !== "object" ||
      result === null ||
      !("districts" in result) ||
      !("model_generation" in result) ||
      typeof result.model_generation !== "string" ||
      result.model_generation.length === 0
    ) {
      throw new StepPermanentError(
        "Completed EWARS training result is missing districts or model_generation"
      );
    }
    const districtsValue = result.districts;
    const districts =
      Array.isArray(districtsValue)
        ? districtsValue.length
        : typeof districtsValue === "object" && districtsValue !== null
          ? Object.keys(districtsValue).length
          : null;
    if (districts === null || districts < 1) {
      throw new StepPermanentError("Completed EWARS training result has no district records");
    }
    const filename = await saveEwarsResult("ewars-training-result", envelope);
    const output = {
      jobId: envelope.job_id,
      filename,
      modelGeneration: result.model_generation,
      districts,
      periods: resolvePullPeriods(config.period).length,
    };
    await ctx.log("INFO", "EWARS training output saved", output);
    return output;
  },
};
