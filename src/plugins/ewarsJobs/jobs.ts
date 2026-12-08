import {
  StepPermanentError,
  StepWaitingError,
  type StepContext,
} from "@/services/worker/types/service.ts";
import {
  EwarsApiError,
  getEwarsJobResult,
  getEwarsJobStatus,
  type EwarsResultEnvelope,
} from "./client.ts";

type EwarsWaitState = {
  jobId: string;
  lastStatus?: string;
  checks: number;
  statusErrors: number;
};

export type EwarsJobType = "training" | "prediction" | "job";

export async function waitForEwarsJob(
  ctx: StepContext,
  jobId: string,
  jobType: EwarsJobType,
  polling: { intervalSeconds: number; timeoutHours: number }
): Promise<EwarsResultEnvelope> {
  const jobLabel = jobType === "job" ? "EWARS job" : `EWARS ${jobType} job`;
  const savedState = ctx.waitState ?? {};
  const lastStatus = typeof savedState.lastStatus === "string" ? savedState.lastStatus : undefined;
  const previousChecks =
    typeof savedState.checks === "number" && Number.isInteger(savedState.checks)
      ? savedState.checks
      : 0;
  const previousStatusErrors =
    typeof savedState.statusErrors === "number" && Number.isInteger(savedState.statusErrors)
      ? savedState.statusErrors
      : 0;
  const checks = previousChecks + 1;
  const waitedMs = Date.now() - (ctx.stepExecution.startedAt ?? new Date()).getTime();
  const waitedMinutes = Math.round(waitedMs / 60_000);
  const waitingState = (
    nextStatus: string | undefined,
    statusErrors: number
  ): StepWaitingError =>
    new StepWaitingError(`Waiting for ${jobLabel} ${jobId}`, {
      retryAfterMs: polling.intervalSeconds * 1000,
      state: {
        jobId,
        lastStatus: nextStatus,
        checks,
        statusErrors,
      } satisfies EwarsWaitState,
    });

  if (waitedMs >= polling.timeoutHours * 3_600_000) {
    throw new StepPermanentError(
      `${jobLabel} ${jobId} is still "${lastStatus ?? "unknown"}" after ${polling.timeoutHours} h (${checks} checks); inspect the EWARS job before retrying`
    );
  }

  let status: Awaited<ReturnType<typeof getEwarsJobStatus>>;
  try {
    status = await getEwarsJobStatus(jobId);
  } catch (error) {
    if (error instanceof EwarsApiError && error.status < 500 && error.status !== 429) {
      throw new StepPermanentError(error.message);
    }
    if (!previousStatusErrors) {
      await ctx.log("WARN", "Could not read EWARS job status; will keep checking", {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw waitingState(lastStatus, previousStatusErrors + 1);
  }

  const normalizedStatus = status.status.toLowerCase();
  if (status.status !== lastStatus) {
    await ctx.log("INFO", "EWARS job status", {
      jobId,
      status: status.status,
      waitedMinutes,
      queuePaused: status.queue_paused ?? false,
    });
  }

  if (normalizedStatus === "failed" || normalizedStatus === "interrupted") {
    const task = await ctx.tasks.startTask(`wait-for-ewars-${jobType}`, {
      jobId,
      checks,
      waitedMinutes,
    });
    const reason = status.error ?? status.message ?? `terminal status "${status.status}"`;
    const error = new StepPermanentError(`${jobLabel} ${jobId} ${reason}`);
    await task.fail(error);
    throw error;
  }

  if (normalizedStatus !== "completed") {
    throw waitingState(status.status, 0);
  }

  let fetchedResult: Awaited<ReturnType<typeof getEwarsJobResult>>;
  try {
    fetchedResult = await getEwarsJobResult(jobId);
  } catch (error) {
    if (error instanceof EwarsApiError && error.status < 500 && error.status !== 429) {
      throw new StepPermanentError(error.message);
    }
    throw error;
  }
  const { statusCode, envelope } = fetchedResult;
  if (statusCode === 202 || envelope === null) {
    throw waitingState(status.status, 0);
  }
  if (envelope.status.toLowerCase() !== "completed") {
    throw new StepPermanentError(
      `EWARS job ${jobId} result returned unexpected status "${envelope.status}"`
    );
  }
  if (envelope.job_id !== jobId) {
    throw new StepPermanentError(
      `EWARS returned result for job "${envelope.job_id}" while waiting for "${jobId}"`
    );
  }

  const task = await ctx.tasks.startTask(`wait-for-ewars-${jobType}`, {
    jobId,
    checks,
    waitedMinutes,
  });
  await task.succeed({ jobId, status: envelope.status, checks, waitedMinutes });
  await ctx.log("INFO", `${jobLabel} completed`, {
    jobId,
    checks,
    waitedMinutes,
  });
  return envelope;
}

export function startWaitingForEwarsJob(
  jobId: string,
  jobType: "training" | "prediction",
  polling: { intervalSeconds: number; timeoutHours: number }
): StepWaitingError {
  return new StepWaitingError(`EWARS ${jobType} job ${jobId} was submitted`, {
    retryAfterMs: polling.intervalSeconds * 1000,
    state: { jobId, lastStatus: "queued", checks: 0, statusErrors: 0 },
  });
}
