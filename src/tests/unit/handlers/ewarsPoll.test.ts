import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMockContext, buildMockStepExecution } from "@/tests/utils/helpers.ts";
import { StepPermanentError, StepWaitingError } from "@/services/worker/types/service.ts";
import {
  getEwarsJobResult,
  getEwarsJobStatus,
  assertEwarsApiConfigured,
} from "@/plugins/ewarsJobs/client.ts";
import { ewarsPoll } from "@/plugins/ewarsJobs/poll/index.ts";

vi.mock("@/plugins/ewarsJobs/client.ts", () => ({
  EwarsApiError: class extends Error {
    status = 500;
  },
  assertEwarsApiConfigured: vi.fn(),
  getEwarsJobResult: vi.fn(),
  getEwarsJobStatus: vi.fn(),
}));

const mockAssertConfigured = vi.mocked(assertEwarsApiConfigured);
const mockGetJobResult = vi.mocked(getEwarsJobResult);
const mockGetJobStatus = vi.mocked(getEwarsJobStatus);

function pollContext(overrides: Parameters<typeof buildMockContext>[0] = {}) {
  return buildMockContext({
    input: { jobId: "job-1" },
    stepExecution: buildMockStepExecution({ startedAt: new Date() }),
    ...overrides,
  });
}

describe("ewarsPoll", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("waits while the job is running", async () => {
    mockGetJobStatus.mockResolvedValueOnce({ status: "running" });
    const ctx = pollContext();

    const error = await ewarsPoll.execute(ctx).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StepWaitingError);
    expect(error).toMatchObject({
      retryAfterMs: 2_000,
      state: { jobId: "job-1", lastStatus: "running", checks: 1 },
    });
    expect(mockGetJobResult).not.toHaveBeenCalled();
  });

  it("returns the completed result so the pipeline can advance", async () => {
    mockGetJobStatus.mockResolvedValueOnce({ status: "completed" });
    mockGetJobResult.mockResolvedValueOnce({
      statusCode: 200,
      envelope: {
        job_id: "job-1",
        type: "training",
        status: "completed",
        result: { model_generation: "model-1" },
      },
    });

    await expect(ewarsPoll.execute(pollContext())).resolves.toEqual({
      jobId: "job-1",
      type: "training",
      status: "completed",
      result: { model_generation: "model-1" },
    });
    expect(mockAssertConfigured).toHaveBeenCalledOnce();
  });

  it("requires a jobId from the previous step", async () => {
    await expect(ewarsPoll.execute(pollContext({ input: {} }))).rejects.toThrow(
      StepPermanentError
    );
    expect(mockGetJobStatus).not.toHaveBeenCalled();
  });
});
