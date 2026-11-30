import { describe, it, expect, vi } from "vitest";
import { VouchersService } from "../vouchers/vouchers.service";
import { PurchaseOrdersService } from "../purchases/purchase-orders.service";
import { UsersService } from "../users/users.service";
import { BankAccountsController } from "../banking/bank-accounts.controller";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";
import { Gstr2bService } from "../gst/gstr2b.service";
import { TenantContext, UserRole } from "@billing/shared-types";

const mockTenant: TenantContext = {
  organizationId: "org-1",
  companyId: "comp-1",
  branchId: "branch-1",
  financialYearId: "fy-1",
  userId: "user-1",
};

describe("API Response Optimization Regression Suite", () => {
  describe("VouchersService.listVouchers", () => {
    it("returns journalEntries without duplicate lines and enforces tenant isolation", async () => {
      const findMany = vi.fn().mockResolvedValue([
        {
          id: "v-1",
          voucherNumber: "JV-001",
          voucherDate: new Date("2026-11-30"),
          voucherType: "JOURNAL",
          narration: "Adjustment",
          referenceNo: null,
          paymentMode: null,
          totalAmount: "1500.00",
          isCancelled: false,
          sourceDocument: null,
          sourceEntityId: null,
          financialYear: { id: "fy-1", name: "2026-27" },
          journalEntries: [
            {
              id: "je-1",
              accountId: "acc-1",
              debitAmount: "1500.00",
              creditAmount: "0.00",
              lineNarration: null,
              account: { id: "acc-1", name: "Cash", code: "CASH" },
            },
          ],
        },
      ]);
      const count = vi.fn().mockResolvedValue(1);
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({ voucher: { findMany, count } }),
        ),
      };

      const service = new VouchersService(prisma as any, {} as any, {} as any);
      const res = await service.listVouchers(mockTenant, { page: 1, limit: 10 });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyId: "comp-1" }),
        }),
      );
      expect(res.total).toBe(1);
      expect(res.page).toBe(1);
      expect(res.totalPages).toBe(1);
      expect(res.data[0].journalEntries).toHaveLength(1);
      expect(res.data[0].journalEntries[0].debitAmount).toBe(1500);
      expect(res.data[0].lines).toBeUndefined();
    });

    it("handles empty voucher list cleanly", async () => {
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({
            voucher: {
              findMany: vi.fn().mockResolvedValue([]),
              count: vi.fn().mockResolvedValue(0),
            },
          }),
        ),
      };
      const service = new VouchersService(prisma as any, {} as any, {} as any);
      const res = await service.listVouchers(mockTenant);
      expect(res.data).toEqual([]);
      expect(res.total).toBe(0);
    });
  });

  describe("PurchaseOrdersService.list & getById", () => {
    const sampleOrderRow = {
      id: "po-1",
      partyId: "party-1",
      orderNumber: "PO-001",
      orderDate: new Date("2026-11-30"),
      validTill: null,
      status: "OPEN",
      placeOfSupply: "24",
      taxableAmount: "1000.00",
      cgstAmount: "90.00",
      sgstAmount: "90.00",
      igstAmount: "0.00",
      freightAmount: "0.00",
      overallDiscount: "0.00",
      additionalCharges: null,
      grandTotal: "1180.00",
      notes: null,
      termsAndConditions: null,
      convertedInvoiceId: null,
      createdAt: new Date("2026-11-30T10:00:00Z"),
      party: { id: "party-1", name: "RkEnterprise", phone: "9510911130", gstin: null },
      items: [
        {
          id: "poi-1",
          itemId: "item-1",
          name: "Wheat",
          hsnCode: "1001",
          unit: "KG",
          quantity: "10",
          rate: "100",
          discountPercent: "0",
          taxRate: "18",
          taxableAmount: "1000",
          totalAmount: "1180",
        },
      ],
    };

    it("uses explicit select without include and strips internal DB fields", async () => {
      const findMany = vi.fn().mockResolvedValue([sampleOrderRow]);
      const count = vi.fn().mockResolvedValue(1);
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({ purchaseOrder: { findMany, count } }),
        ),
      };

      const service = new PurchaseOrdersService(prisma as any);
      const res = await service.list(mockTenant, { page: 1, limit: 20 });

      const queryArg = findMany.mock.calls[0][0];
      expect(queryArg.select).toBeDefined();
      expect(queryArg.include).toBeUndefined();
      expect(queryArg.where.companyId).toBe("comp-1");

      const item = res.items[0];
      expect(item.id).toBe("po-1");
      expect(item.grandTotal).toBe(1180);
      expect(item.validTill).toBeNull();
      expect(item.createdAt).toEqual(sampleOrderRow.createdAt);
      expect(item.items[0].quantity).toBe(10);
      expect((item as any).organizationId).toBeUndefined();
      expect((item as any).companyId).toBeUndefined();
      expect((item.items[0] as any).purchaseOrderId).toBeUndefined();
    });

    it("getById uses explicit select and maps numeric fields", async () => {
      const findFirst = vi.fn().mockResolvedValue(sampleOrderRow);
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({ purchaseOrder: { findFirst } }),
        ),
      };

      const service = new PurchaseOrdersService(prisma as any);
      const order = await service.getById("po-1", mockTenant);

      expect(findFirst.mock.calls[0][0].select).toBeDefined();
      expect(findFirst.mock.calls[0][0].include).toBeUndefined();
      expect(order.taxableAmount).toBe(1000);
      expect(order.items).toHaveLength(1);
    });
  });

  describe("UsersService.getUser", () => {
    it("selects safe fields only and never returns password/token/otp hashes", async () => {
      const findFirst = vi.fn().mockResolvedValue({
        id: "u-2",
        fullName: "Staff User",
        phone: "9876543210",
        email: "staff@example.com",
        username: "staff1",
        role: UserRole.ACCOUNTANT,
        customRoleId: "cr-1",
        isActive: true,
        dataScope: "ALL",
        maxInvoiceAmount: "50000",
        maxDiscountPercent: "10",
        canOverridePrice: false,
        joiningDate: null,
        lastLoginAt: null,
        sessionVersion: 1,
        createdAt: new Date("2026-11-01"),
        customRole: {
          id: "cr-1",
          name: "Senior Accountant",
          description: "Accounting role",
          permissions: [{ module: "invoices", action: "view", allowed: true }],
        },
        userPermissions: [{ module: "parties", action: "edit", allowed: true }],
        branchAssignments: [
          { isDefault: true, branch: { id: "b-1", name: "Main", code: "MAIN" } },
        ],
      });
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({ user: { findFirst } }),
        ),
      };

      const service = new UsersService(prisma as any, {} as any, {} as any);
      const user = await service.getUser(mockTenant, "u-2");

      const queryArg = findFirst.mock.calls[0][0];
      expect(queryArg.where).toEqual({ id: "u-2", organizationId: "org-1" });
      expect(queryArg.select).toBeDefined();
      expect(queryArg.include).toBeUndefined();
      expect(queryArg.select.passwordHash).toBeUndefined();
      expect(queryArg.select.refreshTokenHash).toBeUndefined();
      expect(queryArg.select.otpHash).toBeUndefined();

      expect((user as any).passwordHash).toBeUndefined();
      expect(user.customRole?.name).toBe("Senior Accountant");
      expect(user.branches).toHaveLength(1);
      expect(user.permissions.invoices.view).toBe(true);
      expect(user.overrides).toEqual([{ module: "parties", action: "edit", allowed: true }]);
    });
  });

  describe("BankAccountsController.getBankReconciliation", () => {
    it("uses minimal select on ledgerAccount and auditLog and computes summary", async () => {
      const ledgerFindFirst = vi.fn().mockResolvedValue({
        id: "acc-bank",
        name: "HDFC Bank",
        currentBalance: "10000.00",
      });
      const journalFindMany = vi.fn().mockResolvedValue([
        {
          id: "je-1",
          voucherId: "v-1",
          debitAmount: "2000.00",
          creditAmount: "0.00",
          voucher: {
            id: "v-1",
            voucherNumber: "REC-1",
            voucherType: "RECEIPT",
            voucherDate: new Date("2026-11-30"),
            narration: "Deposit",
          },
        },
      ]);
      const auditFindMany = vi.fn().mockResolvedValue([
        { entityId: "je-1", newState: { cleared: false, clearanceDate: null } },
      ]);
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({
            ledgerAccount: { findFirst: ledgerFindFirst },
            journalEntry: { findMany: journalFindMany },
            auditLog: { findMany: auditFindMany },
          }),
        ),
      };

      const controller = new BankAccountsController(prisma as any, {} as any);
      const res = await controller.getBankReconciliation("acc-bank", mockTenant);

      expect(ledgerFindFirst.mock.calls[0][0].select).toEqual({
        id: true,
        name: true,
        currentBalance: true,
      });
      expect(auditFindMany.mock.calls[0][0].select).toEqual({
        entityId: true,
        newState: true,
      });
      expect(res.summary).toEqual({
        bookBalance: 10000,
        reconciledBalance: 8000,
        unreconciledAmount: 2000,
      });
    });
  });

  describe("AuditService.getActivities", () => {
    it("uses explicit select on auditLog and preserves expected response shape", async () => {
      const findMany = vi.fn().mockResolvedValue([
        {
          id: "log-1",
          createdAt: new Date("2026-11-30T09:00:00Z"),
          userId: "user-1",
          action: "UPDATE",
          entityName: "Party",
          entityId: "p-1",
          previousState: { creditDays: 30 },
          newState: { creditDays: 45 },
          ipAddress: "127.0.0.1",
          userAgent: "Vitest",
          user: {
            id: "user-1",
            fullName: "Admin",
            phone: "9999999999",
            role: "COMPANY_ADMIN",
            email: "admin@test.com",
          },
        },
      ]);
      const count = vi.fn().mockResolvedValue(1);
      const groupBy = vi.fn().mockResolvedValue([{ userId: "user-1" }]);
      const prisma = {
        executeBypassRls: vi.fn((fn) =>
          fn({ auditLog: { findMany, count, groupBy } }),
        ),
      };

      const service = new AuditService(prisma as any);
      const res = await service.getActivities(mockTenant, { page: 1, limit: 25 });

      const queryArg = findMany.mock.calls[0][0];
      expect(queryArg.select).toBeDefined();
      expect(queryArg.include).toBeUndefined();
      expect(res.items[0].entityName).toBe("Party");
      expect(res.items[0].changesCount).toBeGreaterThan(0);
    });
  });

  describe("NotificationsService.syncDueRemindersForCompany", () => {
    it("uses minimal select with party name for due reminders", async () => {
      const salesFindMany = vi.fn().mockResolvedValue([]);
      const purchaseFindMany = vi.fn().mockResolvedValue([]);
      const prisma = {
        executeInTenantContext: vi.fn((_t, fn) =>
          fn({
            salesInvoice: { findMany: salesFindMany },
            purchaseInvoice: { findMany: purchaseFindMany },
          }),
        ),
      };

      const service = new NotificationsService(prisma as any, {} as any, {} as any);
      const res = await service.syncDueRemindersForCompany("comp-1", "org-1");

      expect(res).toEqual({ salesRemindersCreated: 0, purchaseRemindersCreated: 0 });
      expect(salesFindMany.mock.calls[0][0].select.party).toEqual({
        select: { name: true },
      });
      expect(purchaseFindMany.mock.calls[0][0].select.party).toEqual({
        select: { name: true },
      });
    });
  });

  describe("Gstr2bService.reconcilePeriod", () => {
    it("uses minimal select on purchaseInvoice and purchaseReturn", async () => {
      const gstr2bLineFindMany = vi.fn().mockResolvedValue([]);
      const purchaseFindMany = vi.fn().mockResolvedValue([]);
      const returnFindMany = vi.fn().mockResolvedValue([]);
      const reconFindMany = vi.fn().mockResolvedValue([]);

      const service = new Gstr2bService({} as any);
      await (service as any).reconcilePeriod(
        {
          gstr2bLine: { findMany: gstr2bLineFindMany },
          purchaseInvoice: { findMany: purchaseFindMany },
          purchaseReturn: { findMany: returnFindMany },
          gstr2bReconciliation: { findMany: reconFindMany },
        },
        mockTenant,
        "112026",
        { from: "2026-11-01", to: "2026-11-30" },
      );

      expect(purchaseFindMany.mock.calls[0][0].select.party).toEqual({
        select: { gstin: true },
      });
      expect(returnFindMany.mock.calls[0][0].select.party).toEqual({
        select: { gstin: true },
      });
    });
  });
});
