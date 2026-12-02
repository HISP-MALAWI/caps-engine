import { z } from "zod";
import { orgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import {
  fixedPullPeriodSchema,
  relativePullPeriodSchema,
} from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { dataValueImportStrategySchema } from "@/services/worker/services/handlers/dhis2DataUpload/schemas/config.ts";
import { capsField } from "@/shared/handlers/fields.ts";

const uidSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{10}$/, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

const weeklyPeriodSchema = capsField(
  z.discriminatedUnion("mode", [fixedPullPeriodSchema, relativePullPeriodSchema]).superRefine(
    (period, ctx) => {
      if (period.periodType !== "WEEKLY") {
        ctx.addIssue({
          code: "custom",
          path: ["periodType"],
          message: "EWARS input must use weekly periods",
        });
      }
    }
  ),
  "period"
);

const fieldNameSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/, "Use a simple CSV field name, e.g. rainfall")
  .refine((value) => !["district", "year", "week"].includes(value.toLowerCase()), {
    message: "This field name is reserved by EWARS",
  });

const covariateColumnSchema = fieldNameSchema.refine((value) => !/\d/.test(value), {
  message: "EWARS covariate column names must not contain digits",
});

const aggregationTypeSchema = z.enum(["SUM", "AVERAGE", "LAST", "MIN", "MAX"]);

const dataFieldsSchema = z
  .object({
    casesDataElement: capsField(uidSchema, "dataElement"),
    casesColumn: fieldNameSchema.default("cases"),
    populationDataElement: capsField(uidSchema, "dataElement"),
    populationColumn: fieldNameSchema.default("population"),
    populationPeriodType: z.enum(["WEEKLY", "ANNUAL"]).default("ANNUAL"),
    weeklyPopulationAggregationType: aggregationTypeSchema.default("LAST"),
    covariates: z
      .array(
        z.object({
          dataElement: capsField(uidSchema, "dataElement"),
          column: covariateColumnSchema,
          aggregationType: aggregationTypeSchema.default("SUM"),
        })
      )
      .min(1, "Add at least one climate covariate")
      .max(20),
  })
  .superRefine((config, ctx) => {
    const columns = [
      config.casesColumn,
      config.populationColumn,
      ...config.covariates.map(({ column }) => column),
    ];
    if (new Set(columns).size !== columns.length) {
      ctx.addIssue({ code: "custom", path: ["covariates"], message: "CSV columns must be unique" });
    }
    const covariateColumns = config.covariates.map(({ column }) => column.toLowerCase());
    for (let index = 0; index < covariateColumns.length; index += 1) {
      for (let otherIndex = index + 1; otherIndex < covariateColumns.length; otherIndex += 1) {
        const current = covariateColumns[index]!;
        const other = covariateColumns[otherIndex]!;
        if (current.includes(other) || other.includes(current)) {
          ctx.addIssue({
            code: "custom",
            path: ["covariates"],
            message: "EWARS covariate column names must not overlap",
          });
          return;
        }
      }
    }
    const elements = [
      config.casesDataElement,
      config.populationDataElement,
      ...config.covariates.map(({ dataElement }) => dataElement),
    ];
    if (new Set(elements).size !== elements.length) {
      ctx.addIssue({
        code: "custom",
        path: ["covariates"],
        message: "Each DHIS2 data element can only be assigned to one CSV column",
      });
    }
  });

const inputConfigShape = {
  orgUnit: orgUnitConfigSchema,
  period: weeklyPeriodSchema,
  districtIdAttribute: uidSchema
    .optional()
    .describe("Optional organisation-unit attribute containing the numeric EWARS district ID"),
  data: dataFieldsSchema,
  polling: z
    .object({
      intervalSeconds: z.number().int().min(1).max(300).default(2),
      timeoutHours: z.number().int().min(1).max(168).default(48),
    })
    .default({ intervalSeconds: 2, timeoutHours: 48 }),
};

const periodId = /^(\d{4})W(0?[1-9]|[1-4]\d|5[0-3])$/;

export const ewarsTrainConfigSchema = z
  .object(inputConfigShape)
  .superRefine((config, ctx) => {
    if (config.period.mode === "fixed") {
      for (const key of ["start", "end"] as const) {
        if (!periodId.test(config.period[key])) {
          ctx.addIssue({
            code: "custom",
            path: ["period", key],
            message: "Use a weekly period ID such as 2024W1",
          });
        }
      }
    }
  });

export const ewarsPredictConfigSchema = z
  .object({
    ...inputConfigShape,
    targetDataElement: capsField(uidSchema, "dataElement"),
    resultSeries: z.string().min(1).default("Prospective_prediction"),
    resultValueField: z
      .string()
      .min(1)
      .describe("Numeric prediction column inside the EWARS result series"),
    resultYearField: z.string().min(1).default("year"),
    resultWeekField: z.string().min(1).default("week"),
    importStrategy: dataValueImportStrategySchema.default("CREATE_AND_UPDATE"),
  })
  .superRefine((config, ctx) => {
    if (config.period.mode === "fixed") {
      for (const key of ["start", "end"] as const) {
        if (!periodId.test(config.period[key])) {
          ctx.addIssue({
            code: "custom",
            path: ["period", key],
            message: "Use a weekly period ID such as 2024W1",
          });
        }
      }
    }
  });

export type EwarsTrainConfig = z.infer<typeof ewarsTrainConfigSchema>;
export type EwarsPredictConfig = z.infer<typeof ewarsPredictConfigSchema>;
