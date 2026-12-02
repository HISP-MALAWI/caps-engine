import { chunk } from "lodash-es";
import {
  StepPermanentError,
  StepWaitingError,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import { postDataValueSet } from "@/services/worker/utils/dhis2.ts";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { groupConflicts, StepError } from "@/shared/utils/error.ts";
import {
  getEwarsDistrictMapping,
  mapEwarsPredictions,
  prepareEwarsInputs,
  saveEwarsResult,
} from "../data.ts";
import { startWaitingForEwarsJob, waitForEwarsJob } from "../jobs.ts";
import { assertEwarsApiConfigured, submitPredictionJob } from "../client.ts";
import { ewarsPredictConfigSchema } from "../schemas/config.ts";

const IMPORT_CHUNK_SIZE = 2_000;

export const ewarsPredict: StepHandler = {
  async execute(ctx) {
    const parsed = ewarsPredictConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new StepPermanentError(`Invalid ewars-predict config: ${parsed.error.message}`);
    }
    try {
      assertEwarsApiConfigured();
    } catch (error) {
      throw new StepPermanentError(error instanceof Error ? error.message : String(error));
    }
    const config = parsed.data;
    const waitingJobId = ctx.waitState?.jobId;

    if (typeof waitingJobId !== "string" || waitingJobId.length === 0) {
      const task = await ctx.tasks.startTask("prepare-ewars-prediction-input");
      let input: Awaited<ReturnType<typeof prepareEwarsInputs>>;
      try {
        input = await prepareEwarsInputs(ctx, config, false);
        await task.succeed({ districts: input.districts, periods: input.periods.length });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        await task.fail(failure);
        throw error;
      }

      const submitTask = await ctx.tasks.startTask("submit-ewars-prediction-job", {
        districts: input.districts,
        periods: input.periods.length,
      });
      try {
        const jobId = await submitPredictionJob(input.csv);
        await submitTask.succeed({ jobId });
        await ctx.log("INFO", "EWARS prediction job submitted", { jobId });
        throw startWaitingForEwarsJob(jobId, "prediction", config.polling);
      } catch (error) {
        if (error instanceof StepWaitingError) throw error;
        const permanent = new StepPermanentError(
          `EWARS prediction submission failed; check the EWARS queue before retrying because the request may have been accepted: ${error instanceof Error ? error.message : String(error)}`
        );
        await submitTask.fail(permanent);
        throw permanent;
      }
    }

    const envelope = await waitForEwarsJob(
      ctx,
      waitingJobId,
      "prediction",
      config.polling
    );
    const savedResult = await saveEwarsResult("ewars-prediction-result", envelope);
    const districtOrgUnitByEwarsId = await getEwarsDistrictMapping(ctx, config);
    const mapped = mapEwarsPredictions({
      result: envelope.result,
      config,
      districtOrgUnitByEwarsId,
    });
    if (mapped.skipped > 0) {
      await ctx.log("WARN", "Skipped EWARS result rows with null predictions", {
        skipped: mapped.skipped,
      });
    }

    let imported = 0;
    let updated = 0;
    let ignored = 0;
    let deleted = 0;
    const conflicts: Array<{ object: string; value: string }> = [];
    const batches = chunk(mapped.dataValues, IMPORT_CHUNK_SIZE);
    for (const [index, batch] of batches.entries()) {
      const task = await ctx.tasks.startTask("import-ewars-predictions", {
        chunk: `${index + 1}/${batches.length}`,
        values: batch.length,
      });
      try {
        const summary = await postDataValueSet({
          payload: { dataValues: batch },
          ctx,
          importStrategy: config.importStrategy,
          client: dhis2RestClient,
        });
        const chunkConflicts = summary.conflicts ?? [];
        conflicts.push(...chunkConflicts);
        if (summary.status === "ERROR") {
          throw new StepError(
            "DHIS2 rejected an EWARS prediction import chunk",
            {
              source: "dhis2",
              chunk: `${index + 1}/${batches.length}`,
              chunksStored: index,
              description: summary.description,
              totalConflicts: chunkConflicts.length,
              conflicts: groupConflicts(chunkConflicts),
            }
          );
        }
        const counts = summary.importCount ?? {
          imported: 0,
          updated: 0,
          ignored: 0,
          deleted: 0,
        };
        imported += counts.imported;
        updated += counts.updated;
        ignored += counts.ignored;
        deleted += counts.deleted;
        await task.succeed({ status: summary.status, ...counts });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        await task.fail(failure);
        throw error;
      }
    }

    if (conflicts.length > 0) {
      await ctx.log("WARN", "DHIS2 imported EWARS predictions with conflicts", {
        totalConflicts: conflicts.length,
        conflicts: groupConflicts(conflicts),
      });
    }
    const output = {
      jobId: envelope.job_id,
      filename: savedResult,
      rows: mapped.dataValues.length,
      imported,
      updated,
      ignored,
      deleted,
      conflicts: conflicts.length,
      skipped: mapped.skipped,
    };
    await ctx.log("INFO", "EWARS predictions imported into DHIS2", output);
    return output;
  },
};
