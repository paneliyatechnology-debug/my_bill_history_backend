import { describe, it, expect } from "vitest";
import { of, lastValueFrom } from "rxjs";
import { ResponseTransformInterceptor } from "./interceptors/response-transform.interceptor";
import {
  serializePartySummary,
  serializePartyDetailRef,
  serializeDocumentRef,
} from "./serializers/base-response.serializer";
import {
  toNumber,
  toOptionalNumber,
  toIsoString,
  stripUndefined,
} from "./utils/response.mapper";

describe("Response Optimization & Sanitization", () => {
  it("strips sensitive keys recursively without mutating Dates or Decimals", async () => {
    const interceptor = new ResponseTransformInterceptor();
    const createdAt = new Date("2026-11-30T10:00:00.000Z");
    const mockDecimal = { toJSON: () => "1250.50" };
    const payload = {
      id: "user-1",
      fullName: "Jaydeep",
      passwordHash: "secret-hash",
      refreshTokenHash: "secret-refresh",
      otpHash: "1234",
      nested: {
        apiSecret: "top-secret",
        amount: mockDecimal,
        createdAt,
      },
      items: [{ id: "1", secretKey: "hidden" }],
    };

    const result: any = await lastValueFrom(
      interceptor.intercept({} as any, { handle: () => of(payload) }),
    );

    expect(result.id).toBe("user-1");
    expect(result.fullName).toBe("Jaydeep");
    expect(result.passwordHash).toBeUndefined();
    expect(result.refreshTokenHash).toBeUndefined();
    expect(result.otpHash).toBeUndefined();
    expect(result.nested.apiSecret).toBeUndefined();
    expect(result.nested.amount).toBe(mockDecimal);
    expect(result.nested.createdAt).toBe(createdAt);
    expect(result.items[0].secretKey).toBeUndefined();
  });

  it("serializes lightweight party and document summaries without internal fields", () => {
    const rawParty = {
      id: "p1",
      name: "Patel Store",
      phone: "9825012345",
      gstin: "24ABCDE1234F1Z6",
      stateCode: "24",
      type: "CUSTOMER",
      organizationId: "org-1",
      companyId: "comp-1",
      createdAt: new Date(),
    };

    const summary = serializePartySummary(rawParty);
    expect(summary).toEqual({
      id: "p1",
      name: "Patel Store",
      phone: "9825012345",
      gstin: "24ABCDE1234F1Z6",
      stateCode: "24",
      type: "CUSTOMER",
    });
    expect((summary as any).organizationId).toBeUndefined();
    expect((summary as any).companyId).toBeUndefined();

    const detailRef = serializePartyDetailRef(rawParty);
    expect(detailRef?.id).toBe("p1");
    expect((detailRef as any).organizationId).toBeUndefined();

    const doc = serializeDocumentRef({
      id: "inv-1",
      invoiceNumber: "INV/26-27/0001",
      invoiceDate: "2026-11-30",
      status: "ISSUED",
      grandTotal: "1500.25",
      companyId: "comp-1",
    });
    expect(doc).toEqual({
      id: "inv-1",
      invoiceNumber: "INV/26-27/0001",
      invoiceDate: "2026-11-30",
      status: "ISSUED",
      grandTotal: 1500.25,
    });
  });

  it("handles numeric, date, and undefined stripping helpers safely", () => {
    expect(toNumber("42.5")).toBe(42.5);
    expect(toNumber(null, 0)).toBe(0);
    expect(toOptionalNumber("")).toBeNull();
    expect(toOptionalNumber("99")).toBe(99);
    expect(toIsoString(new Date("2026-01-01T00:00:00.000Z"))).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(stripUndefined({ a: 1, b: undefined, c: null })).toEqual({
      a: 1,
      c: null,
    });
  });
});
