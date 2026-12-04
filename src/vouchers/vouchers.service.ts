import { randomUUID } from "node:crypto";
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  Logger,
} from "@nestjs/common";
import { TenantContext } from "@billing/shared-types";
import {
  validateJournalLines,
  validatePeriodAccess,
  buildReversalVoucherPlan,
  applyTransactionToBalance,
  calculateNaturalBalanceDelta,
  toMoney,
  toDecimal,
  Decimal,
} from "@billing/accounting-core";
import { DatabaseService } from "../database/database.service";
import { AuditService } from "../audit/audit.service";
import { CreateVoucherDto } from "./dto/create-voucher.dto";
import { ReverseVoucherDto } from "./dto/reverse-voucher.dto";
import { CreateReceiptVoucherDto, UpdateReceiptVoucherDto } from "./dto/create-receipt-voucher.dto";
import { CreateExpenseVoucherDto } from "./dto/create-expense-voucher.dto";
import { CreatePaymentOutVoucherDto } from "./dto/create-payment-out-voucher.dto";
import { CreateStaffPaymentDto } from "./dto/create-staff-payment.dto";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationType } from "@prisma/client";

@Injectable()
export class VouchersService {
  private readonly logger = new Logger(VouchersService.name);

  constructor(
    private readonly prisma: DatabaseService,
    private readonly audit: AuditService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Posts a new balanced double-entry voucher inside an atomic database transaction
   */
  async createVoucher(
    dto: CreateVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    if (!dto.voucherNumber || dto.voucherNumber.trim() === "") {
      throw new BadRequestException("Voucher number is required.");
    }
    if (!dto.voucherDate) {
      throw new BadRequestException("Voucher date is required.");
    }

    // 1. Validate Double-Entry Invariants (Debits == Credits, no negative/zero lines)
    const lineValidation = validateJournalLines(dto.lines);
    if (!lineValidation.isValid) {
      throw new BadRequestException(lineValidation.errors.join("; "));
    }

    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 2. Identify and Validate Financial Year & Period Lock
      let fy: any;
      if (dto.financialYearId) {
        fy = await tx.financialYear.findFirst({
          where: { id: dto.financialYearId, companyId: tenant.companyId },
        });
      } else {
        const vDate = new Date(dto.voucherDate);
        fy = await tx.financialYear.findFirst({
          where: {
            companyId: tenant.companyId,
            startDate: { lte: vDate },
            endDate: { gte: vDate },
          },
        });
        if (!fy) {
          // Fallback to active/current financial year
          fy = await tx.financialYear.findFirst({
            where: { companyId: tenant.companyId, isCurrent: true },
          });
        }
      }

      if (!fy) {
        throw new NotFoundException(
          `No valid financial year found for company ${tenant.companyId} and date ${dto.voucherDate}.`,
        );
      }

      const periodCheck = validatePeriodAccess(
        dto.voucherDate,
        tenant.companyId,
        fy,
      );
      if (!periodCheck.isAllowed) {
        throw new BadRequestException(periodCheck.reason);
      }

      // 3. Check for Duplicate Voucher Number in the same company & FY
      const duplicate = await tx.voucher.findUnique({
        where: {
          companyId_financialYearId_voucherType_voucherNumber: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: dto.voucherType as any,
            voucherNumber: dto.voucherNumber.trim(),
          },
        },
      });

      if (duplicate) {
        throw new ConflictException(
          `Voucher '${dto.voucherNumber}' already exists for this financial year and voucher type.`,
        );
      }

      // 4. Fetch and Verify all Referenced Ledger Accounts
      const accountIds = dto.lines.map((l) => l.accountId);
      const accounts = await tx.ledgerAccount.findMany({
        where: {
          id: { in: accountIds },
          companyId: tenant.companyId,
        },
        include: { group: true },
      });

      if (accounts.length !== new Set(accountIds).size) {
        throw new BadRequestException(
          "One or more referenced ledger accounts do not exist in this company.",
        );
      }

      const accountMap = new Map(accounts.map((a) => [a.id, a]));

      // Verify all accounts are active
      for (const line of dto.lines) {
        const acc = accountMap.get(line.accountId);
        if (acc && !acc.isActive) {
          throw new BadRequestException(
            `Ledger account '${acc.name}' is inactive and cannot receive postings.`,
          );
        }
      }

      // Contra voucher invariant: At least one line must be a Cash or Bank account
      if (dto.voucherType === "CONTRA") {
        const hasCashOrBank = dto.lines.some((line) => {
          const acc = accountMap.get(line.accountId);
          return (
            acc?.isBankLedger ||
            acc?.isCashLedger ||
            acc?.group?.name?.toLowerCase().includes("bank") ||
            acc?.group?.name?.toLowerCase().includes("cash")
          );
        });
        if (!hasCashOrBank) {
          throw new BadRequestException(
            "Contra vouchers must involve at least one Cash or Bank account.",
          );
        }
      }

      // 5. Create Voucher Header
      const voucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: dto.voucherType as any,
          voucherNumber: dto.voucherNumber.trim(),
          voucherDate: new Date(dto.voucherDate),
          referenceNo: dto.referenceNo?.trim(),
          narration: dto.narration?.trim(),
          narrationGujarati: dto.narrationGujarati?.trim(),
          totalAmount: lineValidation.totalDebit.toNumber(),
          isAutoGenerated: false,
          isCancelled: false,
        },
      });

      // 6. Insert Journal Lines & Atomically Update Ledger Account Balances
      const createdLines: any[] = [];
      for (let i = 0; i < dto.lines.length; i++) {
        const line = dto.lines[i];
        const acc = accountMap.get(line.accountId)!;
        const dr = toMoney(line.debitAmount || 0);
        const cr = toMoney(line.creditAmount || 0);

        const journalEntry = await tx.journalEntry.create({
          data: {
            voucherId: voucher.id,
            accountId: line.accountId,
            debitAmount: dr.toNumber(),
            creditAmount: cr.toNumber(),
            lineNarration: line.lineNarration?.trim(),
            sequenceOrder: line.sequenceOrder || i + 1,
          },
        });
        createdLines.push(journalEntry);

        // Update Account Current Balance according to Account Nature
        const newBalance = applyTransactionToBalance(
          acc.group.nature as any,
          acc.currentBalance.toString(),
          dr,
          cr,
        );

        await tx.ledgerAccount.update({
          where: { id: acc.id },
          data: { currentBalance: newBalance.toNumber() },
        });
      }

      // 7. Audit Logging (atomic with voucher creation)
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "POST_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: {
            voucherNumber: voucher.voucherNumber,
            voucherType: voucher.voucherType,
            totalAmount: voucher.totalAmount,
            linesCount: createdLines.length,
          },
        },
        tx,
      );

      return {
        ...voucher,
        journalEntries: createdLines,
      };
    });
  }

  /**
   * Reverse an existing posted voucher with an atomic contra correction
   */
  async reverseVoucher(
    id: string,
    dto: ReverseVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    if (!dto.reason || dto.reason.trim() === "") {
      throw new BadRequestException("Reversal reason is required.");
    }

    const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const original = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId },
        include: {
          financialYear: true,
          journalEntries: {
            include: { account: { include: { group: true } } },
            orderBy: { sequenceOrder: "asc" },
          },
          allocations: {
            include: { salesInvoice: true, purchaseInvoice: true },
          },
        },
      });

      if (!original) {
        throw new NotFoundException(`Voucher '${id}' not found.`);
      }

      if (original.isCancelled) {
        throw new BadRequestException(
          `Voucher '${original.voucherNumber}' is already cancelled or reversed.`,
        );
      }

      // Period lock check on original FY
      if (original.financialYear.isLocked) {
        throw new BadRequestException(
          `Financial year ${original.financialYear.name} is locked. Cannot reverse vouchers in locked periods.`,
        );
      }

      // Build contra reversal plan
      const plan = buildReversalVoucherPlan(
        {
          id: original.id,
          voucherNumber: original.voucherNumber,
          voucherDate: original.voucherDate,
          narration: original.narration,
          journalEntries: original.journalEntries.map((e) => ({
            accountId: e.accountId,
            debitAmount: e.debitAmount.toString(),
            creditAmount: e.creditAmount.toString(),
            lineNarration: e.lineNarration,
            sequenceOrder: e.sequenceOrder,
          })),
        },
        dto.reason.trim(),
        dto.reversalVoucherNumber?.trim(),
      );

      // Check if reversal voucher number already exists
      const duplicate = await tx.voucher.findUnique({
        where: {
          companyId_financialYearId_voucherType_voucherNumber: {
            companyId: tenant.companyId,
            financialYearId: original.financialYearId,
            voucherType: "JOURNAL",
            voucherNumber: plan.reversalVoucherNumber,
          },
        },
      });

      if (duplicate) {
        throw new ConflictException(
          `Reversal voucher number '${plan.reversalVoucherNumber}' already exists.`,
        );
      }

      // Mark original as cancelled
      await tx.voucher.update({
        where: { id: original.id },
        data: { isCancelled: true },
      });

      // Create Reversal Voucher
      const reversalDate = dto.reversalDate
        ? new Date(dto.reversalDate)
        : original.voucherDate;
      const reversalVoucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: original.financialYearId,
          voucherType: "JOURNAL",
          voucherNumber: plan.reversalVoucherNumber,
          voucherDate: reversalDate,
          referenceNo: original.voucherNumber,
          narration: plan.narration,
          narrationGujarati: plan.narrationGujarati,
          totalAmount: original.totalAmount,
          isAutoGenerated: false,
          isCancelled: false,
          sourceDocument: "VOUCHER_REVERSAL",
          sourceEntityId: original.id,
        },
      });

      // Insert contra journal lines & revert balances
      const createdContraLines: any[] = [];
      for (const line of plan.lines) {
        const originalEntry = original.journalEntries.find(
          (e) => e.accountId === line.accountId,
        )!;
        const acc = originalEntry.account;
        const dr = toMoney(line.debitAmount);
        const cr = toMoney(line.creditAmount);

        const contraEntry = await tx.journalEntry.create({
          data: {
            voucherId: reversalVoucher.id,
            accountId: line.accountId,
            debitAmount: dr.toNumber(),
            creditAmount: cr.toNumber(),
            lineNarration: line.lineNarration,
            sequenceOrder: line.sequenceOrder,
          },
        });
        createdContraLines.push(contraEntry);

        // Apply contra transaction to account balance
        const newBalance = applyTransactionToBalance(
          acc.group.nature as any,
          acc.currentBalance.toString(),
          dr,
          cr,
        );

        await tx.ledgerAccount.update({
          where: { id: acc.id },
          data: { currentBalance: newBalance.toNumber() },
        });
      }

      // Put settled sales invoices or purchase invoices back when a voucher is reversed.
      for (const alloc of original.allocations || []) {
        if (alloc.salesInvoice) {
          const inv = alloc.salesInvoice;
          if (inv.status !== "CANCELLED") {
            const applied = toMoney(alloc.allocatedAmount).plus(
              toMoney(alloc.cashDiscount),
            );
            let newPaid = toMoney(inv.paidAmount).minus(applied);
            if (newPaid.lessThan(0)) newPaid = new Decimal(0);
            const newBalance = toMoney(inv.balanceAmount).plus(applied);
            const newStatus = newBalance.lessThanOrEqualTo(0)
              ? "PAID"
              : newPaid.greaterThan(0)
                ? "PARTIALLY_PAID"
                : "ISSUED";
            await tx.salesInvoice.update({
              where: { id: inv.id },
              data: {
                paidAmount: newPaid.toNumber(),
                balanceAmount: newBalance.toNumber(),
                status: newStatus as any,
              },
            });
          }
        } else if (alloc.purchaseInvoice) {
          const pinv = alloc.purchaseInvoice;
          const applied = toMoney(alloc.allocatedAmount).plus(
            toMoney(alloc.cashDiscount),
          );
          let newPaid = toMoney(pinv.paidAmount).minus(applied);
          if (newPaid.lessThan(0)) newPaid = new Decimal(0);
          const newBalance = toMoney(pinv.balanceAmount).plus(applied);
          await tx.purchaseInvoice.update({
            where: { id: pinv.id },
            data: {
              paidAmount: newPaid.toNumber(),
              balanceAmount: newBalance.toNumber(),
            },
          });
        }
      }

      // Audit Logging (atomic with voucher reversal)
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "REVERSE_VOUCHER",
          entityName: "Voucher",
          entityId: original.id,
          previousState: { isCancelled: false },
          newState: {
            isCancelled: true,
            reversalVoucherId: reversalVoucher.id,
            reversalVoucherNumber: reversalVoucher.voucherNumber,
          },
        },
        tx,
      );

      return {
        originalVoucherId: original.id,
        isCancelled: true,
        reversalVoucher: {
          ...reversalVoucher,
          journalEntries: createdContraLines,
        },
      };
    });

    // Post-commit notification dispatch
    try {
      await this.notificationsService.createNotification({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        type: NotificationType.PAYMENT_REVERSED,
        title: "Voucher Reversal",
        message: `Voucher #${result.reversalVoucher.voucherNumber} posted reversing Voucher #${id}. Reason: ${dto.reason}.`,
        entityType: "VOUCHER",
        entityId: result.reversalVoucher.id,
        data: {
          originalVoucherId: id,
          reversalVoucherId: result.reversalVoucher.id,
          reason: dto.reason,
          action: "OPEN_VOUCHERS",
        },
        deepLink: `/accounting/vouchers`,
      });
    } catch (notifErr: any) {
      this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
    }

    return result;
  }

  /**
   * Search and paginate posted vouchers
   */
  async listVouchers(
    tenant: TenantContext,
    query?: {
      voucherType?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      isCancelled?: boolean;
      page?: number;
      limit?: number;
    },
  ): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const page = Math.max(1, Number(query?.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(query?.limit) || 50));
      const skip = (page - 1) * limit;

      const where: any = { companyId: tenant.companyId };

      if (query?.voucherType) {
        where.voucherType = query.voucherType;
      }

      if (query?.isCancelled !== undefined) {
        where.isCancelled = String(query.isCancelled) === "true";
      }

      if (query?.startDate || query?.endDate) {
        where.voucherDate = {};
        if (query.startDate) where.voucherDate.gte = new Date(query.startDate);
        if (query.endDate) where.voucherDate.lte = new Date(query.endDate);
      }

      if (query?.search && query.search.trim() !== "") {
        const s = query.search.trim();
        where.OR = [
          { voucherNumber: { contains: s, mode: "insensitive" } },
          { narration: { contains: s, mode: "insensitive" } },
          { referenceNo: { contains: s, mode: "insensitive" } },
        ];
      }

      const [rows, total] = await Promise.all([
        tx.voucher.findMany({
          where,
          select: {
            id: true,
            voucherNumber: true,
            voucherDate: true,
            voucherType: true,
            narration: true,
            referenceNo: true,
            paymentMode: true,
            totalAmount: true,
            isCancelled: true,
            sourceDocument: true,
            sourceEntityId: true,
            financialYear: { select: { id: true, name: true } },
            journalEntries: {
              select: {
                id: true,
                accountId: true,
                debitAmount: true,
                creditAmount: true,
                lineNarration: true,
                account: {
                  select: {
                    id: true,
                    name: true,
                    code: true,
                    isBankLedger: true,
                    isCashLedger: true,
                    isPartyLedger: true,
                  },
                },
              },
              orderBy: { sequenceOrder: "asc" },
            },
          },
          orderBy: [{ voucherDate: "desc" }, { createdAt: "desc" }],
          skip,
          take: limit,
        }),
        tx.voucher.count({ where }),
      ]);

      return {
        data: rows.map((v) => {
          const entries = v.journalEntries.map((j) => ({
            id: j.id,
            accountId: j.accountId,
            debitAmount: Number(j.debitAmount || 0),
            creditAmount: Number(j.creditAmount || 0),
            lineNarration: j.lineNarration ?? null,
            account: j.account ?? null,
          }));
          return {
            id: v.id,
            voucherNumber: v.voucherNumber,
            voucherDate: v.voucherDate,
            voucherType: v.voucherType,
            narration: v.narration ?? null,
            referenceNo: v.referenceNo ?? null,
            paymentMode: v.paymentMode ?? null,
            totalAmount: Number(v.totalAmount || 0),
            isCancelled: v.isCancelled,
            sourceDocument: v.sourceDocument ?? null,
            sourceEntityId: v.sourceEntityId ?? null,
            financialYear: v.financialYear ?? null,
            journalEntries: entries,
          };
        }),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    });
  }

  /**
   * Get single voucher by ID
   */
  async getVoucherById(id: string, tenant: TenantContext): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const voucher = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId },
        select: {
          id: true,
          voucherNumber: true,
          voucherDate: true,
          voucherType: true,
          narration: true,
          referenceNo: true,
          paymentMode: true,
          totalAmount: true,
          isCancelled: true,
          sourceDocument: true,
          sourceEntityId: true,
          financialYear: { select: { id: true, name: true } },
          journalEntries: {
            select: {
              id: true,
              accountId: true,
              debitAmount: true,
              creditAmount: true,
              lineNarration: true,
              sequenceOrder: true,
              account: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                  partyId: true,
                  isPartyLedger: true,
                  isCashLedger: true,
                  isBankLedger: true,
                  group: { select: { id: true, name: true, nature: true } },
                  party: { select: { id: true, name: true } },
                },
              },
            },
            orderBy: { sequenceOrder: "asc" },
          },
          allocations: {
            select: {
              id: true,
              invoiceId: true,
              purchaseInvoiceId: true,
              allocatedAmount: true,
              cashDiscount: true,
              salesInvoice: {
                select: {
                  id: true,
                  invoiceNumber: true,
                  invoiceDate: true,
                  grandTotal: true,
                  balanceAmount: true,
                  paidAmount: true,
                  partyId: true,
                },
              },
              purchaseInvoice: {
                select: {
                  id: true,
                  vendorInvoiceNumber: true,
                  invoiceDate: true,
                  grandTotal: true,
                  balanceAmount: true,
                  paidAmount: true,
                  partyId: true,
                },
              },
            },
          },
        },
      });

      if (!voucher) {
        throw new NotFoundException(`Voucher '${id}' not found.`);
      }

      if (voucher.voucherType === "PAYMENT") {
        return {
          ...voucher,
          ...shapePaymentOut(voucher, true),
        };
      }

      return {
        ...voucher,
        ...shapeReceipt(voucher, true),
      };
    });
  }

  /**
   * Payment In list: receipt vouchers with party, settled amount, and mode.
   */
  async listReceipts(
    tenant: TenantContext,
    query?: {
      startDate?: string;
      endDate?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const page = Math.max(1, Number(query?.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(query?.limit) || 50));
      const skip = (page - 1) * limit;

      const where: any = {
        companyId: tenant.companyId,
        voucherType: "RECEIPT",
      };

      if (query?.startDate || query?.endDate) {
        where.voucherDate = {};
        if (query.startDate) where.voucherDate.gte = new Date(query.startDate);
        if (query.endDate) {
          const end = new Date(query.endDate);
          if (/^\d{4}-\d{2}-\d{2}$/.test(query.endDate)) {
            end.setUTCHours(23, 59, 59, 999);
          }
          where.voucherDate.lte = end;
        }
      }

      if (query?.search && query.search.trim() !== "") {
        const s = query.search.trim();
        where.OR = [
          { voucherNumber: { contains: s, mode: "insensitive" } },
          { narration: { contains: s, mode: "insensitive" } },
          { referenceNo: { contains: s, mode: "insensitive" } },
          {
            journalEntries: {
              some: {
                account: {
                  OR: [
                    { name: { contains: s, mode: "insensitive" } },
                    {
                      party: {
                        name: { contains: s, mode: "insensitive" },
                      },
                    },
                  ],
                },
              },
            },
          },
        ];
      }

      const receiptSelect = {
        id: true,
        voucherNumber: true,
        voucherDate: true,
        paymentMode: true,
        narration: true,
        referenceNo: true,
        isCancelled: true,
        journalEntries: {
          select: {
            debitAmount: true,
            creditAmount: true,
            account: {
              select: {
                id: true,
                name: true,
                partyId: true,
                isPartyLedger: true,
                isCashLedger: true,
                isBankLedger: true,
                party: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: { sequenceOrder: "asc" as const },
        },
        allocations: {
          select: {
            allocatedAmount: true,
            cashDiscount: true,
          },
        },
      };

      const [rows, total] = await Promise.all([
        tx.voucher.findMany({
          where,
          select: receiptSelect,
          orderBy: [{ voucherDate: "desc" }, { createdAt: "desc" }],
          skip,
          take: limit,
        }),
        tx.voucher.count({ where }),
      ]);

      const fyId =
        tenant.financialYearId ||
        (
          await tx.financialYear.findFirst({
            where: { companyId: tenant.companyId, isCurrent: true },
            select: { id: true },
          })
        )?.id;

      let nextNumber = "1";
      if (fyId) {
        const numbered = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId: fyId,
            voucherType: "RECEIPT",
          },
          select: { voucherNumber: true },
        });
        nextNumber = String(maxNumericReceiptNumber(numbered) + 1);
      }

      return {
        data: rows.map((row) => shapeReceipt(row)),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        nextNumber,
      };
    });
  }

  /**
   * Payment Out list: payment vouchers with party, settled amount, and mode.
   */
  async listPaymentsOut(
    tenant: TenantContext,
    query?: {
      startDate?: string;
      endDate?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const page = Math.max(1, Number(query?.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(query?.limit) || 50));
      const skip = (page - 1) * limit;

      const where: any = {
        companyId: tenant.companyId,
        voucherType: "PAYMENT",
      };

      if (query?.startDate || query?.endDate) {
        where.voucherDate = {};
        if (query.startDate) where.voucherDate.gte = new Date(query.startDate);
        if (query.endDate) {
          const end = new Date(query.endDate);
          if (/^\d{4}-\d{2}-\d{2}$/.test(query.endDate)) {
            end.setUTCHours(23, 59, 59, 999);
          }
          where.voucherDate.lte = end;
        }
      }

      if (query?.search && query.search.trim() !== "") {
        const s = query.search.trim();
        where.OR = [
          { voucherNumber: { contains: s, mode: "insensitive" } },
          { narration: { contains: s, mode: "insensitive" } },
          { referenceNo: { contains: s, mode: "insensitive" } },
          {
            journalEntries: {
              some: {
                account: {
                  OR: [
                    { name: { contains: s, mode: "insensitive" } },
                    {
                      party: {
                        name: { contains: s, mode: "insensitive" },
                      },
                    },
                  ],
                },
              },
            },
          },
        ];
      }

      const paymentSelect = {
        id: true,
        voucherNumber: true,
        voucherDate: true,
        paymentMode: true,
        narration: true,
        referenceNo: true,
        isCancelled: true,
        journalEntries: {
          select: {
            debitAmount: true,
            creditAmount: true,
            account: {
              select: {
                id: true,
                name: true,
                partyId: true,
                isPartyLedger: true,
                isCashLedger: true,
                isBankLedger: true,
                party: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: { sequenceOrder: "asc" as const },
        },
        allocations: {
          select: {
            allocatedAmount: true,
            cashDiscount: true,
          },
        },
      };

      const [rows, total] = await Promise.all([
        tx.voucher.findMany({
          where,
          select: paymentSelect,
          orderBy: [{ voucherDate: "desc" }, { createdAt: "desc" }],
          skip,
          take: limit,
        }),
        tx.voucher.count({ where }),
      ]);

      const fyId =
        tenant.financialYearId ||
        (
          await tx.financialYear.findFirst({
            where: { companyId: tenant.companyId, isCurrent: true },
            select: { id: true },
          })
        )?.id;

      let nextNumber = "1";
      if (fyId) {
        const numbered = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId: fyId,
            voucherType: "PAYMENT",
          },
          select: { voucherNumber: true },
        });
        const existingSet = new Set(
          numbered.map((r) => r.voucherNumber?.trim().toUpperCase()).filter(Boolean),
        );
        let seq = maxNumericPaymentNumber(numbered) + 1;
        let candidate = String(seq);
        while (
          existingSet.has(candidate.toUpperCase()) ||
          existingSet.has(`PAY-${candidate}`.toUpperCase())
        ) {
          seq++;
          candidate = String(seq);
        }
        nextNumber = candidate;
      }

      return {
        data: rows.map((row) => shapePaymentOut(row)),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        nextNumber,
      };
    });
  }

  /**
   * Post Payment Out Voucher with Bill Matching (Payment Allocation against Purchase Invoices)
   */
  async createPaymentOutVoucher(
    dto: CreatePaymentOutVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    const paymentMode = normalizePaymentMode(dto.paymentMode);

    const rawAmount = dto.amount !== undefined ? dto.amount : (dto as any).amountPaid;
    const amountPaid = toMoney(rawAmount || 0);
    if (amountPaid.lessThan(0)) {
      throw new BadRequestException("Amount paid cannot be negative.");
    }
    const rawDiscount = dto.discount !== undefined ? dto.discount : (dto as any).discountAmount;
    const headerDiscount = toMoney(rawDiscount || 0);
    if (headerDiscount.lessThan(0)) {
      throw new BadRequestException("Discount cannot be negative.");
    }
    if (amountPaid.equals(0) && headerDiscount.equals(0)) {
      throw new BadRequestException("Amount paid or discount must be greater than zero.");
    }

    const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Validate Party (Supplier)
      const party = await tx.party.findFirst({
        where: { id: dto.partyId, companyId: tenant.companyId },
        include: { ledgerAccount: true },
      });
      if (!party) {
        throw new NotFoundException(`Party '${dto.partyId}' not found.`);
      }

      if (party.type === "CUSTOMER") {
        await tx.party.update({
          where: { id: party.id },
          data: { type: "BOTH" },
        });
      }

      // 2. Validate Financial Year & Period
      const vDate = dto.voucherDate ? new Date(dto.voucherDate) : new Date();
      let fy = await tx.financialYear.findFirst({
        where: {
          companyId: tenant.companyId,
          startDate: { lte: vDate },
          endDate: { gte: vDate },
        },
      });
      if (!fy) {
        fy = await tx.financialYear.findFirst({
          where: { companyId: tenant.companyId, isCurrent: true },
        });
      }
      if (!fy) {
        throw new NotFoundException(
          `No open financial year found for company on ${dto.voucherDate}.`,
        );
      }
      const periodCheck = validatePeriodAccess(vDate, tenant.companyId, fy);
      if (!periodCheck.isAllowed) {
        throw new BadRequestException(periodCheck.reason);
      }

      // 3. Paid From Account (Cash or Bank)
      let paidFromAccount: any;
      if (dto.paidFromAccountId) {
        paidFromAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.paidFromAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        paidFromAccount = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Cash Account" },
          include: { group: true },
        });
        if (!paidFromAccount) {
          paidFromAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isCashLedger: true },
            include: { group: true },
          });
        }
      }
      if (!paidFromAccount) {
        throw new NotFoundException(
          "Paid-from (Cash/Bank) account not found in this company.",
        );
      }

      // 4. Supplier Account
      const supplierAccount = await this.resolvePartyLedgerAccount(
        tx,
        tenant,
        party,
        "Sundry Creditors",
        "LIABILITY",
        "CR",
      );

      // 5. Allocations (Settling purchase invoices)
      let totalSettled = new Decimal(0);
      let totalRowDiscount = new Decimal(0);
      const invoiceUpdates: Array<{
        invoice: any;
        settled: Decimal;
        discount: Decimal;
      }> = [];

      const seenInvoices = new Set<string>();
      for (const alloc of dto.allocations || []) {
        const invId = alloc.purchaseInvoiceId || (alloc as any).invoiceId;
        if (!invId) continue;
        if (seenInvoices.has(invId)) {
          throw new BadRequestException(
            "The same purchase invoice cannot be settled twice on one payment.",
          );
        }
        seenInvoices.add(invId);
        const inv = await tx.purchaseInvoice.findFirst({
          where: { id: invId, companyId: tenant.companyId },
        });
        if (!inv) {
          throw new NotFoundException(
            `Purchase invoice '${invId}' not found.`,
          );
        }
        if (inv.partyId !== party.id) {
          throw new BadRequestException(
            `Invoice '${inv.vendorInvoiceNumber}' belongs to a different party.`,
          );
        }
        const rowCash = toMoney(alloc.amount !== undefined ? alloc.amount : (alloc as any).settledAmount || 0);
        const rowDisc = toMoney(alloc.cashDiscount !== undefined ? alloc.cashDiscount : (alloc as any).cashDiscountReceived || 0);
        const allocTotal = rowCash.plus(rowDisc);
        if (allocTotal.lessThanOrEqualTo(0)) continue;
        const invBalance = toMoney(inv.balanceAmount);

        if (allocTotal.greaterThan(invBalance)) {
          throw new BadRequestException(
            `Settlement amount of ₹${allocTotal.toString()} exceeds pending balance of ₹${invBalance.toString()} on invoice #${inv.vendorInvoiceNumber}.`,
          );
        }

        totalSettled = totalSettled.plus(rowCash);
        totalRowDiscount = totalRowDiscount.plus(rowDisc);
        invoiceUpdates.push({ invoice: inv, settled: rowCash, discount: rowDisc });
      }

      if (invoiceUpdates.length > 0 && totalSettled.greaterThan(amountPaid)) {
        throw new BadRequestException(
          `Sum of allocated invoice amounts (₹${totalSettled.toString()}) cannot exceed amount paid (₹${amountPaid.toString()}).`,
        );
      }

      // Distribute any unallocated headerDiscount across allocated invoices
      if (headerDiscount.greaterThan(totalRowDiscount) && invoiceUpdates.length > 0) {
        let remainingDisc = headerDiscount.minus(totalRowDiscount);
        for (const item of invoiceUpdates) {
          if (remainingDisc.lessThanOrEqualTo(0)) break;
          const invBalance = toMoney(item.invoice.balanceAmount);
          const room = Decimal.max(0, invBalance.minus(item.settled).minus(item.discount));
          if (room.greaterThan(0)) {
            const addDisc = Decimal.min(remainingDisc, room);
            item.discount = item.discount.plus(addDisc);
            remainingDisc = remainingDisc.minus(addDisc);
          }
        }
      }

      const totalDiscount = headerDiscount.greaterThan(totalRowDiscount)
        ? headerDiscount
        : totalRowDiscount;

      // 6. Build Double-Entry Journal Lines
      const voucherLines: Array<{
        accountId: string;
        debitAmount: number;
        creditAmount: number;
        lineNarration: string;
      }> = [];

      // DR Supplier Ledger for Total Debit (amountPaid + discount)
      const totalSupplierDebit = amountPaid.plus(totalDiscount);
      voucherLines.push({
        accountId: supplierAccount.id,
        debitAmount: totalSupplierDebit.toNumber(),
        creditAmount: 0,
        lineNarration: `Payment to ${party.name}`,
      });

      // CR Paid-From (Cash/Bank) for Amount Paid
      if (amountPaid.greaterThan(0)) {
        voucherLines.push({
          accountId: paidFromAccount.id,
          debitAmount: 0,
          creditAmount: amountPaid.toNumber(),
          lineNarration: `Payment out to ${party.name}`,
        });
      }

      // CR Discount Received for Cash Discount if any
      if (totalDiscount.greaterThan(0)) {
        let discountAcc = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Discount Received" },
        });
        if (!discountAcc) {
          discountAcc = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Discount", mode: "insensitive" },
            },
          });
        }
        if (!discountAcc) {
          const incomeGroup = await tx.ledgerGroup.findFirst({
            where: { companyId: tenant.companyId, nature: "INCOME" },
          });
          if (incomeGroup) {
            discountAcc = await tx.ledgerAccount.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                groupId: incomeGroup.id,
                name: "Discount Received",
                openingType: "CR",
                currentBalance: 0,
              },
            });
          }
        }
        if (discountAcc) {
          voucherLines.push({
            accountId: discountAcc.id,
            debitAmount: 0,
            creditAmount: totalDiscount.toNumber(),
            lineNarration: "Discount received on payment to supplier",
          });
        }
      }

      // Validate lines
      const validation = validateJournalLines(voucherLines);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errors.join("; "));
      }

      // 7. Voucher Number
      let voucherNumber = dto.paymentNumber ? String(dto.paymentNumber).trim() : "";
      if (!voucherNumber) {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${`payment_out:${tenant.companyId}:${fy.id}`})::bigint)
        `;
        const numbered = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: "PAYMENT",
          },
          select: { voucherNumber: true },
        });
        const existingSet = new Set(
          numbered.map((r) => r.voucherNumber?.trim().toUpperCase()).filter(Boolean),
        );
        let seq = maxNumericPaymentNumber(numbered) + 1;
        let candidate = `PAY-${seq}`;
        while (existingSet.has(candidate.toUpperCase())) {
          seq++;
          candidate = `PAY-${seq}`;
        }
        voucherNumber = candidate;
      }

      let duplicate = await tx.voucher.findUnique({
        where: {
          companyId_financialYearId_voucherType_voucherNumber: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: "PAYMENT",
            voucherNumber,
          },
        },
      });

      // If duplicate voucher number exists for this FY, auto-advance to the next unique sequence number
      if (duplicate) {
        const numbered = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: "PAYMENT",
          },
          select: { voucherNumber: true },
        });
        const existingSet = new Set(
          numbered.map((r) => r.voucherNumber?.trim().toUpperCase()).filter(Boolean),
        );

        let prefix = "PAY-";
        let seq = 1;
        const match = voucherNumber.match(/^(.*?)(\d+)$/);
        if (match) {
          prefix = match[1];
          seq = parseInt(match[2], 10);
        } else {
          prefix = `${voucherNumber}-`;
          seq = 1;
        }

        let candidate = voucherNumber;
        while (existingSet.has(candidate.trim().toUpperCase())) {
          seq++;
          candidate = `${prefix}${seq}`;
        }
        voucherNumber = candidate;
      }

      // 8. Create Voucher
      const voucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "PAYMENT",
          voucherNumber,
          voucherDate: vDate,
          referenceNo: dto.referenceNo || null,
          paymentMode,
          narration: `${dto.narration || `Payment to ${party.name}`}${paidFromAccount.isBankLedger && !(dto.narration || "").toLowerCase().includes(paidFromAccount.name.toLowerCase()) ? ` (Bank: ${paidFromAccount.name})` : ""}`,
          narrationGujarati: dto.narrationGujarati || null,
          totalAmount: totalSupplierDebit.toNumber(),
          isAutoGenerated: false,
          isCancelled: false,
          sourceDocument: "PAYMENT_OUT",
          sourceEntityId: party.id,
        },
      });

      // Insert Journal Entries & Update Account Balances
      for (let i = 0; i < voucherLines.length; i++) {
        const vl = voucherLines[i];
        await tx.journalEntry.create({
          data: {
            voucherId: voucher.id,
            accountId: vl.accountId,
            debitAmount: vl.debitAmount,
            creditAmount: vl.creditAmount,
            lineNarration: vl.lineNarration,
            sequenceOrder: i + 1,
          },
        });

        const acc = await tx.ledgerAccount.findUnique({
          where: { id: vl.accountId },
          include: { group: true },
        });
        if (acc) {
          const newBal = applyTransactionToBalance(
            acc.group.nature as any,
            acc.currentBalance.toString(),
            toMoney(vl.debitAmount),
            toMoney(vl.creditAmount),
          );
          await tx.ledgerAccount.update({
            where: { id: acc.id },
            data: { currentBalance: newBal.toNumber() },
          });
        }
      }

      // 9. Create PaymentAllocation records and update purchase invoice balances
      const createdAllocations: any[] = [];
      for (const item of invoiceUpdates) {
        const allocRecord = await tx.paymentAllocation.create({
          data: {
            voucherId: voucher.id,
            purchaseInvoiceId: item.invoice.id,
            allocatedAmount: item.settled.toNumber(),
            cashDiscount: item.discount.toNumber(),
            allocationDate: vDate,
          },
        });
        createdAllocations.push(allocRecord);

        const totalApplied = item.settled.plus(item.discount);
        const newPaid = toMoney(item.invoice.paidAmount).plus(totalApplied);
        const newBalance = toMoney(item.invoice.balanceAmount).minus(totalApplied);

        await tx.purchaseInvoice.update({
          where: { id: item.invoice.id },
          data: {
            paidAmount: newPaid.toNumber(),
            balanceAmount: newBalance.toNumber(),
          },
        });
      }

      // 10. Audit Log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "POST_PAYMENT_OUT_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: {
            voucherNumber,
            amountPaid: amountPaid.toNumber(),
            partyId: party.id,
          },
        },
        tx,
      );

      return {
        ...voucher,
        partyName: party.name,
        allocations: createdAllocations,
      };
    });

    // Post-commit notification dispatch
    try {
      const payAmountNum = Number(result.totalAmount || dto.amount);
      const supplierName = result.partyName || "Supplier";
      await this.notificationsService.createNotification({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        type: NotificationType.PAYMENT_SENT,
        title: "Payment Sent",
        message: `Payment Sent: ₹${payAmountNum.toLocaleString("en-IN", { minimumFractionDigits: 2 })} paid to ${supplierName}. Voucher #${result.voucherNumber}.`,
        entityType: "PURCHASE_PAYMENT",
        entityId: result.id,
        data: {
          amount: payAmountNum,
          currency: "INR",
          partyId: dto.partyId,
          partyName: supplierName,
          voucherNumber: result.voucherNumber,
          paymentDate: dto.voucherDate,
          paymentMode: dto.paymentMode || "CASH",
          referenceNumber: dto.referenceNo,
          action: "OPEN_PAYMENT",
        },
        deepLink: `/purchases/payment-out/${result.id}`,
      });
    } catch (notifErr: any) {
      this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
    }

    return result;
  }

  /**
   * Cancel/reverse a Payment Out voucher and revert allocations and balances
   */
  async cancelPaymentOut(id: string, tenant: TenantContext): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const voucher = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId, voucherType: "PAYMENT" },
        include: {
          financialYear: true,
          journalEntries: {
            include: { account: { include: { group: true } } },
            orderBy: { sequenceOrder: "asc" },
          },
          allocations: {
            include: { purchaseInvoice: true },
          },
        },
      });

      if (!voucher) {
        throw new NotFoundException(`Payment Out voucher '${id}' not found.`);
      }

      if (voucher.isCancelled) {
        throw new BadRequestException(
          `Voucher '${voucher.voucherNumber}' is already cancelled.`,
        );
      }

      if (voucher.financialYear.isLocked) {
        throw new BadRequestException(
          `Financial year ${voucher.financialYear.name} is locked. Cannot cancel vouchers in locked periods.`,
        );
      }

      // 1. Mark voucher as cancelled
      await tx.voucher.update({
        where: { id: voucher.id },
        data: { isCancelled: true },
      });

      // 2. Revert purchase invoice balances
      for (const alloc of voucher.allocations || []) {
        if (alloc.purchaseInvoice) {
          const inv = alloc.purchaseInvoice;
          const applied = toMoney(alloc.allocatedAmount).plus(
            toMoney(alloc.cashDiscount),
          );
          let newPaid = toMoney(inv.paidAmount).minus(applied);
          if (newPaid.lessThan(0)) newPaid = new Decimal(0);
          const newBalance = toMoney(inv.balanceAmount).plus(applied);

          await tx.purchaseInvoice.update({
            where: { id: inv.id },
            data: {
              paidAmount: newPaid.toNumber(),
              balanceAmount: newBalance.toNumber(),
            },
          });
        }
      }

      // 3. Revert account balances (contra effect: debit becomes credit, credit becomes debit)
      for (const entry of voucher.journalEntries) {
        const acc = entry.account;
        if (!acc) continue;
        const newBalance = applyTransactionToBalance(
          acc.group.nature as any,
          acc.currentBalance.toString(),
          toMoney(entry.creditAmount),
          toMoney(entry.debitAmount),
        );

        await tx.ledgerAccount.update({
          where: { id: acc.id },
          data: { currentBalance: newBalance.toNumber() },
        });
      }

      // 4. Audit Log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "CANCEL_PAYMENT_OUT_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: { isCancelled: true },
        },
        tx,
      );

      return {
        success: true,
        message: `Payment Out voucher #${voucher.voucherNumber} has been cancelled and invoice balances restored.`,
      };
    });
  }

  /**
   * Update an existing Payment Out voucher, atomically reverting old allocations and applying new ones
   */
  async updatePaymentOutVoucher(
    id: string,
    dto: CreatePaymentOutVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    const paymentMode = normalizePaymentMode(dto.paymentMode);

    const amountPaid = toMoney(dto.amount || 0);
    if (amountPaid.lessThan(0)) {
      throw new BadRequestException("Amount paid cannot be negative.");
    }
    const headerDiscount = toMoney(dto.discount || 0);
    if (headerDiscount.lessThan(0)) {
      throw new BadRequestException("Discount cannot be negative.");
    }
    if (amountPaid.equals(0) && headerDiscount.equals(0)) {
      throw new BadRequestException("Amount paid or discount must be greater than zero.");
    }

    // Find existing voucher and validate
    const existingVoucherCheck = true;
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const existing = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId, voucherType: "PAYMENT" },
        include: {
          financialYear: true,
          journalEntries: {
            include: { account: { include: { group: true } } },
            orderBy: { sequenceOrder: "asc" },
          },
          allocations: {
            include: { purchaseInvoice: true },
          },
        },
      });

      if (!existing) {
        throw new NotFoundException(`Payment Out voucher '${id}' not found.`);
      }

      if (existing.financialYear.isLocked) {
        throw new BadRequestException(
          `Financial year ${existing.financialYear.name} is locked. Cannot edit vouchers in locked periods.`,
        );
      }

      // 1. Revert previous purchase invoice allocations
      for (const alloc of existing.allocations || []) {
        if (alloc.purchaseInvoice) {
          const inv = alloc.purchaseInvoice;
          const applied = toMoney(alloc.allocatedAmount).plus(
            toMoney(alloc.cashDiscount),
          );
          let newPaid = toMoney(inv.paidAmount).minus(applied);
          if (newPaid.lessThan(0)) newPaid = new Decimal(0);
          const newBalance = toMoney(inv.balanceAmount).plus(applied);

          await tx.purchaseInvoice.update({
            where: { id: inv.id },
            data: {
              paidAmount: newPaid.toNumber(),
              balanceAmount: newBalance.toNumber(),
            },
          });
        }
      }

      // 2. Revert previous account balances
      for (const entry of existing.journalEntries) {
        const acc = entry.account;
        if (!acc) continue;
        const newBalance = applyTransactionToBalance(
          acc.group.nature as any,
          acc.currentBalance.toString(),
          toMoney(entry.creditAmount),
          toMoney(entry.debitAmount),
        );

        await tx.ledgerAccount.update({
          where: { id: acc.id },
          data: { currentBalance: newBalance.toNumber() },
        });
      }

      // 3. Clear existing allocations and journal entries
      await tx.paymentAllocation.deleteMany({ where: { voucherId: id } });
      await tx.journalEntry.deleteMany({ where: { voucherId: id } });

      // 4. Validate Party (Supplier)
      const party = await tx.party.findFirst({
        where: { id: dto.partyId, companyId: tenant.companyId },
        include: { ledgerAccount: true },
      });
      if (!party) {
        throw new NotFoundException(`Party '${dto.partyId}' not found.`);
      }

      const vDate = dto.voucherDate ? new Date(dto.voucherDate) : new Date();

      // Paid From Account
      let paidFromAccount: any;
      if (dto.paidFromAccountId) {
        paidFromAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.paidFromAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        paidFromAccount = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Cash Account" },
          include: { group: true },
        });
        if (!paidFromAccount) {
          paidFromAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isCashLedger: true },
            include: { group: true },
          });
        }
      }
      if (!paidFromAccount) {
        throw new NotFoundException("Paid-from (Cash/Bank) account not found in this company.");
      }

      // Supplier Account
      const supplierAccount = await this.resolvePartyLedgerAccount(
        tx,
        tenant,
        party,
        "Sundry Creditors",
        "LIABILITY",
        "CR",
      );

      // 5. New Allocations
      let totalSettled = new Decimal(0);
      let totalRowDiscount = new Decimal(0);
      const invoiceUpdates: Array<{
        invoice: any;
        settled: Decimal;
        discount: Decimal;
      }> = [];

      const seenInvoices = new Set<string>();
      for (const alloc of dto.allocations || []) {
        if (!alloc.purchaseInvoiceId) continue;
        if (seenInvoices.has(alloc.purchaseInvoiceId)) {
          throw new BadRequestException(
            "The same purchase invoice cannot be settled twice on one payment.",
          );
        }
        seenInvoices.add(alloc.purchaseInvoiceId);
        const inv = await tx.purchaseInvoice.findFirst({
          where: { id: alloc.purchaseInvoiceId, companyId: tenant.companyId },
        });
        if (!inv) {
          throw new NotFoundException(`Purchase invoice '${alloc.purchaseInvoiceId}' not found.`);
        }
        if (inv.partyId !== party.id) {
          throw new BadRequestException(`Invoice '${inv.vendorInvoiceNumber}' belongs to a different party.`);
        }
        const rowCash = toMoney(alloc.amount || 0);
        const rowDisc = toMoney(alloc.cashDiscount || 0);
        const allocTotal = rowCash.plus(rowDisc);
        if (allocTotal.lessThanOrEqualTo(0)) continue;
        const invBalance = toMoney(inv.balanceAmount);

        if (allocTotal.greaterThan(invBalance)) {
          throw new BadRequestException(
            `Settlement amount of ₹${allocTotal.toString()} exceeds pending balance of ₹${invBalance.toString()} on invoice #${inv.vendorInvoiceNumber}.`,
          );
        }

        totalSettled = totalSettled.plus(rowCash);
        totalRowDiscount = totalRowDiscount.plus(rowDisc);
        invoiceUpdates.push({ invoice: inv, settled: rowCash, discount: rowDisc });
      }

      if (invoiceUpdates.length > 0 && totalSettled.greaterThan(amountPaid)) {
        throw new BadRequestException(
          `Sum of allocated invoice amounts (₹${totalSettled.toString()}) cannot exceed amount paid (₹${amountPaid.toString()}).`,
        );
      }

      // Distribute any unallocated headerDiscount across allocated invoices
      if (headerDiscount.greaterThan(totalRowDiscount) && invoiceUpdates.length > 0) {
        let remainingDisc = headerDiscount.minus(totalRowDiscount);
        for (const item of invoiceUpdates) {
          if (remainingDisc.lessThanOrEqualTo(0)) break;
          const invBalance = toMoney(item.invoice.balanceAmount);
          const room = Decimal.max(0, invBalance.minus(item.settled).minus(item.discount));
          if (room.greaterThan(0)) {
            const addDisc = Decimal.min(remainingDisc, room);
            item.discount = item.discount.plus(addDisc);
            remainingDisc = remainingDisc.minus(addDisc);
          }
        }
      }

      const totalDiscount = headerDiscount.greaterThan(totalRowDiscount)
        ? headerDiscount
        : totalRowDiscount;

      // 6. Double-Entry Journal Lines
      const voucherLines: Array<{
        accountId: string;
        debitAmount: number;
        creditAmount: number;
        lineNarration: string;
      }> = [];

      const totalSupplierDebit = amountPaid.plus(totalDiscount);
      voucherLines.push({
        accountId: supplierAccount.id,
        debitAmount: totalSupplierDebit.toNumber(),
        creditAmount: 0,
        lineNarration: `Payment to ${party.name}`,
      });

      if (amountPaid.greaterThan(0)) {
        voucherLines.push({
          accountId: paidFromAccount.id,
          debitAmount: 0,
          creditAmount: amountPaid.toNumber(),
          lineNarration: `Payment out to ${party.name}`,
        });
      }

      if (totalDiscount.greaterThan(0)) {
        let discountAcc = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Discount Received" },
        });
        if (!discountAcc) {
          discountAcc = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, name: { contains: "Discount", mode: "insensitive" } },
          });
        }
        if (discountAcc) {
          voucherLines.push({
            accountId: discountAcc.id,
            debitAmount: 0,
            creditAmount: totalDiscount.toNumber(),
            lineNarration: "Discount received on payment to supplier",
          });
        }
      }

      const validation = validateJournalLines(voucherLines);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errors.join("; "));
      }

      // 7. Update Voucher
      const voucherNumber = dto.paymentNumber ? String(dto.paymentNumber).trim() : existing.voucherNumber;
      const voucher = await tx.voucher.update({
        where: { id: existing.id },
        data: {
          voucherNumber,
          voucherDate: vDate,
          referenceNo: dto.referenceNo || null,
          paymentMode,
          narration: `${dto.narration || `Payment to ${party.name}`}${paidFromAccount.isBankLedger && !(dto.narration || "").toLowerCase().includes(paidFromAccount.name.toLowerCase()) ? ` (Bank: ${paidFromAccount.name})` : ""}`,
          narrationGujarati: dto.narrationGujarati || null,
          totalAmount: totalSupplierDebit.toNumber(),
          isCancelled: false,
          sourceEntityId: party.id,
        },
      });

      // Insert Journal Entries & Update Account Balances
      for (let i = 0; i < voucherLines.length; i++) {
        const vl = voucherLines[i];
        await tx.journalEntry.create({
          data: {
            voucherId: voucher.id,
            accountId: vl.accountId,
            debitAmount: vl.debitAmount,
            creditAmount: vl.creditAmount,
            lineNarration: vl.lineNarration,
            sequenceOrder: i + 1,
          },
        });

        const acc = await tx.ledgerAccount.findUnique({
          where: { id: vl.accountId },
          include: { group: true },
        });
        if (acc) {
          const newBal = applyTransactionToBalance(
            acc.group.nature as any,
            acc.currentBalance.toString(),
            toMoney(vl.debitAmount),
            toMoney(vl.creditAmount),
          );
          await tx.ledgerAccount.update({
            where: { id: acc.id },
            data: { currentBalance: newBal.toNumber() },
          });
        }
      }

      // Create PaymentAllocation records and update purchase invoices
      const createdAllocations: any[] = [];
      for (const item of invoiceUpdates) {
        const allocRecord = await tx.paymentAllocation.create({
          data: {
            voucherId: voucher.id,
            purchaseInvoiceId: item.invoice.id,
            allocatedAmount: item.settled.toNumber(),
            cashDiscount: item.discount.toNumber(),
            allocationDate: vDate,
          },
        });
        createdAllocations.push(allocRecord);

        const totalApplied = item.settled.plus(item.discount);
        const newPaid = toMoney(item.invoice.paidAmount).plus(totalApplied);
        const newBalance = toMoney(item.invoice.balanceAmount).minus(totalApplied);

        await tx.purchaseInvoice.update({
          where: { id: item.invoice.id },
          data: {
            paidAmount: newPaid.toNumber(),
            balanceAmount: newBalance.toNumber(),
          },
        });
      }

      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "UPDATE_PAYMENT_OUT_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: {
            voucherNumber,
            amountPaid: amountPaid.toNumber(),
            partyId: party.id,
          },
        },
        tx,
      );

      return {
        ...voucher,
        allocations: createdAllocations,
      };
    });
  }

  /**
   * Post Receipt Voucher with Bill Matching (Payment Allocation against Sales Invoices)
   */
  async createReceiptVoucher(
    dto: CreateReceiptVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    const paymentMode = normalizePaymentMode(dto.paymentMode);

    const receivedAmount = toMoney(dto.receivedAmount);
    if (receivedAmount.lessThanOrEqualTo(0)) {
      throw new BadRequestException(
        "Received amount must be greater than zero.",
      );
    }

    const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Validate Party
      const party = await tx.party.findFirst({
        where: { id: dto.partyId, companyId: tenant.companyId },
        include: { ledgerAccount: true },
      });
      if (!party) {
        throw new NotFoundException(`Party '${dto.partyId}' not found.`);
      }

      // 2. Validate Financial Year & Period
      const vDate = new Date(dto.voucherDate);
      let fy = await tx.financialYear.findFirst({
        where: {
          companyId: tenant.companyId,
          startDate: { lte: vDate },
          endDate: { gte: vDate },
        },
      });
      if (!fy) {
        fy = await tx.financialYear.findFirst({
          where: { companyId: tenant.companyId, isCurrent: true },
        });
      }
      if (!fy) {
        throw new NotFoundException(
          `No open financial year found for company on ${dto.voucherDate}.`,
        );
      }
      const periodCheck = validatePeriodAccess(
        dto.voucherDate,
        tenant.companyId,
        fy,
      );
      if (!periodCheck.isAllowed) {
        throw new BadRequestException(periodCheck.reason);
      }

      // 3. Deposit Account (Cash or Bank)
      let depositAccount: any;
      if (dto.depositToAccountId) {
        depositAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.depositToAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        depositAccount = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Cash Account" },
          include: { group: true },
        });
      }
      if (!depositAccount) {
        throw new NotFoundException(
          "Deposit account not found in this company.",
        );
      }

      // 4. Customer Account
      const customerAccount = await this.resolvePartyLedgerAccount(
        tx,
        tenant,
        party,
        "Sundry Debtors",
        "ASSET",
        "DR",
      );

      // 5. Validate Allocations (optional: unallocated balance stays as party advance)
      let totalSettled = new Decimal(0);
      let totalCashDiscount = new Decimal(0);
      const invoiceUpdates: Array<{
        invoice: any;
        settled: Decimal;
        discount: Decimal;
      }> = [];

      const seenInvoices = new Set<string>();
      for (const alloc of dto.allocations || []) {
        if (seenInvoices.has(alloc.invoiceId)) {
          throw new BadRequestException(
            "The same invoice cannot be settled twice on one receipt.",
          );
        }
        seenInvoices.add(alloc.invoiceId);
        const inv = await tx.salesInvoice.findFirst({
          where: { id: alloc.invoiceId, companyId: tenant.companyId },
        });
        if (!inv) {
          throw new NotFoundException(
            `Sales invoice '${alloc.invoiceId}' not found.`,
          );
        }
        if (inv.partyId !== party.id) {
          throw new BadRequestException(
            `Invoice '${inv.invoiceNumber}' belongs to a different party.`,
          );
        }
        if (
          inv.status !== "ISSUED" &&
          inv.status !== "PARTIALLY_PAID" &&
          inv.status !== "OVERDUE"
        ) {
          throw new BadRequestException(
            `Invoice '${inv.invoiceNumber}' is already ${inv.status} and cannot receive payments.`,
          );
        }
        const settled = toMoney(alloc.settledAmount);
        const discount = toMoney(alloc.cashDiscountGiven || 0);
        const allocTotal = settled.plus(discount);
        if (allocTotal.lessThanOrEqualTo(0)) continue;
        const invBalance = toMoney(inv.balanceAmount);

        if (allocTotal.greaterThan(invBalance)) {
          throw new BadRequestException(
            `Settlement amount of ₹${allocTotal.toString()} exceeds pending balance of ₹${invBalance.toString()} on invoice #${inv.invoiceNumber}.`,
          );
        }

        totalSettled = totalSettled.plus(settled);
        totalCashDiscount = totalCashDiscount.plus(discount);
        invoiceUpdates.push({ invoice: inv, settled, discount });
      }

      if (totalSettled.greaterThan(receivedAmount)) {
        throw new BadRequestException(
          `Sum of allocated settled amounts (₹${totalSettled.toString()}) cannot exceed received amount (₹${receivedAmount.toString()}). Record the extra as a smaller receipt or leave it unallocated as an advance.`,
        );
      }

      // 6. Build Double-Entry Journal Lines
      const voucherLines: Array<{
        accountId: string;
        debitAmount: number;
        creditAmount: number;
        lineNarration: string;
      }> = [];

      // DR Deposit Account for Received Amount
      voucherLines.push({
        accountId: depositAccount.id,
        debitAmount: receivedAmount.toNumber(),
        creditAmount: 0,
        lineNarration: `Receipt from ${party.name}`,
      });

      // DR Discount Allowed for Cash Discount if any
      if (totalCashDiscount.greaterThan(0)) {
        const discountAcc = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Discount Allowed" },
        });
        if (discountAcc) {
          voucherLines.push({
            accountId: discountAcc.id,
            debitAmount: totalCashDiscount.toNumber(),
            creditAmount: 0,
            lineNarration: "Cash discount allowed on bill settlement",
          });
        }
      }

      // CR Customer Ledger for Total Settlement
      const totalCustomerCredit = receivedAmount.plus(totalCashDiscount);
      voucherLines.push({
        accountId: customerAccount.id,
        debitAmount: 0,
        creditAmount: totalCustomerCredit.toNumber(),
        lineNarration: `Receipt settlement against bills`,
      });

      // Validate lines
      const validation = validateJournalLines(voucherLines);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errors.join("; "));
      }

      // 7. Create Voucher
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`receipt:${tenant.companyId}:${fy.id}`})::bigint)
      `;
      const numbered = await tx.voucher.findMany({
        where: {
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "RECEIPT",
        },
        select: { voucherNumber: true },
      });
      const existingSet = new Set(
        numbered.map((r) => r.voucherNumber?.trim().toUpperCase()).filter(Boolean),
      );
      let seq = maxNumericReceiptNumber(numbered) + 1;
      let candidate = String(seq);
      while (existingSet.has(candidate.toUpperCase())) {
        seq++;
        candidate = String(seq);
      }
      const voucherNumber = candidate;
      const voucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "RECEIPT" as any,
          voucherNumber,
          voucherDate: vDate,
          referenceNo: dto.paymentReference || null,
          paymentMode,
          narration: `${dto.narration || `Receipt from ${party.name}`}${depositAccount.isBankLedger && !(dto.narration || "").toLowerCase().includes(depositAccount.name.toLowerCase()) ? ` (Bank: ${depositAccount.name})` : ""}`,
          narrationGujarati: dto.narrationGujarati || null,
          totalAmount: totalCustomerCredit.toNumber(),
          isAutoGenerated: false,
          isCancelled: false,
        },
      });

      // Insert Journal Entries & Update Account Balances
      for (let i = 0; i < voucherLines.length; i++) {
        const vl = voucherLines[i];
        await tx.journalEntry.create({
          data: {
            voucherId: voucher.id,
            accountId: vl.accountId,
            debitAmount: vl.debitAmount,
            creditAmount: vl.creditAmount,
            lineNarration: vl.lineNarration,
            sequenceOrder: i + 1,
          },
        });

        const acc = await tx.ledgerAccount.findUnique({
          where: { id: vl.accountId },
          include: { group: true },
        });
        if (acc) {
          const newBal = applyTransactionToBalance(
            acc.group.nature as any,
            acc.currentBalance.toString(),
            toMoney(vl.debitAmount),
            toMoney(vl.creditAmount),
          );
          await tx.ledgerAccount.update({
            where: { id: acc.id },
            data: { currentBalance: newBal.toNumber() },
          });
        }
      }

      // 8. Create PaymentAllocation records and update invoice balances
      const createdAllocations: any[] = [];
      for (const item of invoiceUpdates) {
        const allocRecord = await tx.paymentAllocation.create({
          data: {
            voucherId: voucher.id,
            invoiceId: item.invoice.id,
            allocatedAmount: item.settled.toNumber(),
            cashDiscount: item.discount.toNumber(),
            allocationDate: vDate,
          },
        });
        createdAllocations.push(allocRecord);

        const totalApplied = item.settled.plus(item.discount);
        const newPaid = toMoney(item.invoice.paidAmount).plus(totalApplied);
        const newBalance = toMoney(item.invoice.balanceAmount).minus(
          totalApplied,
        );
        const newStatus = newBalance.isZero() ? "PAID" : "PARTIALLY_PAID";

        await tx.salesInvoice.update({
          where: { id: item.invoice.id },
          data: {
            paidAmount: newPaid.toNumber(),
            balanceAmount: newBalance.toNumber(),
            status: newStatus as any,
          },
        });
      }

      // 8b. Reconcile AI Collections for settled customer
      const remainingUnpaidInvoices = await tx.salesInvoice.count({
        where: {
          companyId: tenant.companyId,
          partyId: party.id,
          status: { in: ["ISSUED", "PARTIALLY_PAID"] },
          balanceAmount: { gt: 0 },
        },
      });

      if (remainingUnpaidInvoices === 0) {
        await tx.aiCollectionQueue.updateMany({
          where: {
            companyId: tenant.companyId,
            partyId: party.id,
            status: { in: ["QUEUED", "PROCESSING"] },
          },
          data: {
            status: "CANCELLED",
            lastError: "Auto-cancelled: All pending invoices have been fully paid.",
          },
        });

        await tx.aiCollectionCommitment.updateMany({
          where: {
            companyId: tenant.companyId,
            partyId: party.id,
            status: "PENDING",
          },
          data: {
            status: "FULFILLED",
            fulfilledAt: new Date(),
            fulfilledAmount: receivedAmount.toNumber(),
            notes: `Settled via Receipt Voucher #${voucherNumber}`,
          },
        });
      }

      // 9. Audit Log (atomic with receipt voucher posting)
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "POST_RECEIPT_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: {
            voucherNumber,
            receivedAmount: receivedAmount.toNumber(),
            partyId: party.id,
          },
        },
        tx,
      );

      return {
        ...voucher,
        partyName: party.name,
        partyId: party.id,
        allocations: createdAllocations,
      };
    });

    // Post-commit notification dispatch
    try {
      const payAmountNum = Number(result.totalAmount || dto.receivedAmount);
      const partyName = result.partyName || "Customer";
      const partyId = result.partyId || dto.partyId;
      await this.notificationsService.createNotification({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        type: NotificationType.PAYMENT_RECEIVED,
        title: "Payment Received",
        message: `Payment Received: ₹${payAmountNum.toLocaleString("en-IN", { minimumFractionDigits: 2 })} received from ${partyName}. Voucher #${result.voucherNumber}.`,
        entityType: "SALES_PAYMENT",
        entityId: result.id,
        data: {
          amount: payAmountNum,
          currency: "INR",
          partyName: partyName,
          partyId: partyId,
          voucherNumber: result.voucherNumber,
          paymentDate: dto.voucherDate,
          paymentMode: paymentMode,
          referenceNumber: dto.paymentReference,
          action: "OPEN_PAYMENT",
        },
        deepLink: `/sales/payment-in/${result.id}`,
      });
    } catch (notifErr: any) {
      this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
    }

    return result;
  }

  /**
   * Updates an existing Payment In (Receipt) voucher atomically
   * Supports modifying amount, discount, party, date, voucher number, payment mode,
   * reference number, narration, deposit account, and invoice allocations.
   */
  async updateReceiptVoucher(
    id: string,
    dto: UpdateReceiptVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      const existing = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId, voucherType: "RECEIPT" },
        include: {
          financialYear: true,
          journalEntries: {
            include: { account: { include: { group: true } } },
            orderBy: { sequenceOrder: "asc" },
          },
          allocations: {
            include: { salesInvoice: true },
          },
        },
      });

      if (!existing) {
        throw new NotFoundException(`Receipt voucher '${id}' not found.`);
      }

      if (existing.financialYear?.isLocked) {
        throw new BadRequestException(
          `Financial year ${existing.financialYear.name} is locked. Cannot edit vouchers in locked periods.`,
        );
      }

      // 1. Revert previous sales invoice allocations
      for (const alloc of existing.allocations || []) {
        if (alloc.salesInvoice) {
          const inv = alloc.salesInvoice;
          const applied = toMoney(alloc.allocatedAmount).plus(
            toMoney(alloc.cashDiscount),
          );
          let newPaid = toMoney(inv.paidAmount).minus(applied);
          if (newPaid.lessThan(0)) newPaid = new Decimal(0);
          const newBalance = toMoney(inv.balanceAmount).plus(applied);
          const newStatus = newPaid.greaterThan(0) ? "PARTIALLY_PAID" : "ISSUED";

          await tx.salesInvoice.update({
            where: { id: inv.id },
            data: {
              paidAmount: newPaid.toNumber(),
              balanceAmount: newBalance.toNumber(),
              status: newStatus as any,
            },
          });
        }
      }

      // 2. Revert previous account balances
      for (const entry of existing.journalEntries) {
        const acc = entry.account;
        if (!acc) continue;
        const newBalance = applyTransactionToBalance(
          acc.group.nature as any,
          acc.currentBalance.toString(),
          toMoney(entry.creditAmount),
          toMoney(entry.debitAmount),
        );

        await tx.ledgerAccount.update({
          where: { id: acc.id },
          data: { currentBalance: newBalance.toNumber() },
        });
      }

      // 3. Clear existing allocations and journal entries
      await tx.paymentAllocation.deleteMany({ where: { voucherId: id } });
      await tx.journalEntry.deleteMany({ where: { voucherId: id } });

      // 4. Resolve Party (Customer)
      let partyId = dto.partyId;
      if (!partyId) {
        const partyEntry = existing.journalEntries.find(
          (e) => e.account?.isPartyLedger && e.account?.partyId,
        );
        partyId = partyEntry?.account?.partyId || existing.sourceEntityId || undefined;
      }
      if (!partyId) {
        throw new BadRequestException("partyId is required to update receipt.");
      }

      const party = await tx.party.findFirst({
        where: { id: partyId, companyId: tenant.companyId },
        include: { ledgerAccount: true },
      });
      if (!party) {
        throw new NotFoundException(`Party '${partyId}' not found.`);
      }

      // 5. Resolve Amounts and Dates
      const amountReceived = toMoney(
        dto.receivedAmount ?? dto.amount ?? dto.totalAmount ?? existing.totalAmount ?? 0,
      );
      if (amountReceived.lessThan(0)) {
        throw new BadRequestException("Received amount cannot be negative.");
      }

      const headerDiscount = toMoney(
        dto.discount ?? dto.discountAmount ?? dto.cashDiscount ?? 0,
      );
      if (headerDiscount.lessThan(0)) {
        throw new BadRequestException("Discount cannot be negative.");
      }

      if (amountReceived.equals(0) && headerDiscount.equals(0)) {
        throw new BadRequestException(
          "Received amount or discount must be greater than zero.",
        );
      }

      const rawDate = dto.voucherDate || dto.date;
      const vDate = rawDate ? new Date(rawDate) : existing.voucherDate;
      const rawPaymentMode = dto.paymentMode || existing.paymentMode || "CASH";
      const paymentMode = normalizePaymentMode(rawPaymentMode);

      // 6. Deposit Account (Cash or Bank)
      let depositAccount: any;
      const depositAccountId =
        dto.depositToAccountId ||
        dto.paidToAccountId ||
        dto.accountId ||
        dto.bankAccountId;

      if (depositAccountId) {
        depositAccount = await tx.ledgerAccount.findFirst({
          where: { id: depositAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        const isBank = paymentMode !== "CASH";
        if (isBank) {
          depositAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isBankLedger: true },
            include: { group: true },
          });
        }
        if (!depositAccount) {
          depositAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, name: "Cash Account" },
            include: { group: true },
          });
        }
        if (!depositAccount) {
          depositAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isCashLedger: true },
            include: { group: true },
          });
        }
      }

      if (!depositAccount) {
        throw new NotFoundException(
          "Deposit (Cash/Bank) account not found in this company.",
        );
      }

      // 7. Customer Account
      const customerAccount = await this.resolvePartyLedgerAccount(
        tx,
        tenant,
        party,
        "Sundry Debtors",
        "ASSET",
        "DR",
      );

      // 8. New Allocations
      let totalSettled = new Decimal(0);
      let totalRowDiscount = new Decimal(0);
      const invoiceUpdates: Array<{
        invoice: any;
        settled: Decimal;
        discount: Decimal;
      }> = [];

      const seenInvoices = new Set<string>();
      for (const alloc of dto.allocations || []) {
        const invId = alloc.invoiceId || alloc.salesInvoiceId;
        if (!invId) continue;
        if (seenInvoices.has(invId)) {
          throw new BadRequestException(
            "The same sales invoice cannot be settled twice on one receipt.",
          );
        }
        seenInvoices.add(invId);
        const inv = await tx.salesInvoice.findFirst({
          where: { id: invId, companyId: tenant.companyId },
        });
        if (!inv) {
          throw new NotFoundException(`Sales invoice '${invId}' not found.`);
        }
        if (inv.partyId !== party.id) {
          throw new BadRequestException(
            `Invoice '${inv.invoiceNumber}' belongs to a different party.`,
          );
        }
        const rowCash = toMoney(alloc.settledAmount ?? alloc.amount ?? 0);
        const rowDisc = toMoney(
          alloc.cashDiscountGiven ?? alloc.cashDiscount ?? 0,
        );
        const allocTotal = rowCash.plus(rowDisc);
        if (allocTotal.lessThanOrEqualTo(0)) continue;
        const invBalance = toMoney(inv.balanceAmount);

        if (allocTotal.greaterThan(invBalance)) {
          throw new BadRequestException(
            `Settlement amount of ₹${allocTotal.toString()} exceeds pending balance of ₹${invBalance.toString()} on invoice #${inv.invoiceNumber}.`,
          );
        }

        totalSettled = totalSettled.plus(rowCash);
        totalRowDiscount = totalRowDiscount.plus(rowDisc);
        invoiceUpdates.push({
          invoice: inv,
          settled: rowCash,
          discount: rowDisc,
        });
      }

      if (invoiceUpdates.length > 0 && totalSettled.greaterThan(amountReceived)) {
        throw new BadRequestException(
          `Sum of allocated invoice amounts (₹${totalSettled.toString()}) cannot exceed amount received (₹${amountReceived.toString()}).`,
        );
      }

      // Distribute any unallocated headerDiscount across allocated invoices
      if (headerDiscount.greaterThan(totalRowDiscount) && invoiceUpdates.length > 0) {
        let remainingDisc = headerDiscount.minus(totalRowDiscount);
        for (const item of invoiceUpdates) {
          if (remainingDisc.lessThanOrEqualTo(0)) break;
          const invBalance = toMoney(item.invoice.balanceAmount);
          const room = Decimal.max(0, invBalance.minus(item.settled).minus(item.discount));
          if (room.greaterThan(0)) {
            const addDisc = Decimal.min(remainingDisc, room);
            item.discount = item.discount.plus(addDisc);
            remainingDisc = remainingDisc.minus(addDisc);
          }
        }
      }

      const totalDiscount = headerDiscount.greaterThan(totalRowDiscount)
        ? headerDiscount
        : totalRowDiscount;

      // 9. Build Balanced Double-Entry Journal Lines
      const voucherLines: Array<{
        accountId: string;
        debitAmount: number;
        creditAmount: number;
        lineNarration: string;
      }> = [];

      // DR Deposit Account (Cash / Bank) for Received Amount
      if (amountReceived.greaterThan(0)) {
        voucherLines.push({
          accountId: depositAccount.id,
          debitAmount: amountReceived.toNumber(),
          creditAmount: 0,
          lineNarration: `Receipt from ${party.name}`,
        });
      }

      // DR Discount Allowed for Cash Discount if any
      if (totalDiscount.greaterThan(0)) {
        let discountAcc = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, name: "Discount Allowed" },
        });
        if (!discountAcc) {
          discountAcc = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Discount", mode: "insensitive" },
            },
          });
        }
        if (discountAcc) {
          voucherLines.push({
            accountId: discountAcc.id,
            debitAmount: totalDiscount.toNumber(),
            creditAmount: 0,
            lineNarration: "Cash discount allowed on bill settlement",
          });
        }
      }

      // CR Customer Ledger for Total Settlement (received + discount)
      const totalCustomerCredit = amountReceived.plus(totalDiscount);
      voucherLines.push({
        accountId: customerAccount.id,
        debitAmount: 0,
        creditAmount: totalCustomerCredit.toNumber(),
        lineNarration: `Receipt settlement against bills`,
      });

      const validation = validateJournalLines(voucherLines);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errors.join("; "));
      }

      // 10. Update Voucher Record
      const voucherNumber =
        dto.voucherNumber || dto.paymentNumber || dto.receiptNumber
          ? String(
              dto.voucherNumber || dto.paymentNumber || dto.receiptNumber,
            ).trim()
          : existing.voucherNumber;

      const referenceNo =
        dto.referenceNo !== undefined
          ? dto.referenceNo
          : dto.paymentReference !== undefined
            ? dto.paymentReference
            : dto.chequeNumber !== undefined
              ? dto.chequeNumber
              : existing.referenceNo;

      const narration =
        dto.narration !== undefined
          ? dto.narration
          : dto.notes !== undefined
            ? dto.notes
            : existing.narration;

      const updatedVoucher = await tx.voucher.update({
        where: { id: existing.id },
        data: {
          voucherNumber,
          voucherDate: vDate,
          referenceNo: referenceNo || null,
          paymentMode,
          narration: narration || `Receipt from ${party.name}`,
          narrationGujarati:
            dto.narrationGujarati !== undefined
              ? dto.narrationGujarati
              : existing.narrationGujarati,
          totalAmount: totalCustomerCredit.toNumber(),
          isCancelled: false,
          sourceEntityId: party.id,
        },
      });

      // Insert Journal Entries & Update Account Balances
      for (let i = 0; i < voucherLines.length; i++) {
        const vl = voucherLines[i];
        await tx.journalEntry.create({
          data: {
            voucherId: updatedVoucher.id,
            accountId: vl.accountId,
            debitAmount: vl.debitAmount,
            creditAmount: vl.creditAmount,
            lineNarration: vl.lineNarration,
            sequenceOrder: i + 1,
          },
        });

        const acc = await tx.ledgerAccount.findUnique({
          where: { id: vl.accountId },
          include: { group: true },
        });
        if (acc) {
          const newBal = applyTransactionToBalance(
            acc.group.nature as any,
            acc.currentBalance.toString(),
            toMoney(vl.debitAmount),
            toMoney(vl.creditAmount),
          );
          await tx.ledgerAccount.update({
            where: { id: acc.id },
            data: { currentBalance: newBal.toNumber() },
          });
        }
      }

      // 11. Create PaymentAllocation records and update sales invoice balances
      const createdAllocations: any[] = [];
      for (const item of invoiceUpdates) {
        const allocRecord = await tx.paymentAllocation.create({
          data: {
            voucherId: updatedVoucher.id,
            invoiceId: item.invoice.id,
            allocatedAmount: item.settled.toNumber(),
            cashDiscount: item.discount.toNumber(),
            allocationDate: vDate,
          },
        });
        createdAllocations.push(allocRecord);

        const totalApplied = item.settled.plus(item.discount);
        const newPaid = toMoney(item.invoice.paidAmount).plus(totalApplied);
        const newBalance = toMoney(item.invoice.balanceAmount).minus(
          totalApplied,
        );
        const newStatus = newBalance.isZero() ? "PAID" : "PARTIALLY_PAID";

        await tx.salesInvoice.update({
          where: { id: item.invoice.id },
          data: {
            paidAmount: newPaid.toNumber(),
            balanceAmount: newBalance.toNumber(),
            status: newStatus as any,
          },
        });
      }

      // 12. Audit Log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "UPDATE_RECEIPT_VOUCHER",
          entityName: "Voucher",
          entityId: updatedVoucher.id,
          newState: {
            voucherNumber,
            totalAmount: totalCustomerCredit.toNumber(),
            partyId: party.id,
            paymentMode,
          },
        },
        tx,
      );

      return {
        success: true,
        type: "Payment In",
        id: updatedVoucher.id,
        voucherNumber: updatedVoucher.voucherNumber,
        voucherDate: updatedVoucher.voucherDate,
        party: { id: party.id, name: party.name },
        amount: amountReceived.toNumber(),
        discount: totalDiscount.toNumber(),
        totalAmount: totalCustomerCredit.toNumber(),
        paymentMode: updatedVoucher.paymentMode,
        referenceNo: updatedVoucher.referenceNo,
        narration: updatedVoucher.narration,
        allocations: createdAllocations,
        message: "Received payment updated successfully.",
      };
    });
  }

  /**
   * Posts an expense payment voucher debiting an expense ledger and crediting cash/bank
   */
  async createExpenseVoucher(
    dto: CreateExpenseVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    if (!dto.expenseAccountId) {
      throw new BadRequestException("Expense account ID is required.");
    }
    if (!dto.amount || Number(dto.amount) <= 0) {
      throw new BadRequestException(
        "Expense amount must be greater than zero.",
      );
    }

    const expenseAmount = toMoney(dto.amount);
    const voucherDate = dto.voucherDate
      ? new Date(dto.voucherDate)
      : new Date();

    const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Verify Financial Year
      const fy = await tx.financialYear.findFirst({
        where: { id: tenant.financialYearId, companyId: tenant.companyId },
      });
      if (!fy) {
        throw new NotFoundException(
          "Active financial year not found for this company.",
        );
      }

      const periodCheck = validatePeriodAccess(
        voucherDate,
        tenant.companyId,
        fy,
      );
      if (!periodCheck.isAllowed) {
        throw new BadRequestException(periodCheck.reason);
      }

      // 2. Verify Expense Account
      const expenseAccount = await tx.ledgerAccount.findFirst({
        where: { id: dto.expenseAccountId, companyId: tenant.companyId },
        include: { group: true },
      });
      if (!expenseAccount) {
        throw new NotFoundException(
          "Expense account not found in this company.",
        );
      }
      if (!expenseAccount.isActive) {
        throw new BadRequestException(
          `Cannot post expense to inactive account: ${expenseAccount.name}`,
        );
      }

      // 3. Payment Account (Cash or Bank)
      let paymentAccount: any;
      if (dto.paidFromAccountId) {
        paymentAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.paidFromAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        paymentAccount = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, isCashLedger: true },
          include: { group: true },
        });
        if (!paymentAccount) {
          paymentAccount = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Cash", mode: "insensitive" },
            },
            include: { group: true },
          });
        }
      }
      if (!paymentAccount) {
        throw new NotFoundException(
          "Payment account (Cash/Bank) not found in this company.",
        );
      }
      if (!paymentAccount.isActive) {
        throw new BadRequestException(
          `Cannot post payment from inactive account: ${paymentAccount.name}`,
        );
      }

      // 4. Voucher Number Sequence
      let voucherNumber = dto.voucherNumber;
      if (!voucherNumber) {
        const count = await tx.voucher.count({
          where: {
            companyId: tenant.companyId,
            financialYearId: tenant.financialYearId,
            voucherType: "PAYMENT" as any,
          },
        });
        voucherNumber = `PAY-${voucherDate.getFullYear()}-${String(count + 1).padStart(4, "0")}`;
      } else {
        const existing = await tx.voucher.findUnique({
          where: {
            companyId_financialYearId_voucherType_voucherNumber: {
              companyId: tenant.companyId,
              financialYearId: fy.id,
              voucherType: "PAYMENT" as any,
              voucherNumber: voucherNumber.trim(),
            },
          },
        });
        if (existing) {
          throw new ConflictException(
            `Voucher number ${voucherNumber} already exists in this financial year.`,
          );
        }
      }

      // 5. Create Voucher with Journal Entries
      const voucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "PAYMENT" as any,
          voucherNumber,
          voucherDate,
          totalAmount: expenseAmount.toNumber(),
          referenceNo: dto.referenceNo || null,
          narration: dto.narration || `Expense paid: ${expenseAccount.name}`,
          journalEntries: {
            create: [
              {
                accountId: expenseAccount.id,
                debitAmount: expenseAmount.toNumber(),
                creditAmount: 0,
                lineNarration: `Expense: ${expenseAccount.name}`,
                sequenceOrder: 1,
              },
              {
                accountId: paymentAccount.id,
                debitAmount: 0,
                creditAmount: expenseAmount.toNumber(),
                lineNarration: `Paid from ${paymentAccount.name}`,
                sequenceOrder: 2,
              },
            ],
          },
        },
        include: {
          journalEntries: {
            include: { account: true },
          },
        },
      });

      // 6. Update Account Current Balances
      const newExpenseBalance = applyTransactionToBalance(
        expenseAccount.group.nature as any,
        expenseAccount.currentBalance.toString(),
        expenseAmount,
        new Decimal(0),
      );

      await tx.ledgerAccount.update({
        where: { id: expenseAccount.id },
        data: { currentBalance: newExpenseBalance.toNumber() },
      });

      const newPaymentBalance = applyTransactionToBalance(
        paymentAccount.group.nature as any,
        paymentAccount.currentBalance.toString(),
        new Decimal(0),
        expenseAmount,
      );

      await tx.ledgerAccount.update({
        where: { id: paymentAccount.id },
        data: { currentBalance: newPaymentBalance.toNumber() },
      });

      // 7. Audit Log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "POST_EXPENSE_VOUCHER",
          entityName: "Voucher",
          entityId: voucher.id,
          newState: {
            voucherNumber,
            expenseAccountId: expenseAccount.id,
            amount: expenseAmount.toNumber(),
          },
        },
        tx,
      );

      return voucher;
    });

    // Post-commit notification dispatch
    try {
      const amt = Number(result.totalAmount);
      await this.notificationsService.createNotification({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        type: NotificationType.PAYMENT_SENT,
        title: "Expense Payment",
        message: `Expense Payment: ₹${amt.toLocaleString("en-IN", { minimumFractionDigits: 2 })} recorded for ${result.narration || "Expense"}. Voucher #${result.voucherNumber}.`,
        entityType: "EXPENSE_VOUCHER",
        entityId: result.id,
        data: {
          amount: amt,
          currency: "INR",
          voucherNumber: result.voucherNumber,
          paymentDate: dto.voucherDate,
          action: "OPEN_EXPENSE",
        },
        deepLink: `/expenses/${result.id}`,
      });
    } catch (notifErr: any) {
      this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
    }

    return result;
  }

  /**
   * Updates an existing expense payment voucher in place.
   * Reverts previous debit/credit balances, deletes old journal entries,
   * updates the voucher record with the same or updated voucherNumber,
   * and applies new journal entries and account balances.
   */
  async updateExpenseVoucher(
    id: string,
    dto: CreateExpenseVoucherDto,
    tenant: TenantContext,
  ): Promise<any> {
    if (!dto.expenseAccountId) {
      throw new BadRequestException("expenseAccountId is required.");
    }

    const expenseAmount = toMoney(dto.amount);
    if (expenseAmount.lessThanOrEqualTo(0)) {
      throw new BadRequestException("Expense amount must be greater than zero.");
    }

    return await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Find existing voucher
      const existing = await tx.voucher.findFirst({
        where: { id, companyId: tenant.companyId },
        include: {
          financialYear: true,
          journalEntries: {
            include: { account: { include: { group: true } } },
          },
        },
      });

      if (!existing) {
        throw new NotFoundException(`Expense voucher '${id}' not found.`);
      }

      if (existing.financialYear.isLocked) {
        throw new BadRequestException(
          `Financial year ${existing.financialYear.name} is locked. Cannot edit vouchers in locked periods.`,
        );
      }

      const fy = existing.financialYear;
      const voucherDate = dto.voucherDate ? new Date(dto.voucherDate) : existing.voucherDate;

      // 2. Validate expense account
      const expenseAccount = await tx.ledgerAccount.findFirst({
        where: { id: dto.expenseAccountId, companyId: tenant.companyId },
        include: { group: true },
      });
      if (!expenseAccount) {
        throw new NotFoundException("Expense account not found in this company.");
      }
      if (!expenseAccount.isActive) {
        throw new BadRequestException(
          `Cannot post expense to inactive account: ${expenseAccount.name}`,
        );
      }

      // 3. Validate payment account
      let paymentAccount: any = null;
      if (dto.paidFromAccountId) {
        paymentAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.paidFromAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
      } else {
        paymentAccount = await tx.ledgerAccount.findFirst({
          where: { companyId: tenant.companyId, isCashLedger: true },
          include: { group: true },
        });
        if (!paymentAccount) {
          paymentAccount = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Cash", mode: "insensitive" },
            },
            include: { group: true },
          });
        }
      }
      if (!paymentAccount) {
        throw new NotFoundException(
          "Payment account (Cash/Bank) not found in this company.",
        );
      }
      if (!paymentAccount.isActive) {
        throw new BadRequestException(
          `Cannot post payment from inactive account: ${paymentAccount.name}`,
        );
      }

      // 4. Voucher Number: preserve existing voucherNumber if not changed
      let voucherNumber = dto.voucherNumber?.trim() || existing.voucherNumber;
      if (voucherNumber !== existing.voucherNumber) {
        const conflict = await tx.voucher.findFirst({
          where: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: existing.voucherType,
            voucherNumber,
            id: { not: existing.id },
          },
        });
        if (conflict) {
          throw new ConflictException(
            `Voucher number ${voucherNumber} already exists in this financial year.`,
          );
        }
      }

      // 5. Revert previous journal entries and account balances
      for (const entry of existing.journalEntries || []) {
        if (entry.account) {
          const acc = entry.account;
          const revertedBal = applyTransactionToBalance(
            acc.group.nature as any,
            acc.currentBalance.toString(),
            toMoney(entry.debitAmount).negated(),
            toMoney(entry.creditAmount).negated(),
          );
          await tx.ledgerAccount.update({
            where: { id: acc.id },
            data: { currentBalance: revertedBal.toNumber() },
          });
        }
      }

      // Delete old journal entries
      await tx.journalEntry.deleteMany({
        where: { voucherId: existing.id },
      });

      // 6. Update Voucher record
      const updatedVoucher = await tx.voucher.update({
        where: { id: existing.id },
        data: {
          voucherNumber,
          voucherDate,
          totalAmount: expenseAmount.toNumber(),
          referenceNo: dto.referenceNo || null,
          narration: dto.narration || `Expense paid: ${expenseAccount.name}`,
          isCancelled: false,
          journalEntries: {
            create: [
              {
                accountId: expenseAccount.id,
                debitAmount: expenseAmount.toNumber(),
                creditAmount: 0,
                lineNarration: `Expense: ${expenseAccount.name}`,
                sequenceOrder: 1,
              },
              {
                accountId: paymentAccount.id,
                debitAmount: 0,
                creditAmount: expenseAmount.toNumber(),
                lineNarration: `Paid from ${paymentAccount.name}`,
                sequenceOrder: 2,
              },
            ],
          },
        },
        include: {
          journalEntries: {
            include: { account: true },
          },
        },
      });

      // 7. Update new account balances (fetch fresh balances since they may have been modified during revert)
      const freshExpenseAcc = await tx.ledgerAccount.findUnique({
        where: { id: expenseAccount.id },
        include: { group: true },
      });
      if (freshExpenseAcc) {
        const newExpenseBal = applyTransactionToBalance(
          freshExpenseAcc.group.nature as any,
          freshExpenseAcc.currentBalance.toString(),
          expenseAmount,
          new Decimal(0),
        );
        await tx.ledgerAccount.update({
          where: { id: freshExpenseAcc.id },
          data: { currentBalance: newExpenseBal.toNumber() },
        });
      }

      const freshPaymentAcc = await tx.ledgerAccount.findUnique({
        where: { id: paymentAccount.id },
        include: { group: true },
      });
      if (freshPaymentAcc) {
        const newPaymentBal = applyTransactionToBalance(
          freshPaymentAcc.group.nature as any,
          freshPaymentAcc.currentBalance.toString(),
          new Decimal(0),
          expenseAmount,
        );
        await tx.ledgerAccount.update({
          where: { id: freshPaymentAcc.id },
          data: { currentBalance: newPaymentBal.toNumber() },
        });
      }

      // 8. Audit Log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "UPDATE_EXPENSE_VOUCHER",
          entityName: "Voucher",
          entityId: updatedVoucher.id,
          newState: {
            voucherNumber,
            expenseAccountId: expenseAccount.id,
            amount: expenseAmount.toNumber(),
          },
        },
        tx,
      );

      return updatedVoucher;
    });
  }

  /**
   * Posts a staff payment (Salary, Advance, Bonus, Deduction) with strict double-entry accounting.
   * Atomically debits Expense / Asset account and credits selected Cash or Bank account,
   * deducting the balance in real-time.
   */
  async createStaffPaymentVoucher(
    dto: CreateStaffPaymentDto,
    tenant: TenantContext,
    idempotencyKeyHeader?: string,
  ): Promise<any> {
    if (!dto.staffId || dto.staffId.trim() === "") {
      throw new BadRequestException("Staff ID is required.");
    }
    if (!dto.staffName || dto.staffName.trim() === "") {
      throw new BadRequestException("Staff name is required.");
    }
    if (!dto.amount || Number(dto.amount) <= 0) {
      throw new BadRequestException("Payment amount must be greater than zero.");
    }

    const paymentAmount = toMoney(dto.amount);
    const voucherDate = dto.paymentDate ? new Date(dto.paymentDate) : new Date();
    const paymentMode = dto.paymentMode || "CASH";
    const idempotencyKey = (dto.idempotencyKey || idempotencyKeyHeader || "").trim();

    const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Idempotency Guard: if already posted with this key for this company, return cleanly
      if (idempotencyKey) {
        const existingPayment = await tx.staffPayment.findFirst({
          where: {
            companyId: tenant.companyId,
            idempotencyKey,
            isCancelled: false,
          },
          include: {
            voucher: {
              include: {
                journalEntries: {
                  include: { account: true },
                },
              },
            },
          },
        });
        if (existingPayment) {
          this.logger.log(`Idempotent staff payment replay for key: ${idempotencyKey}`);
          return {
            ...existingPayment,
            message: "Payment already recorded (idempotent replay).",
          };
        }
      }

      // 2. Financial Year & Period Validation
      const fy = await tx.financialYear.findFirst({
        where: {
          companyId: tenant.companyId,
          ...(tenant.financialYearId ? { id: tenant.financialYearId } : { isCurrent: true }),
        },
      });
      if (!fy) {
        throw new NotFoundException("Active financial year not found for this company.");
      }

      const periodCheck = validatePeriodAccess(voucherDate, tenant.companyId, fy);
      if (!periodCheck.isAllowed) {
        throw new BadRequestException(periodCheck.reason);
      }

      // 3. Handle DEDUCTION (Internal payroll offset, no cash/bank outflow)
      if (dto.paymentType === "DEDUCTION") {
        const paymentRecord = await tx.staffPayment.create({
          data: {
            id: randomUUID(),
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            staffId: dto.staffId.trim(),
            staffName: dto.staffName.trim(),
            paymentType: "DEDUCTION",
            amount: paymentAmount.toNumber(),
            paymentMode,
            paymentDate: voucherDate,
            note: dto.note?.trim() || "Salary deduction",
            idempotencyKey: idempotencyKey || null,
          },
        });

        await this.audit.record(
          {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
            action: "POST_STAFF_DEDUCTION",
            entityName: "StaffPayment",
            entityId: paymentRecord.id,
            newState: {
              staffId: dto.staffId,
              amount: paymentAmount.toNumber(),
            },
          },
          tx,
        );

        return {
          ...paymentRecord,
          voucher: null,
          message: "Staff deduction recorded successfully without cash/bank deduction.",
        };
      }

      // 4. Resolve Payment Account (Cash or Bank Account to Credit)
      let paymentAccount: any;
      if (dto.paidFromAccountId) {
        paymentAccount = await tx.ledgerAccount.findFirst({
          where: { id: dto.paidFromAccountId, companyId: tenant.companyId },
          include: { group: true },
        });
        if (!paymentAccount) {
          throw new NotFoundException("Selected payment account not found in this company.");
        }
      } else {
        if (paymentMode === "CASH") {
          paymentAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isCashLedger: true, isActive: true },
            include: { group: true },
          });
          if (!paymentAccount) {
            paymentAccount = await tx.ledgerAccount.findFirst({
              where: {
                companyId: tenant.companyId,
                name: { contains: "Cash", mode: "insensitive" },
                isActive: true,
              },
              include: { group: true },
            });
          }
        } else {
          // Bank Transfer, UPI, Cheque
          paymentAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, isBankLedger: true, isActive: true },
            include: { group: true },
          });
          if (!paymentAccount) {
            paymentAccount = await tx.ledgerAccount.findFirst({
              where: {
                companyId: tenant.companyId,
                name: { contains: "Bank", mode: "insensitive" },
                isActive: true,
              },
              include: { group: true },
            });
          }
        }
      }

      if (!paymentAccount) {
        throw new BadRequestException(
          `No active ${paymentMode === "CASH" ? "Cash" : "Bank"} account found in this company. Please specify or create a valid payment account.`,
        );
      }
      if (!paymentAccount.isActive) {
        throw new BadRequestException(`Payment account '${paymentAccount.name}' is inactive.`);
      }

      // 5. Resolve Debit Ledger Account
      let debitAccount: any;
      if (dto.paymentType === "ADVANCE") {
        // Staff Advance is an Asset account under Current Assets
        debitAccount = await tx.ledgerAccount.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [
              { name: { contains: "Staff Advance", mode: "insensitive" } },
              { name: { contains: "Employee Advance", mode: "insensitive" } },
              { name: { contains: "Employee Salaries & Advances", mode: "insensitive" } },
            ],
            isActive: true,
          },
          include: { group: true },
        });

        if (!debitAccount) {
          // Find or create Current Assets group
          let currentAssetsGroup = await tx.ledgerGroup.findFirst({
            where: { companyId: tenant.companyId, name: "Current Assets" },
          });
          if (!currentAssetsGroup) {
            currentAssetsGroup = await tx.ledgerGroup.findFirst({
              where: { companyId: tenant.companyId, nature: "ASSET" as any },
            });
          }
          if (!currentAssetsGroup) {
            currentAssetsGroup = await tx.ledgerGroup.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                name: "Current Assets",
                nameGujarati: "ચાલુ મિલકતો",
                nature: "ASSET" as any,
                isSystem: true,
              },
            });
          }

          debitAccount = await tx.ledgerAccount.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              groupId: currentAssetsGroup.id,
              name: "Staff Advances",
              nameGujarati: "કર્મચારી એડવાન્સ",
              code: "1050",
              openingBalance: 0,
              openingType: "DR",
              currentBalance: 0,
              isActive: true,
            },
            include: { group: true },
          });
        }
      } else {
        // SALARY or BONUS is an Expense account (Salary & Wages)
        debitAccount = await tx.ledgerAccount.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [
              { name: { contains: "Salary", mode: "insensitive" } },
              { code: "5220" },
            ],
            isActive: true,
          },
          include: { group: true },
        });

        if (!debitAccount) {
          let indirectExpenseGroup = await tx.ledgerGroup.findFirst({
            where: { companyId: tenant.companyId, name: "Indirect Expenses" },
          });
          if (!indirectExpenseGroup) {
            indirectExpenseGroup = await tx.ledgerGroup.findFirst({
              where: { companyId: tenant.companyId, nature: "EXPENSE" as any },
            });
          }
          if (!indirectExpenseGroup) {
            indirectExpenseGroup = await tx.ledgerGroup.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                name: "Indirect Expenses",
                nameGujarati: "ઓફિસ અને પરચૂરણ ખર્ચા",
                nature: "EXPENSE" as any,
                isSystem: true,
              },
            });
          }

          debitAccount = await tx.ledgerAccount.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              groupId: indirectExpenseGroup.id,
              name: "Salary & Wages",
              nameGujarati: "પગાર અને વેતન",
              code: "5220",
              openingBalance: 0,
              openingType: "DR",
              currentBalance: 0,
              isActive: true,
            },
            include: { group: true },
          });
        }
      }

      // 6. Voucher Number Generation
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`seq_${tenant.companyId}_${fy.id}_voucher_PAYMENT_STAFF`})::bigint)
      `;

      const existingPaymentVouchers = await tx.voucher.findMany({
        where: {
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "PAYMENT" as any,
        },
        select: { voucherNumber: true },
      });

      const existingPaymentSet = new Set(
        existingPaymentVouchers
          .map((v) => v.voucherNumber?.trim().toUpperCase())
          .filter(Boolean) as string[],
      );

      const payYear = voucherDate.getFullYear();
      const payPrefix = `PAY-${payYear}-`;

      let maxPaySeq = 0;
      for (const v of existingPaymentVouchers) {
        if (!v.voucherNumber) continue;
        const raw = v.voucherNumber.trim();
        if (raw.toUpperCase().startsWith(payPrefix.toUpperCase())) {
          const num = parseInt(raw.slice(payPrefix.length), 10);
          if (!isNaN(num) && num > maxPaySeq) {
            maxPaySeq = num;
          }
        } else {
          const match = raw.match(/(\d+)$/);
          if (match) {
            const num = parseInt(match[1], 10);
            if (!isNaN(num) && num > maxPaySeq) {
              maxPaySeq = num;
            }
          }
        }
      }

      let nextPaySeq = Math.max(maxPaySeq + 1, existingPaymentVouchers.length + 1);
      let voucherNumber = `${payPrefix}${String(nextPaySeq).padStart(4, "0")}`;
      while (existingPaymentSet.has(voucherNumber.toUpperCase())) {
        nextPaySeq++;
        voucherNumber = `${payPrefix}${String(nextPaySeq).padStart(4, "0")}`;
      }

      const paymentId = randomUUID();

      const typeLabel =
        dto.paymentType === "ADVANCE"
          ? "Staff Advance"
          : dto.paymentType === "BONUS"
          ? "Staff Bonus"
          : "Staff Salary";

      const narration =
        dto.note?.trim() ||
        `${typeLabel} payout to ${dto.staffName.trim()} via ${paymentMode}`;

      // 7. Create Double-Entry Voucher
      const voucher = await tx.voucher.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          financialYearId: fy.id,
          voucherType: "PAYMENT" as any,
          voucherNumber,
          voucherDate,
          totalAmount: paymentAmount.toNumber(),
          referenceNo: dto.referenceNo || idempotencyKey || null,
          paymentMode,
          narration,
          sourceDocument: "STAFF_PAYMENT",
          sourceEntityId: paymentId,
          isAutoGenerated: false,
          isCancelled: false,
          journalEntries: {
            create: [
              {
                accountId: debitAccount.id,
                debitAmount: paymentAmount.toNumber(),
                creditAmount: 0,
                lineNarration: `${typeLabel}: ${dto.staffName.trim()}`,
                sequenceOrder: 1,
              },
              {
                accountId: paymentAccount.id,
                debitAmount: 0,
                creditAmount: paymentAmount.toNumber(),
                lineNarration: `Paid via ${paymentMode}`,
                sequenceOrder: 2,
              },
            ],
          },
        },
        include: {
          journalEntries: {
            include: { account: true },
          },
        },
      });

      // 8. Atomically Update Ledger Account Balances
      // Debit side increases Expense / Asset
      const newDebitBalance = applyTransactionToBalance(
        debitAccount.group.nature as any,
        debitAccount.currentBalance.toString(),
        paymentAmount,
        new Decimal(0),
      );
      await tx.ledgerAccount.update({
        where: { id: debitAccount.id },
        data: { currentBalance: newDebitBalance.toNumber() },
      });

      // Credit side decreases Asset (Cash / Bank)
      const newPaymentBalance = applyTransactionToBalance(
        paymentAccount.group.nature as any,
        paymentAccount.currentBalance.toString(),
        new Decimal(0),
        paymentAmount,
      );
      await tx.ledgerAccount.update({
        where: { id: paymentAccount.id },
        data: { currentBalance: newPaymentBalance.toNumber() },
      });

      // 9. Create Staff Payment Record
      const paymentRecord = await tx.staffPayment.create({
        data: {
          id: paymentId,
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          staffId: dto.staffId.trim(),
          staffName: dto.staffName.trim(),
          paymentType: dto.paymentType,
          amount: paymentAmount.toNumber(),
          paymentMode,
          paymentDate: voucherDate,
          paidFromAccountId: paymentAccount.id,
          voucherId: voucher.id,
          note: dto.note?.trim() || null,
          idempotencyKey: idempotencyKey || null,
        },
      });

      // 10. Audit Logging
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "POST_STAFF_PAYMENT",
          entityName: "StaffPayment",
          entityId: paymentRecord.id,
          newState: {
            paymentId: paymentRecord.id,
            voucherId: voucher.id,
            voucherNumber,
            staffId: dto.staffId,
            staffName: dto.staffName,
            paymentType: dto.paymentType,
            amount: paymentAmount.toNumber(),
            paidFromAccountId: paymentAccount.id,
            paidFromAccountName: paymentAccount.name,
            newPaymentAccountBalance: newPaymentBalance.toNumber(),
          },
        },
        tx,
      );

      return {
        ...paymentRecord,
        voucher,
        paidFromAccount: {
          id: paymentAccount.id,
          name: paymentAccount.name,
          currentBalance: newPaymentBalance.toNumber(),
        },
        debitAccount: {
          id: debitAccount.id,
          name: debitAccount.name,
          currentBalance: newDebitBalance.toNumber(),
        },
        message: `${typeLabel} payment of ₹${paymentAmount.toNumber()} recorded successfully.`,
      };
    });

    // Post-commit notification dispatch
    try {
      const amt = Number(result.amount);
      const isSalary = dto.paymentType === "SALARY";
      await this.notificationsService.createNotification({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        type: isSalary ? NotificationType.SALARY_PAID : NotificationType.PAYMENT_SENT,
        title: isSalary ? "Salary Disbursed" : "Staff Payment Sent",
        message: `${isSalary ? "Salary Disbursed" : "Staff Payment"}: ₹${amt.toLocaleString("en-IN", { minimumFractionDigits: 2 })} paid to ${dto.staffName}.`,
        entityType: "STAFF_PAYMENT",
        entityId: result.id,
        data: {
          amount: amt,
          currency: "INR",
          staffName: dto.staffName,
          staffId: dto.staffId,
          paymentType: dto.paymentType,
          paymentMode,
          voucherNumber: result.voucher?.voucherNumber,
          action: "OPEN_PAYROLL",
        },
        deepLink: `/payroll`,
      });
    } catch (notifErr: any) {
      this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
    }

    return result;
  }

  /**
   * Cancels or reverses a staff payment, restoring cash/bank and ledger balances atomically
   */
  async cancelStaffPayment(
    paymentId: string,
    tenant: TenantContext,
    reason?: string,
  ): Promise<any> {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const payment = await tx.staffPayment.findFirst({
        where: { id: paymentId, companyId: tenant.companyId },
        include: {
          voucher: {
            include: {
              journalEntries: {
                include: { account: { include: { group: true } } },
              },
            },
          },
        },
      });

      if (!payment) {
        throw new NotFoundException(`Staff payment record '${paymentId}' not found.`);
      }

      if (payment.isCancelled) {
        throw new BadRequestException("Staff payment is already cancelled or reversed.");
      }

      // 1. Mark payment cancelled
      await tx.staffPayment.update({
        where: { id: payment.id },
        data: { isCancelled: true },
      });

      // 2. If it has a voucher, reverse it
      let reversalVoucher: any = null;
      if (payment.voucherId && payment.voucher) {
        const v = payment.voucher;
        if (!v.isCancelled) {
          await tx.voucher.update({
            where: { id: v.id },
            data: { isCancelled: true },
          });

          // Generate reversal voucher number
          const count = await tx.voucher.count({
            where: {
              companyId: tenant.companyId,
              financialYearId: v.financialYearId,
              voucherType: "CONTRA" as any,
            },
          });
          const reversalVoucherNumber = `REV-${v.voucherNumber.replace(/^(PAY|SAL|EXP)-/, "")}-${String(count + 1).padStart(2, "0")}`;

          reversalVoucher = await tx.voucher.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              financialYearId: v.financialYearId,
              voucherType: "CONTRA" as any,
              voucherNumber: reversalVoucherNumber,
              voucherDate: new Date(),
              referenceNo: v.voucherNumber,
              narration: `Reversal of staff payment voucher ${v.voucherNumber}: ${reason || "User cancellation"}`,
              totalAmount: v.totalAmount,
              isAutoGenerated: true,
              isCancelled: false,
              sourceDocument: "STAFF_PAYMENT_REVERSAL",
              sourceEntityId: payment.id,
            },
          });

          // Swap debit and credit lines
          for (const line of v.journalEntries) {
            const oppDr = line.creditAmount;
            const oppCr = line.debitAmount;

            await tx.journalEntry.create({
              data: {
                voucherId: reversalVoucher.id,
                accountId: line.accountId,
                debitAmount: oppDr,
                creditAmount: oppCr,
                lineNarration: `Reversal: ${line.lineNarration || ""}`,
                sequenceOrder: line.sequenceOrder,
              },
            });

            // Update balance back
            const newBal = applyTransactionToBalance(
              line.account.group.nature as any,
              line.account.currentBalance.toString(),
              oppDr,
              oppCr,
            );
            await tx.ledgerAccount.update({
              where: { id: line.accountId },
              data: { currentBalance: newBal.toNumber() },
            });
          }
        }
      }

      // 3. Audit log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
          action: "CANCEL_STAFF_PAYMENT",
          entityName: "StaffPayment",
          entityId: payment.id,
          previousState: { isCancelled: false },
          newState: { isCancelled: true, reason },
        },
        tx,
      );

      return {
        success: true,
        isCancelled: true,
        paymentId: payment.id,
        reversalVoucher,
        message: "Staff payment cancelled and accounting balances restored.",
      };
    });
  }

  /**
   * Lists staff payments for a company
   */
  async listStaffPayments(tenant: TenantContext, query?: any): Promise<any> {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const where: any = { companyId: tenant.companyId };
      if (query?.staffId) where.staffId = query.staffId;
      if (query?.paymentType) where.paymentType = query.paymentType;
      if (query?.isCancelled !== undefined) {
        where.isCancelled = String(query.isCancelled) === "true";
      }

      const payments = await tx.staffPayment.findMany({
        where,
        include: {
          voucher: {
            select: {
              id: true,
              voucherNumber: true,
              voucherDate: true,
              totalAmount: true,
              isCancelled: true,
            },
          },
          paidFromAccount: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
        orderBy: [{ paymentDate: "desc" }, { createdAt: "desc" }],
      });

      return { data: payments, total: payments.length };
    });
  }

  /**
   * Resolves or safely creates a party's ledger account.
   * Prevents @@unique([companyId, name]) and @unique(partyId) collision by:
   * 1. Checking party.ledgerAccount
   * 2. Checking tx.ledgerAccount by partyId
   * 3. Checking tx.ledgerAccount by name in this company (linking partyId if unlinked)
   * 4. Creating new account only if neither partyId nor name exists
   */
  private async resolvePartyLedgerAccount(
    tx: any,
    tenant: { organizationId: string; companyId: string },
    party: { id: string; name: string; nameGujarati?: string | null; ledgerAccount?: any },
    groupName: "Sundry Creditors" | "Sundry Debtors",
    nature: "LIABILITY" | "ASSET",
    openingType: "CR" | "DR",
  ): Promise<any> {
    if (party.ledgerAccount) return party.ledgerAccount;

    // 1. Check by partyId
    let account = await tx.ledgerAccount.findFirst({
      where: { companyId: tenant.companyId, partyId: party.id },
      include: { group: true },
    });
    if (account) return account;

    // 2. Check by name within this company
    account = await tx.ledgerAccount.findFirst({
      where: { companyId: tenant.companyId, name: party.name },
      include: { group: true },
    });
    if (account) {
      if (!account.partyId) {
        account = await tx.ledgerAccount.update({
          where: { id: account.id },
          data: { partyId: party.id, isPartyLedger: true },
          include: { group: true },
        });
      }
      return account;
    }

    // 3. Create new account under target group
    let targetGroup = await tx.ledgerGroup.findFirst({
      where: { companyId: tenant.companyId, name: groupName },
    });
    if (!targetGroup) {
      targetGroup = await tx.ledgerGroup.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          name: groupName,
          nameGujarati: groupName === "Sundry Debtors" ? "ગ્રાહકો / દેવાદારો" : "પરચૂરણ લેણદારો",
          nature,
          isSystem: true,
        },
      });
    }

    return await tx.ledgerAccount.create({
      data: {
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        groupId: targetGroup.id,
        name: party.name,
        nameGujarati: party.nameGujarati,
        isPartyLedger: true,
        partyId: party.id,
        openingType,
        currentBalance: 0,
      },
      include: { group: true },
    });
  }
}

const RECEIPT_PAYMENT_MODES = ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"] as const;

function normalizePaymentMode(mode?: string): string {
  const value = (mode || "CASH").trim().toUpperCase().replace(/\s+/g, "_");
  const aliases: Record<string, string> = {
    UPI_QR: "UPI",
    ONLINE: "UPI",
    BANK: "BANK_TRANSFER",
    NETBANKING: "BANK_TRANSFER",
  };
  const normalized = aliases[value] || value;
  if (!RECEIPT_PAYMENT_MODES.includes(normalized as (typeof RECEIPT_PAYMENT_MODES)[number])) {
    throw new BadRequestException(
      "Payment mode must be Cash, UPI, Bank Transfer, or Cheque.",
    );
  }
  return normalized;
}

function paymentModeLabel(mode?: string | null): string {
  switch (mode) {
    case "CASH":
      return "Cash";
    case "UPI":
    case "UPI_QR":
      return "UPI";
    case "BANK_TRANSFER":
      return "Bank Transfer";
    case "CHEQUE":
      return "Cheque";
    case "CREDIT_NOTE":
      return "Credit Note";
    case "SPLIT":
      return "Split";
    default:
      return mode ? mode.replace(/_/g, " ") : "Cash";
  }
}

function maxNumericReceiptNumber(rows: Array<{ voucherNumber: string }>): number {
  let max = 0;
  for (const row of rows) {
    if (!row.voucherNumber) continue;
    const raw = row.voucherNumber.trim();
    if (/^\d+$/.test(raw)) {
      max = Math.max(max, Number(raw));
    } else {
      const match = raw.match(/(\d+)$/);
      if (match) {
        const num = Number(match[1]);
        if (num < 100000) {
          max = Math.max(max, num);
        }
      }
    }
  }
  return max;
}

function moneyNumber(value: any): number {
  const n = Number(value?.toString?.() ?? value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function shapeReceipt(voucher: any, includeDetails = false) {
  const entries = voucher.journalEntries || [];
  const partyEntry = entries.find(
    (entry: any) =>
      moneyNumber(entry.creditAmount) > 0 &&
      (entry.account?.partyId || entry.account?.isPartyLedger || entry.account?.party),
  );
  const cashDebits = entries.filter(
    (entry: any) =>
      moneyNumber(entry.debitAmount) > 0 &&
      (entry.account?.isCashLedger || entry.account?.isBankLedger),
  );
  const otherDebits = entries.filter(
    (entry: any) =>
      moneyNumber(entry.debitAmount) > 0 &&
      entry.account?.name !== "Discount Allowed" &&
      entry.account?.name !== "Cash Discount Allowed",
  );
  const receivedLines = cashDebits.length > 0 ? cashDebits : otherDebits;
  const amountReceived = receivedLines.reduce(
    (sum: number, entry: any) => sum + moneyNumber(entry.debitAmount),
    0,
  );
  const allocations = voucher.allocations || [];
  const totalSettled = allocations.reduce(
    (sum: number, alloc: any) =>
      sum + moneyNumber(alloc.allocatedAmount) + moneyNumber(alloc.cashDiscount),
    0,
  );
  let paymentMode = voucher.paymentMode || null;
  if (!paymentMode) {
    if (cashDebits.some((entry: any) => entry.account?.isCashLedger)) {
      paymentMode = "CASH";
    } else if (cashDebits.some((entry: any) => entry.account?.isBankLedger)) {
      paymentMode = "BANK_TRANSFER";
    } else {
      paymentMode = "CASH";
    }
  }

  const discountEntry = entries.find(
    (entry: any) =>
      moneyNumber(entry.debitAmount) > 0 &&
      (entry.account?.name === "Discount Allowed" ||
        entry.account?.name === "Cash Discount Allowed"),
  );
  const discount = discountEntry
    ? moneyNumber(discountEntry.debitAmount)
    : allocations.reduce(
        (sum: number, alloc: any) => sum + moneyNumber(alloc.cashDiscount),
        0,
      );

  return {
    id: voucher.id,
    paymentNumber: voucher.voucherNumber,
    voucherNumber: voucher.voucherNumber,
    paymentDate: voucher.voucherDate,
    partyId: partyEntry?.account?.partyId || partyEntry?.account?.party?.id || null,
    partyName: partyEntry?.account?.party?.name || partyEntry?.account?.name || "—",
    totalSettled,
    amountReceived,
    discount,
    paymentMode,
    paymentModeLabel: paymentModeLabel(paymentMode),
    ...(voucher.narration ? { narration: voucher.narration } : {}),
    ...(voucher.referenceNo ? { referenceNo: voucher.referenceNo } : {}),
    isCancelled: voucher.isCancelled,
    ...(includeDetails
      ? {
          voucherDate: voucher.voucherDate,
          createdAt: voucher.createdAt,
        }
      : {}),
  };
}

function maxNumericPaymentNumber(rows: Array<{ voucherNumber: string }>): number {
  let max = 0;
  for (const row of rows) {
    if (!row.voucherNumber) continue;
    const raw = row.voucherNumber.trim();
    if (/^\d+$/.test(raw)) {
      max = Math.max(max, Number(raw));
    } else {
      const match = raw.match(/(\d+)$/);
      if (match) {
        const num = Number(match[1]);
        if (num < 100000) {
          max = Math.max(max, num);
        }
      }
    }
  }
  return max;
}

function shapePaymentOut(voucher: any, includeDetails = false) {
  const entries = voucher.journalEntries || [];
  const partyEntry = entries.find(
    (entry: any) =>
      moneyNumber(entry.debitAmount) > 0 &&
      (entry.account?.partyId || entry.account?.isPartyLedger || entry.account?.party),
  );
  const cashCredits = entries.filter(
    (entry: any) =>
      moneyNumber(entry.creditAmount) > 0 &&
      (entry.account?.isCashLedger || entry.account?.isBankLedger),
  );
  const otherCredits = entries.filter(
    (entry: any) =>
      moneyNumber(entry.creditAmount) > 0 &&
      entry.account?.name !== "Discount Received" &&
      entry.account?.name !== "Cash Discount Received",
  );
  const paidLines = cashCredits.length > 0 ? cashCredits : otherCredits;
  const amountPaid = paidLines.reduce(
    (sum: number, entry: any) => sum + moneyNumber(entry.creditAmount),
    0,
  );
  const discountEntry = entries.find(
    (entry: any) =>
      moneyNumber(entry.creditAmount) > 0 &&
      (entry.account?.name === "Discount Received" ||
        entry.account?.name?.toLowerCase().includes("discount")),
  );
  const discount = discountEntry ? moneyNumber(discountEntry.creditAmount) : 0;

  const allocations = voucher.allocations || [];
  let totalSettled = allocations.reduce(
    (sum: number, alloc: any) =>
      sum + moneyNumber(alloc.allocatedAmount) + moneyNumber(alloc.cashDiscount),
    0,
  );
  if (totalSettled === 0 && partyEntry) {
    totalSettled = moneyNumber(partyEntry.debitAmount);
  }

  let paymentMode = voucher.paymentMode || null;
  if (!paymentMode) {
    if (cashCredits.some((entry: any) => entry.account?.isCashLedger)) {
      paymentMode = "CASH";
    } else if (cashCredits.some((entry: any) => entry.account?.isBankLedger)) {
      paymentMode = "BANK_TRANSFER";
    } else {
      paymentMode = "CASH";
    }
  }

  return {
    id: voucher.id,
    paymentNumber: voucher.voucherNumber,
    paymentDate: voucher.voucherDate,
    partyId: partyEntry?.account?.partyId || partyEntry?.account?.party?.id || null,
    partyName: partyEntry?.account?.party?.name || partyEntry?.account?.name || "—",
    totalSettled,
    amountPaid,
    discount,
    paymentMode,
    paymentModeLabel: paymentModeLabel(paymentMode),
    ...(voucher.narration ? { narration: voucher.narration } : {}),
    ...(voucher.referenceNo ? { referenceNo: voucher.referenceNo } : {}),
    isCancelled: voucher.isCancelled,
    ...(includeDetails
      ? {
          party: partyEntry?.account?.party || null,
          createdAt: voucher.createdAt,
          allocations: voucher.allocations || [],
          journalEntries: voucher.journalEntries || [],
        }
      : {}),
  };
}
