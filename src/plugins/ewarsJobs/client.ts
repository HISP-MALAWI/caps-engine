import { env } from "@/shared/utils/env.ts";

const REQUEST_TIMEOUT_MS = 120_000;

export class EwarsApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "EwarsApiError";
  }
}

export type EwarsJobStatus = {
  job_id?: string;
  status: string;
  error?: string;
  message?: string;
  queue_paused?: boolean;
};

export type EwarsResultEnvelope = {
  job_id: string;
  type: string;
  status: string;
  result: unknown;
};

function apiBaseUrl(): URL {
  if (!env.EWARS_API_BASE_URL) {
    throw new Error("EWARS_API_BASE_URL must be set to enable the EWARS CAPS plugins");
  }
  const base = env.EWARS_API_BASE_URL.endsWith("/")
    ? env.EWARS_API_BASE_URL
    : `${env.EWARS_API_BASE_URL}/`;
  return new URL(base);
}

export function assertEwarsApiConfigured(): void {
  apiBaseUrl();
}

function endpoint(path: string): URL {
  return new URL(path.replace(/^\/+/, ""), apiBaseUrl());
}

function headers(): Headers {
  const result = new Headers({ Accept: "application/json" });
  if (env.EWARS_API_TOKEN) result.set("Authorization", `Bearer ${env.EWARS_API_TOKEN}`);
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EwarsApiError(
      `EWARS API returned non-JSON content (HTTP ${response.status})`,
      response.status
    );
  }
}

function detailFrom(data: unknown): string {
  if (!isRecord(data)) return "";
  const detail = data.message ?? data.error ?? data.detail;
  return typeof detail === "string" ? `: ${detail}` : "";
}

async function request(path: string, init: RequestInit = {}): Promise<{
  response: Response;
  data: unknown;
}> {
  const requestHeaders = headers();
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => requestHeaders.set(key, value));
  }
  const response = await fetch(endpoint(path), {
    ...init,
    headers: requestHeaders,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { response, data: await readJson(response) };
}

function jobIdFrom(data: unknown): string {
  if (!isRecord(data) || typeof data.job_id !== "string" || data.job_id.length === 0) {
    throw new Error("EWARS accepted the submission but did not return a job_id");
  }
  return data.job_id;
}

export async function submitTrainingJob({
  csv,
  geoJson,
  casesColumn,
  populationColumn,
  covariateColumns,
}: {
  csv: string;
  geoJson: string;
  casesColumn: string;
  populationColumn: string;
  covariateColumns: string[];
}): Promise<string> {
  const form = new FormData();
  form.append("csv_File", new Blob([csv], { type: "text/csv" }), "surveillance.csv");
  form.append("shape_File", new Blob([geoJson], { type: "application/geo+json" }), "districts.geojson");
  form.append("number_of_cases_var", casesColumn);
  form.append("population_var", populationColumn);
  form.append("alarm_variables", covariateColumns.join(","));
  const { response, data } = await request("Ewars_run", { method: "POST", body: form });
  if (response.status !== 202) {
    throw new EwarsApiError(
      `EWARS training submission failed (HTTP ${response.status})${detailFrom(data)}`,
      response.status
    );
  }
  return jobIdFrom(data);
}

export async function submitPredictionJob(csv: string): Promise<string> {
  const form = new FormData();
  form.append("pros_csv_File", new Blob([csv], { type: "text/csv" }), "prospective.csv");
  const { response, data } = await request("Ewars_predict", { method: "POST", body: form });
  if (response.status !== 202) {
    throw new EwarsApiError(
      `EWARS prediction submission failed (HTTP ${response.status})${detailFrom(data)}`,
      response.status
    );
  }
  return jobIdFrom(data);
}

export async function getEwarsJobStatus(jobId: string): Promise<EwarsJobStatus> {
  const { response, data } = await request(`jobs/${encodeURIComponent(jobId)}`);
  if (!response.ok) {
    throw new EwarsApiError(
      `EWARS job status request failed (HTTP ${response.status})${detailFrom(data)}`,
      response.status
    );
  }
  if (!isRecord(data) || typeof data.status !== "string") {
    throw new Error("EWARS job status response did not contain a status");
  }
  return {
    job_id: typeof data.job_id === "string" ? data.job_id : undefined,
    status: data.status,
    error: typeof data.error === "string" ? data.error : undefined,
    message: typeof data.message === "string" ? data.message : undefined,
    queue_paused: typeof data.queue_paused === "boolean" ? data.queue_paused : undefined,
  };
}

export async function getEwarsJobResult(jobId: string): Promise<{
  statusCode: number;
  envelope: EwarsResultEnvelope | null;
}> {
  const { response, data } = await request(`jobs/${encodeURIComponent(jobId)}/result`);
  if (response.status === 202) return { statusCode: response.status, envelope: null };
  if (!response.ok) {
    throw new EwarsApiError(
      `EWARS job result request failed (HTTP ${response.status})${detailFrom(data)}`,
      response.status
    );
  }
  if (
    !isRecord(data) ||
    typeof data.status !== "string" ||
    typeof data.job_id !== "string" ||
    !("result" in data)
  ) {
    throw new Error("EWARS completed result response did not match the documented envelope");
  }
  return {
    statusCode: response.status,
    envelope: {
      job_id: data.job_id,
      type: typeof data.type === "string" ? data.type : "",
      status: data.status,
      result: data.result,
    },
  };
}
