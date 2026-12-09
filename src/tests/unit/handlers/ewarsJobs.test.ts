import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMockContext,
  buildMockStepExecution,
} from "@/tests/utils/helpers.ts";
import { StepPermanentError, StepWaitingError } from "@/services/worker/types/service.ts";
import {
  getEwarsJobResult,
  getEwarsJobStatus,
} from "@/plugins/ewarsJobs/client.ts";
import {
  getEwarsDistrictMapping,
  mapEwarsPredictions,
  prepareEwarsInputs,
} from "@/plugins/ewarsJobs/data.ts";
import { waitForEwarsJob } from "@/plugins/ewarsJobs/jobs.ts";
import {
  ewarsPredictConfigSchema,
  ewarsTrainConfigSchema,
} from "@/plugins/ewarsJobs/schemas/config.ts";
import { getAnalyticsData } from "@/services/worker/utils/dhis2.ts";
import { resolveOrgUnitsWithTask } from "@/services/worker/utils/orgUnitSelection.ts";
import { getOrgUnitsGeoJSON } from "@/services/worker/utils/orgUnitsGeoJSON.ts";

vi.mock("@/plugins/ewarsJobs/client.ts", () => ({
  EwarsApiError: class extends Error {
    status = 500;
  },
  getEwarsJobResult: vi.fn(),
  getEwarsJobStatus: vi.fn(),
}));
vi.mock("@/services/worker/utils/dhis2.ts", () => ({
  getAnalyticsData: vi.fn(),
}));
vi.mock("@/services/worker/utils/orgUnitSelection.ts", () => ({
  resolveOrgUnitsWithTask: vi.fn(),
}));
vi.mock("@/services/worker/utils/orgUnitsGeoJSON.ts", () => ({
  getOrgUnitsGeoJSON: vi.fn(),
}));

const mockGetJobResult = vi.mocked(getEwarsJobResult);
const mockGetJobStatus = vi.mocked(getEwarsJobStatus);
const mockGetAnalyticsData = vi.mocked(getAnalyticsData);
const mockResolveOrgUnits = vi.mocked(resolveOrgUnitsWithTask);
const mockGetOrgUnitsGeoJSON = vi.mocked(getOrgUnitsGeoJSON);

const config = ewarsPredictConfigSchema.parse({
  orgUnit: { ids: ["abcdefghijk"] },
  period: {
    mode: "fixed",
    periodType: "WEEKLY",
    start: "2025W1",
    end: "2025W2",
  },
  data: {
    casesDataElement: "abcdefghijl",
    populationDataElement: "abcdefghijm",
    covariates: [{ dataElement: "abcdefghijn", column: "rainfall" }],
  },
  targetDataElement: "abcdefghijo",
  resultValueField: "forecast",
});

describe("EWARS prediction integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("builds the EWARS weekly CSV and training GeoJSON from DHIS2 analytics", async () => {
    const trainConfig = ewarsTrainConfigSchema.parse({
      orgUnit: { ids: ["abcdefghijk"] },
      period: {
        mode: "fixed",
        periodType: "WEEKLY",
        start: "2024W52",
        end: "2025W1",
      },
      data: {
        casesDataElement: "abcdefghijl",
        populationDataElement: "abcdefghijm",
        covariates: [{ dataElement: "abcdefghijn", column: "rainfall" }],
      },
    });
    const feature = {
      id: "abcdefghijk",
      type: "Feature" as const,
      properties: {
        id: "abcdefghijk",
        level: "2",
        parent: "abcdefghijz",
        parentGraph: "abcdefghijz",
        displayName: "District 17",
        code: "17",
      },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [0, 0],
            [0, 1],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    };
    mockResolveOrgUnits.mockResolvedValueOnce(["abcdefghijk"]);
    mockGetOrgUnitsGeoJSON.mockResolvedValueOnce({
      type: "FeatureCollection",
      features: [feature],
    });
    mockGetAnalyticsData
      .mockResolvedValueOnce([
        { dataElement: "abcdefghijl", orgUnit: "abcdefghijk", period: "2024W52", value: 2 },
        { dataElement: "abcdefghijn", orgUnit: "abcdefghijk", period: "2024W52", value: 3 },
        { dataElement: "abcdefghijl", orgUnit: "abcdefghijk", period: "2025W1", value: 4 },
        { dataElement: "abcdefghijn", orgUnit: "abcdefghijk", period: "2025W1", value: 5 },
      ])
      .mockResolvedValueOnce([
        { dataElement: "abcdefghijm", orgUnit: "abcdefghijk", period: "2024", value: 1000 },
        { dataElement: "abcdefghijm", orgUnit: "abcdefghijk", period: "2025", value: 1100 },
      ]);

    const input = await prepareEwarsInputs(buildMockContext(), trainConfig, true);

    expect(input.csv).toBe(
      "district,year,week,cases,population,rainfall\n17,2024,52,2,1000,3\n17,2025,1,4,1100,5"
    );
    expect(JSON.parse(input.geoJson ?? "")).toMatchObject({
      type: "FeatureCollection",
      features: [{ properties: { district: 17 }, geometry: { type: "Polygon" } }],
    });
    expect(mockGetOrgUnitsGeoJSON).toHaveBeenCalledWith({
      ctx: expect.any(Object),
      config: { ids: ["abcdefghijk"] },
      includeGeometry: true,
    });
  });

  it("fills missing case values with zero by default and logs the count", async () => {
    const trainConfig = ewarsTrainConfigSchema.parse({
      orgUnit: { ids: ["abcdefghijk"] },
      period: {
        mode: "fixed",
        periodType: "WEEKLY",
        start: "2024W52",
        end: "2025W1",
      },
      data: {
        casesDataElement: "abcdefghijl",
        populationDataElement: "abcdefghijm",
        covariates: [{ dataElement: "abcdefghijn", column: "rainfall" }],
      },
    });
    const feature = {
      id: "abcdefghijk",
      type: "Feature" as const,
      properties: {
        id: "abcdefghijk",
        level: "2",
        parent: "abcdefghijz",
        parentGraph: "abcdefghijz",
        displayName: "District 17",
        code: "17",
      },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [0, 0],
            [0, 1],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    };
    mockResolveOrgUnits.mockResolvedValueOnce(["abcdefghijk"]);
    mockGetOrgUnitsGeoJSON.mockResolvedValueOnce({
      type: "FeatureCollection",
      features: [feature],
    });
    mockGetAnalyticsData
      .mockResolvedValueOnce([
        { dataElement: "abcdefghijn", orgUnit: "abcdefghijk", period: "2024W52", value: 3 },
        { dataElement: "abcdefghijl", orgUnit: "abcdefghijk", period: "2025W1", value: 4 },
        { dataElement: "abcdefghijn", orgUnit: "abcdefghijk", period: "2025W1", value: 5 },
      ])
      .mockResolvedValueOnce([
        { dataElement: "abcdefghijm", orgUnit: "abcdefghijk", period: "2024", value: 1000 },
        { dataElement: "abcdefghijm", orgUnit: "abcdefghijk", period: "2025", value: 1100 },
      ]);
    const ctx = buildMockContext();

    const input = await prepareEwarsInputs(ctx, trainConfig, true);

    expect(input.csv).toContain("17,2024,52,0,1000,3");
    expect(ctx.log).toHaveBeenCalledWith(
      "WARN",
      "Filled missing EWARS case values with zero",
      { count: 1 }
    );
  });

  it("does not request geometry when resolving prediction district IDs", async () => {
    mockResolveOrgUnits.mockResolvedValueOnce(["abcdefghijk"]);
    mockGetOrgUnitsGeoJSON.mockResolvedValueOnce({
      type: "FeatureCollection",
      features: [
        {
          id: "abcdefghijk",
          type: "Feature",
          properties: {
            id: "abcdefghijk",
            level: "2",
            parent: "abcdefghijz",
            parentGraph: "abcdefghijz",
            displayName: "District 17",
            code: "17",
          },
        },
      ],
    });

    await expect(getEwarsDistrictMapping(buildMockContext(), config)).resolves.toEqual(
      new Map([["17", "abcdefghijk"]])
    );
    expect(mockGetOrgUnitsGeoJSON).toHaveBeenCalledWith({
      ctx: expect.any(Object),
      config: { ids: ["abcdefghijk"] },
      includeGeometry: false,
    });
  });

  it("maps result rows to the selected DHIS2 data element and org unit", () => {
    const mapped = mapEwarsPredictions({
      config,
      districtOrgUnitByEwarsId: new Map([["17", "abcdefghijk"]]),
      result: {
        prediction_data: {
          "17": {
            Prospective_prediction: [
              { year: 2026, week: 4, forecast: 12.5 },
              { year: 2026, week: 5, forecast: null },
            ],
          },
        },
      },
    });

    expect(mapped).toEqual({
      dataValues: [
        {
          dataElement: "abcdefghijo",
          period: "2026W4",
          orgUnit: "abcdefghijk",
          value: "12.5",
        },
      ],
      skipped: 1,
    });
  });

  it("rejects a result district that cannot be mapped to DHIS2", () => {
    expect(() =>
      mapEwarsPredictions({
        config,
        districtOrgUnitByEwarsId: new Map(),
        result: {
          prediction_data: {
            "17": { Prospective_prediction: [{ year: 2026, week: 4, forecast: 12 }] },
          },
        },
      })
    ).toThrow(StepPermanentError);
  });

  it("reschedules a queued/running job with its ID instead of resubmitting", async () => {
    mockGetJobStatus.mockResolvedValueOnce({ status: "running" });
    const ctx = buildMockContext({
      stepExecution: buildMockStepExecution({ startedAt: new Date() }),
    });

    const error = await waitForEwarsJob(ctx, "job-1", "prediction", {
      intervalSeconds: 2,
      timeoutHours: 48,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StepWaitingError);
    expect(error).toMatchObject({
      retryAfterMs: 2_000,
      state: { jobId: "job-1", lastStatus: "running", checks: 1 },
    });
    expect(mockGetJobResult).not.toHaveBeenCalled();
  });

  it("returns the job result after the completed status", async () => {
    const envelope = {
      job_id: "job-1",
      type: "prediction",
      status: "completed",
      result: { prediction_data: {} },
    };
    mockGetJobStatus.mockResolvedValueOnce({ status: "completed" });
    mockGetJobResult.mockResolvedValueOnce({ statusCode: 200, envelope });
    const ctx = buildMockContext({
      stepExecution: buildMockStepExecution({ startedAt: new Date() }),
    });

    await expect(
      waitForEwarsJob(ctx, "job-1", "prediction", {
        intervalSeconds: 2,
        timeoutHours: 48,
      })
    ).resolves.toEqual(envelope);
  });
});
