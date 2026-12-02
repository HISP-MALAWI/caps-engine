import { beforeEach, expect, it, vi } from "vitest";
import { buildMockContext } from "@/tests/utils/helpers.ts";
import { getOrgUnitsGeoJSON } from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";

vi.mock("@/shared/clients/dhis.ts", () => ({
  dhis2RestClient: { get: vi.fn() },
}));

const mockGet = vi.mocked(dhis2RestClient.get);

beforeEach(() => {
  vi.clearAllMocks();
});

async function getRequestedFields(includeGeometry?: boolean): Promise<string | null> {
  mockGet.mockResolvedValueOnce({
    data: {
      organisationUnits: [
        {
          id: "abcdefghijk",
          displayName: "District 17",
          code: "17",
          parent: { id: "abcdefghijz" },
          level: "2",
        },
      ],
    },
  } as never);

  await getOrgUnitsGeoJSON({
    ctx: buildMockContext(),
    config: { ids: ["abcdefghijk"] },
    includeGeometry,
  });

  const options = mockGet.mock.calls[0]?.[1];
  return new URLSearchParams(String(options?.params)).get("fields");
}

it("omits geometry when callers only need organisation-unit metadata", async () => {
  await expect(getRequestedFields(false)).resolves.not.toContain("geometry");
});

it("includes geometry by default for existing callers", async () => {
  await expect(getRequestedFields()).resolves.toContain("geometry");
});
