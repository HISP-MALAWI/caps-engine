import { randomUUID } from "node:crypto";
import path from "node:path";
import { chunk } from "lodash-es";
import type { StepContext } from "@/services/worker/types/service.ts";
import { StepPermanentError } from "@/services/worker/types/service.ts";
import type { AnalyticsRow } from "@/services/worker/utils/dhis2.ts";
import { getAnalyticsData } from "@/services/worker/utils/dhis2.ts";
import { resolveOrgUnitsWithTask } from "@/services/worker/utils/orgUnitSelection.ts";
import { getOrgUnitsGeoJSON } from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import {
  parsePeriodId,
  resolvePullPeriods,
} from "@/services/worker/services/handlers/dhis2InstancePull/utils/periods.ts";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { env } from "@/shared/utils/env.ts";
import type { EwarsPredictConfig, EwarsTrainConfig } from "./schemas/config.ts";

type InputConfig = EwarsTrainConfig | EwarsPredictConfig;
type Feature = Awaited<ReturnType<typeof getOrgUnitsGeoJSON>>["features"][number];
type District = { id: string; district: string; geometry?: Feature["geometry"] };

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function periodParts(period: string): { year: number; week: number } {
  const match = /^(\d{4})W(\d{1,2})$/.exec(period);
  if (!match) throw new StepPermanentError(`DHIS2 returned invalid weekly period "${period}"`);
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (year < 1900 || year > 2200 || week < 1 || week > 53) {
    throw new StepPermanentError(`DHIS2 returned unsupported weekly period "${period}"`);
  }
  return { year, week };
}

function districtId(feature: Feature, attributeValue?: string, attributeId?: string): string {
  const raw = attributeId ? attributeValue : feature.properties.code;
  if (!raw || !/^\d{1,12}$/.test(raw)) {
    throw new StepPermanentError(
      `Organisation unit "${feature.properties.displayName}" needs a numeric district ID in its ${attributeId ? "configured attribute" : "code"}`
    );
  }
  return String(Number(raw));
}

async function getDistrictAttributeValues(
  orgUnitIds: string[],
  attributeId: string
): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (const ids of chunk(orgUnitIds, 500)) {
    const response = await dhis2RestClient.get<{
      organisationUnits?: Array<{
        id: string;
        attributeValues?: Array<{ attribute?: { id?: string }; value?: string }>;
      }>;
    }>("/organisationUnits", {
      params: {
        filter: `id:in:[${ids.join(",")}]`,
        fields: "id,attributeValues[value,attribute[id]]",
        paging: "false",
      },
    });
    for (const orgUnit of response.data.organisationUnits ?? []) {
      const value = orgUnit.attributeValues?.find(
        (attribute) => attribute.attribute?.id === attributeId
      )?.value;
      if (value) values.set(orgUnit.id, value);
    }
  }
  return values;
}

async function districtData(
  ctx: StepContext,
  config: InputConfig,
  includeGeometry: boolean
): Promise<{ districts: District[] }> {
  const ids = await resolveOrgUnitsWithTask(ctx, config.orgUnit);
  const features: Feature[] = [];
  for (const idBatch of chunk(ids, 500)) {
    const collection = await getOrgUnitsGeoJSON({
      ctx,
      config: { ids: idBatch },
      includeGeometry,
    });
    features.push(...collection.features);
  }
  const attributeValues = config.districtIdAttribute
    ? await getDistrictAttributeValues(ids, config.districtIdAttribute)
    : new Map<string, string>();
  const districts: District[] = [];

  for (const feature of features) {
    const geometry = feature.geometry;
    if (
      includeGeometry &&
      (!geometry || (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon"))
    ) {
      throw new StepPermanentError(
        `Organisation unit "${feature.properties.displayName}" needs Polygon or MultiPolygon geometry for EWARS`
      );
    }
    districts.push({
      id: feature.id,
      district: districtId(
        feature,
        attributeValues.get(feature.id),
        config.districtIdAttribute
      ),
      geometry,
    });
  }

  if (districts.length !== ids.length) {
    throw new StepPermanentError(
      `DHIS2 returned metadata for ${districts.length} of ${ids.length} selected organisation units`
    );
  }
  if (new Set(districts.map(({ district }) => district)).size !== districts.length) {
    throw new StepPermanentError("Each selected organisation unit must have a unique numeric district ID");
  }

  return { districts };
}

export async function getEwarsDistrictMapping(
  ctx: StepContext,
  config: InputConfig
): Promise<Map<string, string>> {
  const { districts } = await districtData(ctx, config, false);
  return new Map<string, string>(
    districts.map(({ district, id }): [string, string] => [district, id])
  );
}

function numericValue(row: AnalyticsRow, role: string): number {
  if (!Number.isFinite(row.value)) {
    throw new StepPermanentError(
      `DHIS2 returned a non-numeric ${role} value for ${row.orgUnit} ${row.period}`
    );
  }
  return row.value;
}

function requiredValue(
  value: number | undefined,
  field: string,
  district: string,
  period: string
): number {
  if (value === undefined || !Number.isFinite(value)) {
    throw new StepPermanentError(
      `DHIS2 has no numeric "${field}" value for district ${district}, period ${period}`
    );
  }
  return value;
}

function mapAnalyticsRows(
  rows: AnalyticsRow[],
  elementToColumn: Map<string, string>
): Map<string, Map<string, number>> {
  const values = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const column = elementToColumn.get(row.dataElement);
    if (!column) continue;
    const key = `${row.orgUnit}|${row.period}`;
    const fields = values.get(key) ?? new Map<string, number>();
    if (fields.has(column)) {
      throw new StepPermanentError(
        `DHIS2 returned duplicate ${column} values for ${row.orgUnit} ${row.period}`
      );
    }
    fields.set(column, numericValue(row, column));
    values.set(key, fields);
  }
  return values;
}

function toCsv({
  config,
  periods,
  districts,
  weeklyValues,
  annualPopulation,
}: {
  config: InputConfig;
  periods: string[];
  districts: District[];
  weeklyValues: Map<string, Map<string, number>>;
  annualPopulation: Map<string, number>;
}): { csv: string; zeroFilledCases: number } {
  const columns = [
    "district",
    "year",
    "week",
    config.data.casesColumn,
    config.data.populationColumn,
    ...config.data.covariates.map(({ column }) => column),
  ];
  const rows = [columns.map(csvCell).join(",")];
  let zeroFilledCases = 0;
  for (const period of periods) {
    const { year, week } = periodParts(period);
    for (const district of districts) {
      const fields = weeklyValues.get(`${district.id}|${period}`);
      const population = config.data.populationPeriodType === "ANNUAL"
        ? annualPopulation.get(`${district.id}|${year}`)
        : fields?.get(config.data.populationColumn);
      const caseValue = fields?.get(config.data.casesColumn);
      let cases: number;
      if (caseValue === undefined && config.options.missingCases === "zero") {
        cases = 0;
        zeroFilledCases += 1;
      } else {
        cases = requiredValue(
          caseValue,
          config.data.casesColumn,
          district.district,
          period
        );
      }
      const validPopulation = requiredValue(
        population,
        config.data.populationColumn,
        district.district,
        period
      );
      const covariateValues = config.data.covariates.map(({ column }) =>
        requiredValue(fields?.get(column), column, district.district, period)
      );
      if (validPopulation <= 0) {
        throw new StepPermanentError(
          `Population must be positive for district ${district.district}, year ${year}`
        );
      }
      rows.push(
        [district.district, year, week, cases, validPopulation, ...covariateValues]
          .map(csvCell)
          .join(",")
      );
    }
  }
  return { csv: rows.join("\n"), zeroFilledCases };
}

export async function prepareEwarsInputs(
  ctx: StepContext,
  config: InputConfig,
  includeGeometry: boolean
): Promise<{
  csv: string;
  geoJson?: string;
  periods: string[];
  districts: number;
}> {
  const periods = resolvePullPeriods(config.period);
  const periodYears = [...new Set(periods.map((period) => periodParts(period).year))];
  if (includeGeometry && periodYears.length < 2) {
    throw new StepPermanentError("EWARS training needs weekly DHIS2 data from at least two years");
  }
  if (!includeGeometry && periodYears.length !== 1) {
    throw new StepPermanentError("EWARS prediction input must stay within one labelled year");
  }
  if (
    !includeGeometry &&
    new Set(
      periods.map((period) => {
        const { year, week } = periodParts(period);
        return `${year}W${week === 53 ? 52 : week}`;
      })
    ).size < 4
  ) {
    throw new StepPermanentError(
      "EWARS prediction needs at least four distinct effective weeks after week 53 is folded into week 52"
    );
  }

  const districtTask = await ctx.tasks.startTask("prepare-ewars-org-units", {
    selected: config.orgUnit,
    count: periods.length,
  });
  let districtInfo: Awaited<ReturnType<typeof districtData>>;
  try {
    districtInfo = await districtData(ctx, config, includeGeometry);
    await districtTask.succeed({ districts: districtInfo.districts.length });
  } catch (error) {
    await districtTask.fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }

  const weeklyColumnByElement = new Map<string, string>([
    [config.data.casesDataElement, config.data.casesColumn],
  ]);
  for (const { dataElement, column } of config.data.covariates) {
    weeklyColumnByElement.set(dataElement, column);
  }
  if (config.data.populationPeriodType === "WEEKLY") {
    weeklyColumnByElement.set(config.data.populationDataElement, config.data.populationColumn);
  }
  const elementsByAggregation = new Map<string, string[]>();
  const addElement = (aggregation: string, id: string) => {
    const ids = elementsByAggregation.get(aggregation) ?? [];
    ids.push(id);
    elementsByAggregation.set(aggregation, ids);
  };
  addElement("SUM", config.data.casesDataElement);
  for (const covariate of config.data.covariates) {
    addElement(covariate.aggregationType, covariate.dataElement);
  }
  if (config.data.populationPeriodType === "WEEKLY") {
    addElement(config.data.weeklyPopulationAggregationType, config.data.populationDataElement);
  }
  const weeklyRows: AnalyticsRow[] = [];
  for (const [aggregationType, dataElementIds] of elementsByAggregation) {
    weeklyRows.push(
      ...(await getAnalyticsData({
        dataElementIds,
        periods,
        orgUnitIds: districtInfo.districts.map(({ id }) => id),
        ctx,
        aggregationType,
        dataItemAsDimension: true,
      }))
    );
  }
  const weeklyValues = mapAnalyticsRows(weeklyRows, weeklyColumnByElement);
  const annualPopulation = new Map<string, number>();

  if (config.data.populationPeriodType === "ANNUAL") {
    const annualRows = await getAnalyticsData({
      dataElementIds: [config.data.populationDataElement],
      periods: periodYears.map(String),
      orgUnitIds: districtInfo.districts.map(({ id }) => id),
      ctx,
      dataItemAsDimension: true,
    });
    for (const row of annualRows) {
      const year = Number(row.period.slice(0, 4));
      const key = `${row.orgUnit}|${year}`;
      if (annualPopulation.has(key)) {
        throw new StepPermanentError(
          `DHIS2 returned duplicate annual population values for ${row.orgUnit} ${year}`
        );
      }
      annualPopulation.set(key, numericValue(row, "annual population"));
    }
  }

  const { csv, zeroFilledCases } = toCsv({
    config,
    periods,
    districts: districtInfo.districts,
    weeklyValues,
    annualPopulation,
  });
  if (zeroFilledCases > 0) {
    await ctx.log("WARN", "Filled missing EWARS case values with zero", {
      count: zeroFilledCases,
    });
  }
  const geoJson = includeGeometry
    ? JSON.stringify({
        type: "FeatureCollection",
        features: districtInfo.districts.map((district) => {
          if (!district.geometry) {
            throw new StepPermanentError(
              `Organisation unit ${district.id} has no geometry for EWARS training`
            );
          }
          return {
            type: "Feature",
            properties: { district: Number(district.district) },
            geometry: district.geometry,
          };
        }),
      })
    : undefined;

  return {
    csv,
    geoJson,
    periods,
    districts: districtInfo.districts.length,
  };
}

export function mapEwarsPredictions({
  result,
  config,
  districtOrgUnitByEwarsId,
}: {
  result: unknown;
  config: EwarsPredictConfig;
  districtOrgUnitByEwarsId: ReadonlyMap<string, string>;
}): {
  dataValues: Array<{ dataElement: string; period: string; orgUnit: string; value: string }>;
  skipped: number;
} {
  if (!isRecord(result) || !isRecord(result.prediction_data)) {
    throw new StepPermanentError("EWARS prediction result is missing result.prediction_data");
  }
  const dataValues: Array<{
    dataElement: string;
    period: string;
    orgUnit: string;
    value: string;
  }> = [];
  let skipped = 0;
  const seen = new Set<string>();

  for (const [districtIdRaw, districtRows] of Object.entries(result.prediction_data)) {
    const normalizedDistrictId = /^\d+(?:\.0+)?$/.test(districtIdRaw)
      ? String(Number(districtIdRaw))
      : districtIdRaw;
    const orgUnitId = districtOrgUnitByEwarsId.get(normalizedDistrictId);
    if (!orgUnitId) {
      throw new StepPermanentError(
        `EWARS returned unknown district ID "${districtIdRaw}"; check the DHIS2 district code/attribute mapping`
      );
    }
    if (!isRecord(districtRows)) {
      throw new StepPermanentError(
        `EWARS district ${districtIdRaw} has no row array named "${config.resultSeries}"`
      );
    }
    const rows = districtRows[config.resultSeries];
    if (!Array.isArray(rows)) {
      throw new StepPermanentError(
        `EWARS district ${districtIdRaw} has no row array named "${config.resultSeries}"`
      );
    }
    for (const row of rows) {
      if (!isRecord(row)) {
        throw new StepPermanentError(`EWARS ${config.resultSeries} contains a non-object row`);
      }
      const value = row[config.resultValueField];
      if (value === null) {
        skipped += 1;
        continue;
      }
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new StepPermanentError(
          `EWARS field "${config.resultValueField}" must be numeric or null for district ${districtIdRaw}`
        );
      }
      const year = Number(row[config.resultYearField]);
      const week = Number(row[config.resultWeekField]);
      if (
        !Number.isInteger(year) ||
        year < 1900 ||
        year > 2200 ||
        !Number.isInteger(week) ||
        week < 1 ||
        week > 53
      ) {
        throw new StepPermanentError(
          `EWARS result has invalid ${config.resultYearField}/${config.resultWeekField} period fields`
        );
      }
      const period = `${year}W${week}`;
      try {
        parsePeriodId(period, "WEEKLY");
      } catch {
        throw new StepPermanentError(`EWARS returned invalid DHIS2 weekly period "${period}"`);
      }
      const key = `${config.targetDataElement}|${orgUnitId}|${period}`;
      if (seen.has(key)) {
        throw new StepPermanentError(
          `EWARS returned duplicate prediction values for district ${districtIdRaw}, period ${period}`
        );
      }
      seen.add(key);
      dataValues.push({
        dataElement: config.targetDataElement,
        period,
        orgUnit: orgUnitId,
        value: String(value),
      });
    }
  }

  if (dataValues.length === 0) {
    throw new StepPermanentError(
      `EWARS returned no non-null "${config.resultValueField}" values to import`
    );
  }
  return { dataValues, skipped };
}

export async function saveEwarsResult(prefix: string, result: unknown): Promise<string> {
  const filename = `${prefix}-${randomUUID()}.json`;
  await Bun.write(path.resolve(env.OUTPUTS_DIR, filename), JSON.stringify(result));
  return filename;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
