import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  OnModuleInit,
} from "@nestjs/common";
import {
  TenantContext,
  StockTransactionType,
  VoucherType,
  PaymentMode,
} from "@billing/shared-types";
import {
  Decimal,
  toDecimal,
  toMoney,
  applyTransactionToBalance,
  resolveInwardSupply,
  splitInwardLineTax,
  validateJournalLines,
  validatePeriodAccess,
} from "@billing/accounting-core";
import { DatabaseService } from "../database/database.service";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationType } from "@prisma/client";
import { Prisma, ItemType } from "@billing/database";
import { CreatePurchaseInvoiceDto } from "./dto/create-purchase-invoice.dto";
import { QueryPurchasesDto } from "./dto/query-purchases.dto";
import { CreatePurchaseReturnDto } from "./dto/create-purchase-return.dto";
import { QueryPurchaseReturnsDto } from "./dto/query-purchase-returns.dto";
import { RecordPurchasePaymentDto } from "./dto/record-purchase-payment.dto";
import { isValidGstinChecksum } from "../common/validators/gstin.validator";
import { buildPaginatedResponse } from "../common/dto/pagination-response.dto";
import {
  computePurchaseReturnSummary,
  mapPurchaseInvoiceListItem,
} from "./dto/purchase-invoice-list-response.dto";
import { mapPurchaseInvoiceDetail } from "./dto/purchase-invoice-detail-response.dto";

function parseStartOfDay(dateStr?: string): Date | undefined {
  if (!dateStr) return undefined;
  if (dateStr.includes("T")) return new Date(dateStr);
  return new Date(`${dateStr}T00:00:00.000Z`);
}

function parseEndOfDay(dateStr?: string): Date | undefined {
  if (!dateStr) return undefined;
  if (dateStr.includes("T")) return new Date(dateStr);
  return new Date(`${dateStr}T23:59:59.999Z`);
}

@Injectable()
export class PurchasesService implements OnModuleInit {
  private readonly logger = new Logger(PurchasesService.name);

  constructor(
    private readonly prisma: DatabaseService,
    private readonly audit: AuditService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async onModuleInit() {
    await this.ensurePurchaseInvoiceColumns();
  }

  private async ensurePurchaseInvoiceColumns(tx?: any) {
    const client = tx || this.prisma;
    try {
      await client.$executeRawUnsafe(`
        ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "shipping_address" JSONB;
        ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "notes" TEXT;
        ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "terms_and_conditions" TEXT;
        ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "round_off" DECIMAL(6, 2) DEFAULT 0.00;
        UPDATE "purchase_invoices" SET "round_off" = 0.00 WHERE "round_off" IS NULL;
      `);
      this.logger.log("Verified purchase_invoices self-healing columns.");
    } catch (err: any) {
      this.logger.warn(`Notice on purchase_invoices columns check: ${err.message}`);
    }
  }

  /**
   * Intelligently resolves an active Cash or Bank ledger account for purchase settlement.
   * Checks explicit account first, then matches by ledger type / name / group, with auto-fallback.
   */
  private async resolveCreditAccount(
    tx: any,
    tenant: TenantContext,
    mode: string = "CASH",
    preferredAccountId?: string,
  ) {
    if (preferredAccountId) {
      const acc = await tx.ledgerAccount.findFirst({
        where: { id: preferredAccountId, companyId: tenant.companyId, isActive: true },
        include: { group: true },
      });
      if (acc) return acc;
    }

    const isCash = mode === "CASH" || mode === PaymentMode.CASH;
    if (isCash) {
      const cashAcc = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          isActive: true,
          OR: [
            { isCashLedger: true },
            { name: { in: ["Cash Account", "Cash", "Cash in Hand", "રોકડ ખાતું"] } },
            { name: { contains: "Cash", mode: "insensitive" } },
            { group: { name: { contains: "Cash", mode: "insensitive" } } },
          ],
        },
        include: { group: true },
      });
      if (cashAcc) return cashAcc;
    } else {
      const bankAcc = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          isActive: true,
          OR: [
            { isBankLedger: true },
            { name: { in: ["Bank Account", "Bank", "બેંક ખાતું"] } },
            { name: { contains: "Bank", mode: "insensitive" } },
            { group: { name: { contains: "Bank", mode: "insensitive" } } },
          ],
        },
        include: { group: true },
      });
      if (bankAcc) return bankAcc;
    }

    // Fallback: any active cash or bank account in the company
    const anyCashBank = await tx.ledgerAccount.findFirst({
      where: {
        companyId: tenant.companyId,
        isActive: true,
        OR: [{ isCashLedger: true }, { isBankLedger: true }],
      },
      include: { group: true },
    });
    if (anyCashBank) return anyCashBank;

    // Auto-create Cash Account under Cash-in-Hand group if neither exists
    let cashGroup = await tx.ledgerGroup.findFirst({
      where: {
        companyId: tenant.companyId,
        OR: [
          { name: { contains: "Cash", mode: "insensitive" } },
          { nature: "ASSET" },
        ],
      },
    });
    if (!cashGroup) {
      cashGroup = await tx.ledgerGroup.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          name: "Cash-in-Hand",
          nature: "ASSET",
          isSystem: true,
        },
      });
    }
    return await tx.ledgerAccount.create({
      data: {
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        groupId: cashGroup.id,
        name: "Cash Account",
        nameGujarati: "રોકડ ખાતું",
        isCashLedger: true,
        openingType: "DR",
        openingBalance: "0.00",
        currentBalance: "0.00",
      },
      include: { group: true },
    });
  }

  /**
   * Records a purchase bill/invoice with atomic inward inventory receipts
   * and double-entry voucher postings to the general ledger.
   */
  async createPurchaseInvoice(
    dto: CreatePurchaseInvoiceDto,
    tenant: TenantContext,
    callerTx?: Prisma.TransactionClient,
  ): Promise<any> {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException(
        "Purchase invoice must contain at least one line item.",
      );
    }
    if (!dto.partyId) {
      throw new BadRequestException("Supplier party ID is required.");
    }

    const executeWork = async (tx: Prisma.TransactionClient) => {
      // 1. Verify Company & Supplier Party
      const [company, party] = await Promise.all([
        tx.company.findUnique({
          where: { id: tenant.companyId },
          select: { id: true, stateCode: true, legalName: true },
        }),
        tx.party.findFirst({
          where: { id: dto.partyId, companyId: tenant.companyId },
          include: { ledgerAccount: true },
        }),
      ]);

      if (!company) {
        throw new NotFoundException("Company context not found.");
      }
      if (!party) {
        throw new NotFoundException("Supplier party not found.");
      }
      if (party.type === "CUSTOMER") {
        await tx.party.update({
          where: { id: party.id },
          data: { type: "BOTH" },
        });
      }

      // Inward Purchase Invoice must NOT be auto-sequenced: vendor's bill number is required
      if (!dto.vendorInvoiceNumber || dto.vendorInvoiceNumber.trim() === "") {
        throw new BadRequestException({
          statusCode: 400,
          message: "Supplier bill/invoice number is required for purchase invoices.",
          messageGujarati: "ખરીદ બિલ માટે વેપારીનું બિલ નંબર દાખલ કરવું ફરજિયાત છે.",
        });
      }
      dto.vendorInvoiceNumber = dto.vendorInvoiceNumber.trim();

      // Check unique vendor invoice number per company & supplier
      const existing = await tx.purchaseInvoice.findUnique({
        where: {
          companyId_partyId_vendorInvoiceNumber: {
            companyId: tenant.companyId,
            partyId: dto.partyId,
            vendorInvoiceNumber: dto.vendorInvoiceNumber,
          },
        },
      });
      if (existing) {
        throw new ConflictException(
          `Purchase invoice with vendor invoice number '${dto.vendorInvoiceNumber}' already exists for this supplier.`,
        );
      }

      // 2. Resolve Warehouse (provided or company default, or auto-create)
      let warehouseId = dto.warehouseId;
      if (!warehouseId) {
        const defaultWh = await tx.warehouse.findFirst({
          where: { companyId: tenant.companyId, isDefault: true },
        });
        if (defaultWh) {
          warehouseId = defaultWh.id;
        } else {
          const anyWh = await tx.warehouse.findFirst({
            where: { companyId: tenant.companyId },
          });
          if (anyWh) {
            warehouseId = anyWh.id;
          } else {
            let resolvedBranchId = tenant.branchId;
            if (!resolvedBranchId) {
              const branch = await tx.branch.findFirst({
                where: { companyId: tenant.companyId },
              });
              if (branch) {
                resolvedBranchId = branch.id;
              } else {
                const newBranch = await tx.branch.create({
                  data: {
                    organizationId: tenant.organizationId,
                    companyId: tenant.companyId,
                    name: "Main Branch",
                    code: "MAIN",
                    isMainBranch: true,
                    addressLine1: "Main Office",
                    city: "Ahmedabad",
                    pincode: "380001",
                    stateCode: company.stateCode || "24",
                    phone: "9999999999",
                  },
                });
                resolvedBranchId = newBranch.id;
              }
            }
            const createdWh = await tx.warehouse.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                branchId: resolvedBranchId,
                name: "Main Warehouse",
                isDefault: true,
              },
            });
            warehouseId = createdWh.id;
          }
        }
      }

      // 3. Tax follows the supplier GSTIN state and place of supply, not the buyer alone.
      let supplyDecision;
      try {
        const hasValidGstin = Boolean(party.gstin && isValidGstinChecksum(party.gstin.trim()));
        const validSupplierGstin = hasValidGstin && party.gstin ? party.gstin.trim().toUpperCase() : null;
        const supplierState = party.stateCode || (validSupplierGstin ? validSupplierGstin.substring(0, 2) : (company.stateCode || "24"));

        supplyDecision = resolveInwardSupply({
          supplierGstin: validSupplierGstin,
          supplierStateCode: supplierState,
          placeOfSupply: dto.placeOfSupply || supplierState || company.stateCode || "24",
          recipientStateCode: company.stateCode || "24",
        });
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : "Purchase tax could not be classified.");
      }
      const placeOfSupply = supplyDecision.placeOfSupply;
      const companyState = (company.stateCode || "24").trim();
      const isInterStatePurchase = companyState !== placeOfSupply;
      const effectiveTaxKind = isInterStatePurchase
        ? "INTER_IGST"
        : supplyDecision.taxKind === "INTRA_UTGST"
          ? "INTRA_UTGST"
          : "INTRA_SGST";
      supplyDecision = { ...supplyDecision, taxKind: effectiveTaxKind };

      let sumTaxable = new Decimal(0);
      let sumCgst = new Decimal(0);
      let sumSgst = new Decimal(0);
      let sumUtgst = new Decimal(0);
      let sumIgst = new Decimal(0);

      const itemIds = dto.items.map((i) => i.itemId);
      const dbItems = await tx.item.findMany({
        where: { id: { in: itemIds }, companyId: tenant.companyId },
      });
      const dbItemMap = new Map(dbItems.map((item) => [item.id, item]));

      const lineItemsData: Array<{
        itemId: string;
        hsnCode: string;
        quantity: Decimal;
        unitPrice: Decimal;
        taxableAmount: Decimal;
        taxRate: Decimal;
        cgstAmount: Decimal;
        sgstAmount: Decimal;
        utgstAmount: Decimal;
        igstAmount: Decimal;
        supplyCategory: string;
        totalAmount: Decimal;
      }> = [];

      for (const line of dto.items) {
        const dbItem = dbItemMap.get(line.itemId);
        if (!dbItem) {
          throw new BadRequestException(
            `Item with ID ${line.itemId} not found in this company.`,
          );
        }

        const qty = toDecimal(line.quantity);
        if (qty.lte(0)) {
          throw new BadRequestException(
            `Line quantity must be positive for item ${dbItem.name}.`,
          );
        }
        const unitPrice = toDecimal(line.unitPrice);
        if (unitPrice.isNegative()) {
          throw new BadRequestException(`Unit price cannot be negative.`);
        }

        const taxable = qty.times(unitPrice).toDecimalPlaces(2);
        const split = splitInwardLineTax({
          taxableAmount: taxable,
          taxRate: toDecimal(line.taxRate ?? dbItem.taxRate),
          supplyCategory: (dbItem.supplyCategory as any) || "TAXABLE",
          taxKind: supplyDecision.taxKind,
        });
        const lineTotal = taxable.plus(split.cgst).plus(split.sgst).plus(split.utgst).plus(split.igst);

        sumTaxable = sumTaxable.plus(taxable);
        sumCgst = sumCgst.plus(split.cgst);
        sumSgst = sumSgst.plus(split.sgst);
        sumUtgst = sumUtgst.plus(split.utgst);
        sumIgst = sumIgst.plus(split.igst);

        lineItemsData.push({
          itemId: line.itemId,
          hsnCode: line.hsnCode || dbItem.hsnCode || "0000",
          quantity: qty,
          unitPrice,
          taxableAmount: taxable,
          taxRate: split.taxRate,
          cgstAmount: split.cgst,
          sgstAmount: split.sgst,
          utgstAmount: split.utgst,
          igstAmount: split.igst,
          supplyCategory: split.supplyCategory,
          totalAmount: lineTotal,
        });
      }

      const freightAmt = Number(
        (dto as any).freightAmount ??
        (dto as any).freight ??
        (dto.additionalCharges
          ? Array.isArray(dto.additionalCharges)
            ? dto.additionalCharges.reduce((a: number, b: any) => a + (Number(b.amount) || 0), 0)
            : dto.additionalCharges
          : 0)
      ) || 0;

      const freightTaxRate = Number(
        (dto as any).freightTaxRate ??
        (dto as any).freightGstRate ??
        (dto as any).shippingAddress?.freightTaxRate ??
        (Array.isArray(dto.additionalCharges)
          ? dto.additionalCharges.find((c: any) => Number(c?.taxRate) > 0)?.taxRate
          : 0) ??
        0
      ) || 0;

      if (freightAmt > 0 && freightTaxRate > 0) {
        const freightSplit = splitInwardLineTax({
          taxableAmount: new Decimal(freightAmt),
          taxRate: toDecimal(freightTaxRate),
          supplyCategory: "TAXABLE",
          taxKind: supplyDecision.taxKind,
        });
        sumCgst = sumCgst.plus(freightSplit.cgst);
        sumSgst = sumSgst.plus(freightSplit.sgst);
        sumUtgst = sumUtgst.plus(freightSplit.utgst);
        sumIgst = sumIgst.plus(freightSplit.igst);
      }

      const rawGrandTotal = sumTaxable.plus(sumCgst).plus(sumSgst).plus(sumUtgst).plus(sumIgst).plus(freightAmt);
      const roundedGrandTotal = new Decimal(Math.round(rawGrandTotal.toNumber()));
      const roundOff = roundedGrandTotal.minus(rawGrandTotal);
      const grandTotal = roundedGrandTotal;

      const invoiceDate = dto.invoiceDate
        ? new Date(dto.invoiceDate)
        : new Date();

      // Resolve Branch
      let branchId = tenant.branchId;
      if (!branchId) {
        const branch = await tx.branch.findFirst({
          where: { companyId: tenant.companyId },
        });
        if (!branch) {
          throw new BadRequestException("No branch found for this company.");
        }
        branchId = branch.id;
      }

      // Resolve Financial Year & validate date against active FY
      let activeFy = tenant.financialYearId
        ? await tx.financialYear.findFirst({
            where: { id: tenant.financialYearId, companyId: tenant.companyId },
          })
        : null;
      if (!activeFy) {
        activeFy = await tx.financialYear.findFirst({
          where: { companyId: tenant.companyId, isCurrent: true },
        });
      }
      if (!activeFy) {
        throw new BadRequestException(
          "No active financial year found for this company.",
        );
      }
      const financialYearId = activeFy.id;
      const periodCheck = validatePeriodAccess(invoiceDate, tenant.companyId, activeFy);
      if (!periodCheck.isAllowed) {
        throw new BadRequestException({
          statusCode: 400,
          error: periodCheck.errorCode,
          message: periodCheck.reason,
          messageGujarati: `પસંદ કરેલ તારીખ વર્તમાન નાણાકીય વર્ષ (${activeFy.name}) ની બહાર છે. જૂના વર્ષની એન્ટ્રી કરવા માટે કૃપા કરીને ઉપરથી FY બદલો.`,
        });
      }

      // Calculate initial paid amount and balance due if paid at creation
      const requestedPaid = Math.max(0, Number(dto.paidAmount || 0));
      const initialPaid = Math.min(grandTotal.toNumber(), requestedPaid);
      const initialBalance = Math.max(0, grandTotal.toNumber() - initialPaid);

      // 4. Create PurchaseInvoice & items
      const purchaseInvoice = await tx.purchaseInvoice.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          branchId,
          financialYearId,
          partyId: dto.partyId,
          vendorInvoiceNumber: dto.vendorInvoiceNumber.trim(),
          invoiceDate,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
          placeOfSupply,
          taxableAmount: sumTaxable.toFixed(2),
          cgstAmount: sumCgst.toFixed(2),
          sgstAmount: sumSgst.toFixed(2),
          utgstAmount: sumUtgst.toFixed(2),
          igstAmount: sumIgst.toFixed(2),
          cessAmount: "0.00",
          roundOff: roundOff.toFixed(2),
          grandTotal: grandTotal.toFixed(2),
          paidAmount: initialPaid.toFixed(2),
          balanceAmount: initialBalance.toFixed(2),
          itcEligibility: dto.itcEligibility || "INPUT",
          notes: dto.notes || null,
          termsAndConditions: dto.termsAndConditions || null,
          shippingAddress: (() => {
            const baseShip = (dto as any).shippingAddress || {};
            const shipObj = typeof baseShip === "object" && baseShip !== null ? { ...baseShip } : (baseShip ? { address: baseShip } : {});
            shipObj.freight = freightAmt;
            shipObj.freightAmount = freightAmt;
            shipObj.freightTaxRate = freightTaxRate;
            if ((dto as any).vehicleNumber) shipObj.vehicleNo = (dto as any).vehicleNumber;
            if ((dto as any).transportMode) shipObj.transportMode = (dto as any).transportMode;
            return shipObj;
          })(),
          items: {
            create: lineItemsData.map((item) => ({
              itemId: item.itemId,
              hsnCode: item.hsnCode,
              quantity: item.quantity.toFixed(4),
              unitPrice: item.unitPrice.toFixed(4),
              taxableAmount: item.taxableAmount.toFixed(2),
              taxRate: item.taxRate.toFixed(2),
              cgstAmount: item.cgstAmount.toFixed(2),
              sgstAmount: item.sgstAmount.toFixed(2),
              utgstAmount: item.utgstAmount.toFixed(2),
              igstAmount: item.igstAmount.toFixed(2),
              supplyCategory: item.supplyCategory as any,
              totalAmount: item.totalAmount.toFixed(2),
            })),
          },
        },
        include: {
          items: {
            include: { item: true },
          },
          party: true,
        },
      });

      // 5. Create Inward Stock Transactions (PURCHASE_RECEIPT) - Physical goods only
      for (const line of lineItemsData) {
        const itemRecord = dbItemMap.get(line.itemId);
        // Distinguish goods from services: Service invoices must not create stock movements
        if (itemRecord?.type === ItemType.SERVICE) {
          continue;
        }

        await tx.stockTransaction.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            warehouseId,
            itemId: line.itemId,
            transactionType: StockTransactionType.PURCHASE_RECEIPT,
            transactionDate: invoiceDate,
            quantity: line.quantity.toFixed(4), // Positive for inward stock
            valuationRate: line.unitPrice.toFixed(4),
            totalValuation: line.taxableAmount.toFixed(2),
            referenceDocType: "PURCHASE_INVOICE",
            referenceDocId: purchaseInvoice.id,
          },
        });
      }

      // 5b. Update item catalog purchaseRate with latest purchase price
      for (const line of lineItemsData) {
        if (line.unitPrice && line.unitPrice.gt(0)) {
          const itemRecord = dbItemMap.get(line.itemId);
          await tx.item.update({
            where: { id: line.itemId },
            data: {
              purchaseRate: line.unitPrice.toFixed(4),
              ...(itemRecord && Number(itemRecord.retailPrice || 0) === 0
                ? { retailPrice: line.unitPrice.toFixed(2) }
                : {}),
            },
          });
        }
      }

      // 6. Double-Entry General Ledger Voucher Posting
      // Accounts Lookup
      let purchaseAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Purchase", mode: "insensitive" } },
            { code: "5010" },
          ],
        },
      });

      if (!purchaseAccount) {
        let expenseGroup = await tx.ledgerGroup.findFirst({
          where: {
            companyId: tenant.companyId,
            name: { contains: "Expense", mode: "insensitive" },
          },
        });
        if (!expenseGroup) {
          expenseGroup = await tx.ledgerGroup.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              name: "Direct Expenses",
              nature: "EXPENSE",
              isSystem: true,
            },
          });
        }
        purchaseAccount = await tx.ledgerAccount.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            groupId: expenseGroup.id,
            name: "General Purchases Account",
            nameGujarati: "સામાન્ય ખરીદી",
            code: "5010",
            openingType: "DR",
          },
        });
      }

      const getOrCreateItcAccount = async (
        taxType: "CGST" | "SGST" | "IGST" | "UTGST",
        code: string,
      ) => {
        let acc = await tx.ledgerAccount.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [
              { name: { contains: `Input ${taxType}`, mode: "insensitive" } },
              { code },
            ],
          },
        });
        if (!acc) {
          let itcGroup = await tx.ledgerGroup.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Duties & Taxes", mode: "insensitive" },
            },
          });
          if (!itcGroup) {
            itcGroup = await tx.ledgerGroup.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                name: "Duties & Taxes (ITC)",
                nameGujarati: "ડ્યુટી અને ટેક્સ (ઇનપુટ)",
                nature: "ASSET",
                isSystem: true,
              },
            });
          }
          acc = await tx.ledgerAccount.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              groupId: itcGroup.id,
              name: `Input ${taxType} (ITC)`,
              nameGujarati: `ઇનપુટ ${taxType} ક્રેડિટ`,
              code,
              isTaxLedger: true,
              openingType: "DR",
              openingBalance: "0.00",
              currentBalance: "0.00",
            },
          });
        }
        return acc;
      };

      let itcCgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input CGST", mode: "insensitive" } },
            { code: "1110" },
          ],
        },
      });

      let itcSgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input SGST", mode: "insensitive" } },
            { code: "1120" },
          ],
        },
      });

      let itcIgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input IGST", mode: "insensitive" } },
            { code: "1130" },
          ],
        },
      });

      // Supplier account (party's ledger account or automatically created under Sundry Creditors)
      let supplierAccount = party.ledgerAccount;
      if (!supplierAccount) {
        supplierAccount = await tx.ledgerAccount.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [{ partyId: party.id }, { name: party.name }],
          },
        });
        if (supplierAccount && !supplierAccount.partyId) {
          supplierAccount = await tx.ledgerAccount.update({
            where: { id: supplierAccount.id },
            data: { partyId: party.id, isPartyLedger: true },
          });
        }
        if (!supplierAccount) {
          let creditorGroup = await tx.ledgerGroup.findFirst({
            where: {
              companyId: tenant.companyId,
              name: { contains: "Creditor", mode: "insensitive" },
            },
          });
          if (!creditorGroup) {
            creditorGroup = await tx.ledgerGroup.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                name: "Sundry Creditors",
                nameGujarati: "પરચૂરણ લેણદારો",
                nature: "LIABILITY",
                isSystem: true,
              },
            });
          }
          supplierAccount = await tx.ledgerAccount.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              groupId: creditorGroup.id,
              name: party.name,
              nameGujarati: party.nameGujarati,
              partyId: party.id,
              isPartyLedger: true,
              openingType: "CR",
              openingBalance: "0.00",
              currentBalance: "0.00",
            },
          });
        }
      }

      if (purchaseAccount && supplierAccount) {
        // Concurrency lock for purchase voucher sequence in this company & FY
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${`seq_${tenant.companyId}_${financialYearId}_voucher_PURCHASE`})::bigint)
        `;

        const existingPurchaseVouchers = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId,
            voucherType: VoucherType.PURCHASE,
          },
          select: { voucherNumber: true },
        });

        const existingVoucherSet = new Set(
          existingPurchaseVouchers
            .map((v) => v.voucherNumber?.trim().toUpperCase())
            .filter(Boolean) as string[],
        );

        const vYear = new Date(invoiceDate).getFullYear();
        const vPrefix = `PUR-${vYear}-`;

        let maxVSeq = 0;
        for (const v of existingPurchaseVouchers) {
          if (!v.voucherNumber) continue;
          const raw = v.voucherNumber.trim();
          if (raw.toUpperCase().startsWith(vPrefix.toUpperCase())) {
            const num = parseInt(raw.slice(vPrefix.length), 10);
            if (!isNaN(num) && num > maxVSeq) {
              maxVSeq = num;
            }
          } else {
            const match = raw.match(/(\d+)$/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (!isNaN(num) && num > maxVSeq) {
                maxVSeq = num;
              }
            }
          }
        }

        let nextVSeq = Math.max(maxVSeq + 1, existingPurchaseVouchers.length + 1);
        let voucherNumber = `${vPrefix}${String(nextVSeq).padStart(4, "0")}`;
        while (existingVoucherSet.has(voucherNumber.toUpperCase())) {
          nextVSeq++;
          voucherNumber = `${vPrefix}${String(nextVSeq).padStart(4, "0")}`;
        }

        const journalLines: Array<{
          accountId: string;
          debitAmount: Decimal;
          creditAmount: Decimal;
          lineNarration: string;
          sequenceOrder: number;
        }> = [];

        let seq = 1;
        // Dr: Purchases
        journalLines.push({
          accountId: purchaseAccount.id,
          debitAmount: sumTaxable,
          creditAmount: new Decimal(0),
          lineNarration: `Purchases against bill ${dto.vendorInvoiceNumber}`,
          sequenceOrder: seq++,
        });

        // Dr: Input CGST
        if (sumCgst.gt(0)) {
          if (!itcCgstAccount) {
            itcCgstAccount = await getOrCreateItcAccount("CGST", "1110");
          }
          journalLines.push({
            accountId: itcCgstAccount.id,
            debitAmount: sumCgst,
            creditAmount: new Decimal(0),
            lineNarration: `Input CGST on bill ${dto.vendorInvoiceNumber}`,
            sequenceOrder: seq++,
          });
        }

        // Dr: Input SGST
        if (sumSgst.gt(0)) {
          if (!itcSgstAccount) {
            itcSgstAccount = await getOrCreateItcAccount("SGST", "1120");
          }
          journalLines.push({
            accountId: itcSgstAccount.id,
            debitAmount: sumSgst,
            creditAmount: new Decimal(0),
            lineNarration: `Input SGST on bill ${dto.vendorInvoiceNumber}`,
            sequenceOrder: seq++,
          });
        }

        if (sumUtgst.gt(0)) {
          const itcUtgstAccount = await getOrCreateItcAccount("UTGST", "1140");
          journalLines.push({
            accountId: itcUtgstAccount.id,
            debitAmount: sumUtgst,
            creditAmount: new Decimal(0),
            lineNarration: `Input UTGST on bill ${dto.vendorInvoiceNumber}`,
            sequenceOrder: seq++,
          });
        }

        // Dr: Input IGST
        if (sumIgst.gt(0)) {
          if (!itcIgstAccount) {
            itcIgstAccount = await getOrCreateItcAccount("IGST", "1130");
          }
          journalLines.push({
            accountId: itcIgstAccount.id,
            debitAmount: sumIgst,
            creditAmount: new Decimal(0),
            lineNarration: `Input IGST on bill ${dto.vendorInvoiceNumber}`,
            sequenceOrder: seq++,
          });
        }

        // Dr: Freight Charges
        if (freightAmt > 0) {
          let freightAccount = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              OR: [
                { name: { contains: "Freight", mode: "insensitive" } },
                { name: { contains: "Transportation", mode: "insensitive" } },
                { name: { contains: "Cartage", mode: "insensitive" } },
                { code: "5020" },
              ],
            },
          });
          if (!freightAccount) {
            let expenseGroup = await tx.ledgerGroup.findFirst({
              where: {
                companyId: tenant.companyId,
                name: { contains: "Direct Expenses", mode: "insensitive" },
              },
            });
            if (!expenseGroup) {
              expenseGroup = await tx.ledgerGroup.findFirst({
                where: { companyId: tenant.companyId, nature: "EXPENSE" },
              });
            }
            if (expenseGroup) {
              freightAccount = await tx.ledgerAccount.create({
                data: {
                  organizationId: tenant.organizationId,
                  companyId: tenant.companyId,
                  groupId: expenseGroup.id,
                  name: "Freight & Delivery Charges",
                  nameGujarati: "વાહન અને ડિલિવરી ખર્ચ",
                  code: "5020",
                  openingType: "DR",
                },
              });
            }
          }
          if (freightAccount) {
            journalLines.push({
              accountId: freightAccount.id,
              debitAmount: new Decimal(freightAmt),
              creditAmount: new Decimal(0),
              lineNarration: `Freight on bill ${dto.vendorInvoiceNumber}`,
              sequenceOrder: seq++,
            });
          } else {
            const purLine = journalLines.find((l) => l.accountId === purchaseAccount.id);
            if (purLine) {
              purLine.debitAmount = purLine.debitAmount.plus(freightAmt);
            }
          }
        }

        // Dr/Cr: Round Off
        if (!roundOff.isZero()) {
          let roundOffAccount = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              OR: [
                { name: { contains: "Round Off", mode: "insensitive" } },
                { code: "5099" },
              ],
            },
          });
          if (!roundOffAccount) {
            let expenseGroup = await tx.ledgerGroup.findFirst({
              where: { companyId: tenant.companyId, nature: "EXPENSE" },
            });
            if (expenseGroup) {
              roundOffAccount = await tx.ledgerAccount.create({
                data: {
                  organizationId: tenant.organizationId,
                  companyId: tenant.companyId,
                  groupId: expenseGroup.id,
                  name: "Round Off Account",
                  code: "5099",
                  openingType: "DR",
                },
              });
            }
          }
          if (roundOffAccount) {
            journalLines.push({
              accountId: roundOffAccount.id,
              debitAmount: roundOff.gt(0) ? roundOff : new Decimal(0),
              creditAmount: roundOff.lt(0) ? roundOff.abs() : new Decimal(0),
              lineNarration: `Round-off on bill ${dto.vendorInvoiceNumber}`,
              sequenceOrder: seq++,
            });
          } else {
            const purLine = journalLines.find((l) => l.accountId === purchaseAccount.id);
            if (purLine) {
              purLine.debitAmount = purLine.debitAmount.plus(roundOff);
            }
          }
        }

        // Cr: Supplier Account
        journalLines.push({
          accountId: supplierAccount.id,
          debitAmount: new Decimal(0),
          creditAmount: grandTotal,
          lineNarration: `Bill ${dto.vendorInvoiceNumber} from ${party.name}`,
          sequenceOrder: seq++,
        });

        await tx.voucher.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            financialYearId,
            voucherType: VoucherType.PURCHASE,
            voucherNumber,
            voucherDate: invoiceDate,
            referenceNo: dto.vendorInvoiceNumber,
            narration: `Purchase from ${party.name} (Invoice: ${dto.vendorInvoiceNumber})`,
            narrationGujarati: `ખરીદી - ${party.nameGujarati || party.name} (બિલ: ${dto.vendorInvoiceNumber})`,
            totalAmount: grandTotal.toFixed(2),
            isAutoGenerated: true,
            sourceDocument: "PURCHASE_INVOICE",
            sourceEntityId: purchaseInvoice.id,
            journalEntries: {
              create: journalLines.map((jl) => ({
                accountId: jl.accountId,
                debitAmount: jl.debitAmount.toFixed(2),
                creditAmount: jl.creditAmount.toFixed(2),
                lineNarration: jl.lineNarration,
                sequenceOrder: jl.sequenceOrder,
              })),
            },
          },
        });

        // Update Account Balances
        for (const jl of journalLines) {
          const acc = await tx.ledgerAccount.findUnique({
            where: { id: jl.accountId },
            include: { group: true },
          });
          if (acc) {
            const newBal = applyTransactionToBalance(
              acc.group.nature as any,
              acc.currentBalance.toString(),
              jl.debitAmount,
              jl.creditAmount,
            );
            await tx.ledgerAccount.update({
              where: { id: acc.id },
              data: { currentBalance: newBal.toNumber() },
            });
          }
        }
      }

      // 6.1. If initial payment was made during bill creation, post payment voucher and allocation atomically
      if (initialPaid > 0 && supplierAccount) {
        try {
          const payMode = (dto.paymentMode as any) || PaymentMode.CASH;
          const creditAccount = await this.resolveCreditAccount(
            tx,
            tenant,
            payMode,
            dto.paidFromAccountId,
          );

          if (creditAccount) {
            const payDate = dto.paymentDate ? new Date(dto.paymentDate) : invoiceDate;
            const pYear = payDate.getFullYear();
            const pPrefix = `PAY-${pYear}-`;
            const existingPayVouchers = await tx.voucher.findMany({
              where: {
                companyId: tenant.companyId,
                financialYearId,
                voucherType: VoucherType.PAYMENT,
              },
              select: { voucherNumber: true },
            });
            let maxPaySeq = 0;
            for (const v of existingPayVouchers) {
              if (!v.voucherNumber) continue;
              const raw = v.voucherNumber.trim();
              if (raw.toUpperCase().startsWith(pPrefix.toUpperCase())) {
                const num = parseInt(raw.slice(pPrefix.length), 10);
                if (!isNaN(num) && num > maxPaySeq) maxPaySeq = num;
              } else {
                const match = raw.match(/(\d+)$/);
                if (match) {
                  const num = parseInt(match[1], 10);
                  if (!isNaN(num) && num > maxPaySeq) maxPaySeq = num;
                }
              }
            }
            const nextPaySeq = Math.max(maxPaySeq + 1, existingPayVouchers.length + 1);
            const payVoucherNumber = `${pPrefix}${String(nextPaySeq).padStart(4, "0")}`;

            const payVoucher = await tx.voucher.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                financialYearId,
                voucherType: VoucherType.PAYMENT,
                voucherNumber: payVoucherNumber,
                voucherDate: payDate,
                referenceNo: dto.paymentReference || dto.vendorInvoiceNumber,
                narration: `Payment for purchase bill ${dto.vendorInvoiceNumber} to ${party.name}${creditAccount.isBankLedger ? ` (Bank: ${creditAccount.name})` : ""}`,
                narrationGujarati: `ચુકવણી ખરીદી બિલ ${dto.vendorInvoiceNumber} - ${party.nameGujarati || party.name}`,
                totalAmount: initialPaid.toFixed(2),
                isAutoGenerated: true,
                sourceDocument: "PURCHASE_PAYMENT",
                sourceEntityId: party.id,
                journalEntries: {
                  create: [
                    {
                      accountId: supplierAccount.id,
                      debitAmount: initialPaid.toFixed(2),
                      creditAmount: "0.00",
                      lineNarration: `Settlement for bill ${dto.vendorInvoiceNumber}`,
                      sequenceOrder: 1,
                    },
                    {
                      accountId: creditAccount.id,
                      debitAmount: "0.00",
                      creditAmount: initialPaid.toFixed(2),
                      lineNarration: `Paid via ${payMode} for bill ${dto.vendorInvoiceNumber}`,
                      sequenceOrder: 2,
                    },
                  ],
                },
              },
            });

            // Update Account Balances
            const sBal = applyTransactionToBalance(
              ((supplierAccount as any).group?.nature as any) || "LIABILITY",
              supplierAccount.currentBalance.toString(),
              new Decimal(initialPaid),
              new Decimal(0),
            );
            await tx.ledgerAccount.update({
              where: { id: supplierAccount.id },
              data: { currentBalance: sBal.toNumber() },
            });

            const cBal = applyTransactionToBalance(
              ((creditAccount as any).group?.nature as any) || "ASSET",
              creditAccount.currentBalance.toString(),
              new Decimal(0),
              new Decimal(initialPaid),
            );
            await tx.ledgerAccount.update({
              where: { id: creditAccount.id },
              data: { currentBalance: cBal.toNumber() },
            });

            // Create Payment Allocation
            await tx.paymentAllocation.create({
              data: {
                voucherId: payVoucher.id,
                purchaseInvoiceId: purchaseInvoice.id,
                allocatedAmount: initialPaid.toFixed(2),
                cashDiscount: "0.00",
                allocationDate: payDate,
              },
            });
          }
        } catch (initPayErr: any) {
          this.logger.warn(`Failed to auto-post initial purchase payment: ${initPayErr?.message}`);
        }
      }

      // 7. Audit Log
      await this.audit.record({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        userId: tenant.userId || "",
        action: "CREATE_PURCHASE_INVOICE",
        entityName: "PurchaseInvoice",
        entityId: purchaseInvoice.id,
        newState: {
          vendorInvoiceNumber: dto.vendorInvoiceNumber,
          partyId: dto.partyId,
          partyName: party.name,
          grandTotal: grandTotal.toFixed(2),
          itemsCount: lineItemsData.length,
        },
      });

      return purchaseInvoice;
    };

    if (callerTx) {
      return executeWork(callerTx);
    }
    const createdBill = await this.prisma.executeInTenantContext(
      tenant,
      executeWork,
    );
    if (
      createdBill &&
      createdBill.dueDate &&
      Number(createdBill.balanceAmount) > 0
    ) {
      try {
        await this.notificationsService.triggerPurchaseDueReminder({
          id: createdBill.id,
          vendorInvoiceNumber: createdBill.vendorInvoiceNumber,
          dueDate: createdBill.dueDate,
          balanceAmount: createdBill.balanceAmount,
          partyName: (createdBill as any).party?.name,
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId,
        });
      } catch (notifErr: any) {
        this.logger.warn(
          `Failed to dispatch purchase due reminder: ${notifErr?.message}`,
        );
      }
    }
    return createdBill;
  }

  /**
   * Retrieves purchase invoices with filters for party, date range, search and pagination.
   */
  async getPurchaseInvoices(dto: QueryPurchasesDto, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const where: any = {
        companyId: tenant.companyId,
      };

      if (dto.partyId) {
        const rawPartyId =
          typeof dto.partyId === "string"
            ? dto.partyId.trim()
            : String(dto.partyId || "").trim();
        const uuidRegex =
          /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

        if (
          !rawPartyId ||
          rawPartyId === "null" ||
          rawPartyId === "undefined" ||
          !uuidRegex.test(rawPartyId)
        ) {
          return {
            items: [],
            data: [],
            total: 0,
            page: 1,
            limit: dto.limit ? Number(dto.limit) : 50,
            totalPages: 0,
          };
        }

        const partyExists = await tx.party.findFirst({
          where: {
            id: rawPartyId,
            companyId: tenant.companyId,
          },
          select: { id: true },
        });

        if (!partyExists) {
          return {
            items: [],
            data: [],
            total: 0,
            page: 1,
            limit: dto.limit ? Number(dto.limit) : 50,
            totalPages: 0,
          };
        }

        where.partyId = rawPartyId;
      }
      if (dto.search && dto.search.trim() !== "") {
        where.OR = [
          {
            vendorInvoiceNumber: {
              contains: dto.search.trim(),
              mode: "insensitive",
            },
          },
          {
            party: { name: { contains: dto.search.trim(), mode: "insensitive" } },
          },
        ];
      }
      if (dto.startDate || dto.endDate) {
        where.invoiceDate = {};
        if (dto.startDate) {
          where.invoiceDate.gte = parseStartOfDay(dto.startDate);
        }
        if (dto.endDate) {
          where.invoiceDate.lte = parseEndOfDay(dto.endDate);
        }
      }

      const needReturnDetails = Boolean(
        (dto as any).availableForReturnOnly ||
        (dto as any).includeItems === "true" ||
        (dto as any).includeItems === true
      );

      const purchaseListSelect = {
        id: true,
        vendorInvoiceNumber: true,
        invoiceDate: true,
        dueDate: true,
        itcEligibility: true,
        taxableAmount: true,
        cgstAmount: true,
        sgstAmount: true,
        igstAmount: true,
        roundOff: true,
        grandTotal: true,
        paidAmount: true,
        balanceAmount: true,
        party: {
          select: {
            id: true,
            name: true,
            nameGujarati: true,
            gstin: true,
            phone: true,
          },
        },
        ...(needReturnDetails
          ? {
              items: {
                select: {
                  id: true,
                  itemId: true,
                  hsnCode: true,
                  quantity: true,
                  unitPrice: true,
                  taxRate: true,
                  taxableAmount: true,
                  cgstAmount: true,
                  sgstAmount: true,
                  igstAmount: true,
                  totalAmount: true,
                  item: {
                    select: { id: true, name: true, nameGujarati: true },
                  },
                  returnItems: { select: { quantity: true } },
                },
              },
            }
          : {}),
        returns: {
          select: {
            id: true,
            returnNumber: true,
            grandTotal: true,
          },
        },
      };

      let invoices: any[];
      let total: number;
      try {
        [invoices, total] = await Promise.all([
          tx.purchaseInvoice.findMany({
            where,
            select: purchaseListSelect,
            orderBy: [{ invoiceDate: "desc" }, { createdAt: "desc" }],
            take: (dto as any).availableForReturnOnly
              ? undefined
              : dto.limit
                ? Number(dto.limit)
                : 50,
            skip: (dto as any).availableForReturnOnly
              ? undefined
              : dto.offset
                ? Number(dto.offset)
                : 0,
          }),
          tx.purchaseInvoice.count({ where }),
        ]);
      } catch (queryErr: any) {
        if (queryErr?.message && (queryErr.message.includes("round_off") || queryErr.message.includes("column"))) {
          await this.ensurePurchaseInvoiceColumns(tx);
          [invoices, total] = await Promise.all([
            tx.purchaseInvoice.findMany({
              where,
              select: purchaseListSelect,
              orderBy: [{ invoiceDate: "desc" }, { createdAt: "desc" }],
              take: (dto as any).availableForReturnOnly
                ? undefined
                : dto.limit
                  ? Number(dto.limit)
                  : 50,
              skip: (dto as any).availableForReturnOnly
                ? undefined
                : dto.offset
                  ? Number(dto.offset)
                  : 0,
            }),
            tx.purchaseInvoice.count({ where }),
          ]);
        } else {
          throw queryErr;
        }
      }

      const isAvailableForReturnOnly =
        (dto as any).availableForReturnOnly === "true" ||
        (dto as any).availableForReturnOnly === true;

      const filteredRaw = isAvailableForReturnOnly
        ? invoices.filter((inv: any) => {
            const { isFullyReturned, totalRemainingQty } =
              computePurchaseReturnSummary(inv);
            return !isFullyReturned && totalRemainingQty > 0.0001;
          })
        : invoices;

      const mappedInvoices = filteredRaw.map((inv: any) =>
        mapPurchaseInvoiceListItem(inv, { includeItems: needReturnDetails }),
      );

      const limit = dto.limit ? Number(dto.limit) : 50;
      const offset = dto.offset ? Number(dto.offset) : 0;
      const page = Math.floor(offset / Math.max(1, limit)) + 1;
      const effectiveTotal = isAvailableForReturnOnly
        ? mappedInvoices.length
        : total;

      return {
        ...buildPaginatedResponse(mappedInvoices, effectiveTotal, page, limit),
        offset,
      };
    });
  }

  /**
   * Retrieves single purchase invoice details by ID.
   */
  async getPurchaseInvoiceById(id: string, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const purchaseDetailSelect = {
        id: true,
        vendorInvoiceNumber: true,
        invoiceDate: true,
        dueDate: true,
        placeOfSupply: true,
        itcEligibility: true,
        notes: true,
        taxableAmount: true,
        cgstAmount: true,
        sgstAmount: true,
        igstAmount: true,
        roundOff: true,
        grandTotal: true,
        paidAmount: true,
        balanceAmount: true,
        party: {
          select: {
            id: true,
            name: true,
            nameGujarati: true,
            phone: true,
            email: true,
            gstin: true,
            gstType: true,
            stateCode: true,
            type: true,
            billingAddress: true,
            shippingAddress: true,
          },
        },
        items: {
          select: {
            id: true,
            itemId: true,
            hsnCode: true,
            quantity: true,
            unitPrice: true,
            taxRate: true,
            taxableAmount: true,
            cgstAmount: true,
            sgstAmount: true,
            igstAmount: true,
            totalAmount: true,
            item: {
              select: {
                id: true,
                name: true,
                nameGujarati: true,
                sku: true,
                hsnCode: true,
                primaryUom: { select: { symbol: true, name: true } },
              },
            },
          },
        },
        returns: {
          select: {
            id: true,
            returnNumber: true,
            returnDate: true,
            grandTotal: true,
            items: {
              select: {
                id: true,
                itemId: true,
                quantity: true,
                totalAmount: true,
                item: { select: { id: true, name: true } },
              },
            },
          },
        },
      };

      let invoice: any;
      try {
        invoice = await tx.purchaseInvoice.findFirst({
          where: {
            id,
            companyId: tenant.companyId,
          },
          select: purchaseDetailSelect,
        });
      } catch (findErr: any) {
        if (findErr?.message && (findErr.message.includes("round_off") || findErr.message.includes("column"))) {
          await this.ensurePurchaseInvoiceColumns(tx);
          invoice = await tx.purchaseInvoice.findFirst({
            where: {
              id,
              companyId: tenant.companyId,
            },
            select: purchaseDetailSelect,
          });
        } else {
          throw findErr;
        }
      }

      if (!invoice) {
        // Fallback 1: search by vendorInvoiceNumber directly
        invoice = await tx.purchaseInvoice.findFirst({
          where: {
            vendorInvoiceNumber: id,
            companyId: tenant.companyId,
          },
          select: purchaseDetailSelect,
        });
      }

      if (!invoice) {
        // Fallback 2: check if id is a voucher ID, voucherNumber or referenceNo
        const voucher = await tx.voucher.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [
              { id },
              { voucherNumber: id },
              { referenceNo: id },
              { sourceEntityId: id },
            ],
          },
          select: {
            sourceDocument: true,
            sourceEntityId: true,
            referenceNo: true,
            allocations: { select: { purchaseInvoiceId: true } },
          },
        });

        if (voucher) {
          if (voucher.sourceDocument === "PURCHASE_INVOICE" && voucher.sourceEntityId) {
            invoice = await tx.purchaseInvoice.findFirst({
              where: { id: voucher.sourceEntityId, companyId: tenant.companyId },
              select: purchaseDetailSelect,
            });
          }
          if (!invoice && voucher.referenceNo) {
            invoice = await tx.purchaseInvoice.findFirst({
              where: { vendorInvoiceNumber: voucher.referenceNo, companyId: tenant.companyId },
              select: purchaseDetailSelect,
            });
          }
          if (!invoice && voucher.allocations && voucher.allocations.length > 0) {
            const alloc = voucher.allocations.find((a: any) => a.purchaseInvoiceId);
            if (alloc?.purchaseInvoiceId) {
              invoice = await tx.purchaseInvoice.findFirst({
                where: { id: alloc.purchaseInvoiceId, companyId: tenant.companyId },
                select: purchaseDetailSelect,
              });
            }
          }
        }
      }

      if (!invoice) {
        const voucher = await tx.voucher.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [
              { id },
              { sourceEntityId: id },
            ],
          },
          include: {
            journalEntries: {
              include: { account: true },
            },
          },
        });
        if (voucher) {
          const stockTxs = await tx.stockTransaction.findMany({
            where: {
              companyId: tenant.companyId,
              referenceDocId: id,
            },
            include: { item: true },
          });
          const branch = await tx.branch.findFirst({
            where: { companyId: tenant.companyId },
          });
          const vendorName = voucher.narration?.replace(/^Purchase from\s+/i, "")?.replace(/\s*\(Invoice:.*?\)$/i, "") || "Supplier";
          return {
            id,
            companyId: tenant.companyId,
            vendorInvoiceNumber: voucher.referenceNo || voucher.voucherNumber,
            invoiceDate: voucher.voucherDate.toISOString(),
            placeOfSupply: "24",
            itcEligibility: "INPUTS",
            taxableAmount: Number(voucher.totalAmount),
            cgstAmount: 0,
            sgstAmount: 0,
            igstAmount: 0,
            roundOff: 0,
            grandTotal: Number(voucher.totalAmount),
            paidAmount: Number(voucher.totalAmount),
            balanceAmount: 0,
            party: {
              id: "historical-party",
              name: vendorName,
              stateCode: "24",
            },
            branch,
            items: stockTxs.map((st) => ({
              id: st.id,
              invoiceId: id,
              itemId: st.itemId,
              hsnCode: st.item?.hsnCode || "9999",
              quantity: Math.abs(Number(st.quantity)),
              unitPrice: Number(st.valuationRate),
              taxableAmount: Number(st.totalValuation),
              totalAmount: Number(st.totalValuation),
              taxRate: 0,
              item: st.item,
            })),
            returns: [],
          };
        }
        throw new NotFoundException(`Purchase invoice with ID ${id} not found.`);
      }

      if (invoice) {
        // Self-heal: ensure paidAmount and balanceAmount reflect any recorded payment allocations
        const allocations = await tx.paymentAllocation.findMany({
          where: {
            purchaseInvoiceId: invoice.id,
            voucher: { isCancelled: false },
          },
        });
        const sumAllocated = allocations.reduce(
          (sum: number, a: any) => sum + Number(a.allocatedAmount || 0) + Number(a.cashDiscount || 0),
          0,
        );
        const dbPaid = Number(invoice.paidAmount || 0);
        const effectivePaid = Math.max(dbPaid, sumAllocated);
        const effectiveBalance = Math.max(0, Number(invoice.grandTotal || 0) - effectivePaid);

        if (dbPaid < effectivePaid || Number(invoice.balanceAmount || 0) !== effectiveBalance) {
          await tx.purchaseInvoice.update({
            where: { id: invoice.id },
            data: {
              paidAmount: effectivePaid.toFixed(2),
              balanceAmount: effectiveBalance.toFixed(2),
            },
          });
          (invoice as any).paidAmount = effectivePaid;
          (invoice as any).balanceAmount = effectiveBalance;
        }
      }

      return mapPurchaseInvoiceDetail(invoice);
    });
  }

  /**
   * Creates a purchase return / debit note against an eligible supplier invoice.
   * Atomically:
   * 1. Validates invoice existence and tenant authorization.
   * 2. Acquires transactional advisory lock to prevent concurrent over-returns.
   * 3. Validates financial year is open (not locked).
   * 4. Validates line items and verifies return quantity <= remaining returnable quantity.
   * 5. Creates PurchaseReturn and PurchaseReturnItem records.
   * 6. Posts outward stock transaction (PURCHASE_RETURN) to stock ledger.
   * 7. Creates balanced double-entry Debit Note voucher (DEBIT_NOTE):
   *    Dr: Supplier Account (gross return)
   *    Cr: General Purchases Account (taxable)
   *    Cr: Input CGST/SGST/IGST Accounts (tax reversal)
   * 8. Reconciles purchase invoice balanceAmount.
   * 9. Records audit trail.
   */
  async createPurchaseReturn(
    purchaseId: string,
    dto: CreatePurchaseReturnDto,
    tenant: TenantContext,
  ): Promise<any> {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException(
        "Purchase return must contain at least one line item.",
      );
    }

    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      // 1. Transactional advisory lock on this specific purchase invoice and company return sequence
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`purchase_return_${purchaseId}`})::bigint)
      `;
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`purchase_return_seq_${tenant.companyId}`})::bigint)
      `;

      // 2. Fetch purchase invoice and company
      const [company, invoice] = await Promise.all([
        tx.company.findUnique({
          where: { id: tenant.companyId },
          select: { id: true, stateCode: true, legalName: true },
        }),
        tx.purchaseInvoice.findFirst({
          where: { id: purchaseId, companyId: tenant.companyId },
          include: {
            items: {
              include: { item: true },
            },
            party: {
              include: { ledgerAccount: true },
            },
            branch: true,
            financialYear: true,
            returns: {
              include: { items: true },
            },
          },
        }),
      ]);

      if (!company) {
        throw new NotFoundException("Company context not found.");
      }
      if (!invoice) {
        throw new NotFoundException(
          `Purchase invoice with ID ${purchaseId} not found.`,
        );
      }

      const returnDate = dto.returnDate ? new Date(dto.returnDate) : new Date();

      // 3. Financial Year validation against active FY
      const fy =
        (tenant.financialYearId
          ? await tx.financialYear.findFirst({
              where: { id: tenant.financialYearId, companyId: tenant.companyId },
            })
          : null) ||
        (await tx.financialYear.findFirst({
          where: { companyId: tenant.companyId, isCurrent: true },
        })) ||
        invoice.financialYear;

      if (!fy) {
        throw new BadRequestException(
          "No active financial year found for this return date.",
        );
      }
      const retPeriodCheck = validatePeriodAccess(returnDate, tenant.companyId, fy);
      if (!retPeriodCheck.isAllowed) {
        throw new BadRequestException({
          statusCode: 400,
          error: retPeriodCheck.errorCode,
          message: retPeriodCheck.reason,
          messageGujarati: `પસંદ કરેલ તારીખ વર્તમાન નાણાકીય વર્ષ (${fy.name}) ની બહાર છે. જૂના વર્ષની એન્ટ્રી કરવા માટે કૃપા કરીને ઉપરથી FY બદલો.`,
        });
      }

      // 4. Calculate previously returned quantities per line item
      const returnedQtyMap = new Map<string, Decimal>();
      for (const ret of invoice.returns) {
        for (const itm of ret.items) {
          const prev = returnedQtyMap.get(itm.purchaseItemId) || new Decimal(0);
          returnedQtyMap.set(
            itm.purchaseItemId,
            prev.plus(toDecimal(itm.quantity)),
          );
        }
      }

      // 5. Reverse the tax stored on the original bill, in the same SGST or UTGST ledger.
      let sumTaxable = new Decimal(0);
      let sumCgst = new Decimal(0);
      let sumSgst = new Decimal(0);
      let sumUtgst = new Decimal(0);
      let sumIgst = new Decimal(0);

      const returnItemsData: Array<{
        purchaseItemId: string;
        itemId: string;
        quantity: Decimal;
        unitPrice: Decimal;
        taxableAmount: Decimal;
        taxRate: Decimal;
        cgstAmount: Decimal;
        sgstAmount: Decimal;
        utgstAmount: Decimal;
        igstAmount: Decimal;
        totalAmount: Decimal;
      }> = [];

      for (const line of dto.items) {
        const qty = toDecimal(line.quantity);
        if (qty.lte(0)) {
          throw new BadRequestException(
            "Return quantity must be strictly greater than 0.",
          );
        }

        const origLine = invoice.items.find(
          (i) => i.id === line.purchaseItemId,
        );
        if (!origLine) {
          throw new BadRequestException(
            `Purchase line item ${line.purchaseItemId} not found in this invoice.`,
          );
        }

        const alreadyReturned =
          returnedQtyMap.get(origLine.id) || new Decimal(0);
        const originalQty = toDecimal(origLine.quantity);
        const availableQty = originalQty.minus(alreadyReturned);

        if (availableQty.lte(0)) {
          throw new BadRequestException(
            `Item ${origLine.item.name} has already been fully returned.`,
          );
        }

        if (qty.gt(availableQty)) {
          throw new BadRequestException(
            `Return quantity ${qty.toFixed(2)} exceeds remaining returnable quantity ${availableQty.toFixed(2)} for item ${origLine.item.name}.`,
          );
        }

        // Update running tracker in case DTO has duplicate lines for same item
        returnedQtyMap.set(origLine.id, alreadyReturned.plus(qty));

        const unitPrice = toDecimal(origLine.unitPrice);
        const taxable = qty.times(unitPrice).toDecimalPlaces(2);
        const taxRate = toDecimal(origLine.taxRate);
        const ratio = qty.dividedBy(originalQty);
        const portion = (amount: Decimal | string | number) =>
          toDecimal(amount).times(ratio).toDecimalPlaces(2);
        const cgst = portion(origLine.cgstAmount);
        const sgst = portion(origLine.sgstAmount);
        const utgst = portion(origLine.utgstAmount ?? 0);
        const igst = portion(origLine.igstAmount);
        const totalAmount = taxable.plus(cgst).plus(sgst).plus(utgst).plus(igst);

        sumTaxable = sumTaxable.plus(taxable);
        sumCgst = sumCgst.plus(cgst);
        sumSgst = sumSgst.plus(sgst);
        sumUtgst = sumUtgst.plus(utgst);
        sumIgst = sumIgst.plus(igst);

        returnItemsData.push({
          purchaseItemId: origLine.id,
          itemId: origLine.itemId,
          quantity: qty,
          unitPrice,
          taxableAmount: taxable,
          taxRate,
          cgstAmount: cgst,
          sgstAmount: sgst,
          utgstAmount: utgst,
          igstAmount: igst,
          totalAmount,
        });
      }

      const grandTotal = sumTaxable.plus(sumCgst).plus(sumSgst).plus(sumUtgst).plus(sumIgst);

      // 6. Resolve Warehouse
      let warehouseId = dto.warehouseId;
      if (!warehouseId) {
        const origStockTx = await tx.stockTransaction.findFirst({
          where: {
            referenceDocType: "PURCHASE_INVOICE",
            referenceDocId: invoice.id,
          },
        });
        if (origStockTx) {
          warehouseId = origStockTx.warehouseId;
        } else {
          const defaultWh = await tx.warehouse.findFirst({
            where: { companyId: tenant.companyId, isDefault: true },
          });
          warehouseId =
            defaultWh?.id ||
            (
              await tx.warehouse.findFirst({
                where: { companyId: tenant.companyId },
              })
            )?.id;

          if (!warehouseId) {
            const resolvedBranchId = invoice.branchId || tenant.branchId;
            if (resolvedBranchId) {
              const newWh = await tx.warehouse.create({
                data: {
                  organizationId: tenant.organizationId,
                  companyId: tenant.companyId,
                  branchId: resolvedBranchId,
                  name: "Main Warehouse",
                  isDefault: true,
                },
              });
              warehouseId = newWh.id;
            }
          }
        }
      }

      // 7. Generate guaranteed-unique Return Number (Debit Note number)
      const existingReturns = await tx.purchaseReturn.findMany({
        where: { companyId: tenant.companyId },
        select: { returnNumber: true },
      });
      const existingSet = new Set(
        existingReturns
          .map((r) => r.returnNumber?.trim().toUpperCase())
          .filter(Boolean) as string[],
      );

      const year = returnDate.getFullYear();
      const defaultPrefix = `DN-${year}-`;

      let maxSeq = 0;
      for (const r of existingReturns) {
        if (!r.returnNumber) continue;
        const raw = r.returnNumber.trim();
        if (raw.startsWith(defaultPrefix)) {
          const num = parseInt(raw.slice(defaultPrefix.length), 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        } else {
          const match = raw.match(/(\d+)$/);
          if (match) {
            const num = parseInt(match[1], 10);
            if (!isNaN(num) && num > maxSeq) {
              maxSeq = num;
            }
          }
        }
      }

      let returnNumber = dto.returnNumber?.trim();
      if (returnNumber) {
        if (existingSet.has(returnNumber.toUpperCase())) {
          let nextSeq = Math.max(maxSeq + 1, existingReturns.length + 1);
          let generated = `${defaultPrefix}${String(nextSeq).padStart(4, "0")}`;
          while (existingSet.has(generated.toUpperCase())) {
            nextSeq++;
            generated = `${defaultPrefix}${String(nextSeq).padStart(4, "0")}`;
          }
          returnNumber = generated;
        }
      } else {
        let nextSeq = Math.max(maxSeq + 1, existingReturns.length + 1);
        let generated = `${defaultPrefix}${String(nextSeq).padStart(4, "0")}`;
        while (existingSet.has(generated.toUpperCase())) {
          nextSeq++;
          generated = `${defaultPrefix}${String(nextSeq).padStart(4, "0")}`;
        }
        returnNumber = generated;
      }

      const rawRequestedPaid = Number(
        (dto as any).amountReceived ?? (dto as any).paidAmount ?? 0,
      );
      const paidAmt = toDecimal(
        Math.min(
          grandTotal.toNumber(),
          Math.max(0, Number.isFinite(rawRequestedPaid) ? rawRequestedPaid : 0),
        ),
      );
      const balanceAmt = grandTotal.minus(paidAmt);

      // 8. Create PurchaseReturn and PurchaseReturnItem records
      const purchaseReturn = await tx.purchaseReturn.create({
        data: {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          branchId: invoice.branchId,
          financialYearId: fy.id,
          purchaseInvoiceId: invoice.id,
          partyId: invoice.partyId,
          returnNumber,
          returnDate,
          reason: dto.reason || "Goods returned to supplier",
          reasonGujarati: dto.reasonGujarati || "માલ સપ્લાયરને પરત કર્યો",
          taxableAmount: sumTaxable.toFixed(2),
          cgstAmount: sumCgst.toFixed(2),
          sgstAmount: sumSgst.toFixed(2),
          utgstAmount: sumUtgst.toFixed(2),
          igstAmount: sumIgst.toFixed(2),
          grandTotal: grandTotal.toFixed(2),
          paidAmount: paidAmt.toFixed(2),
          balanceAmount: balanceAmt.toFixed(2),
          paymentMode: paidAmt.gt(0) ? String((dto as any).paymentMode || "CASH") : null,
          items: {
            create: returnItemsData.map((item) => ({
              purchaseItemId: item.purchaseItemId,
              itemId: item.itemId,
              quantity: item.quantity.toFixed(4),
              unitPrice: item.unitPrice.toFixed(4),
              taxableAmount: item.taxableAmount.toFixed(2),
              taxRate: item.taxRate.toFixed(2),
              cgstAmount: item.cgstAmount.toFixed(2),
              sgstAmount: item.sgstAmount.toFixed(2),
              utgstAmount: item.utgstAmount.toFixed(2),
              igstAmount: item.igstAmount.toFixed(2),
              totalAmount: item.totalAmount.toFixed(2),
            })),
          },
        },
        include: {
          items: {
            include: { item: true, purchaseItem: true },
          },
          party: true,
          purchaseInvoice: true,
        },
      });

      // 9. Stock-out movements (PURCHASE_RETURN)
      for (const line of returnItemsData) {
        await tx.stockTransaction.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            warehouseId,
            itemId: line.itemId,
            transactionType: StockTransactionType.PURCHASE_RETURN,
            transactionDate: returnDate,
            quantity: line.quantity.negated().toFixed(4), // Negative for outward deduction
            valuationRate: line.unitPrice.toFixed(4),
            totalValuation: line.taxableAmount.toFixed(2),
            referenceDocType: "PURCHASE_RETURN",
            referenceDocId: purchaseReturn.id,
          },
        });
      }

      // 10. Debit Note Voucher Posting
      // Dr: Supplier Account (Creditor) for grandTotal
      // Cr: General Purchases Account for sumTaxable
      // Cr: Input CGST for sumCgst
      // Cr: Input SGST for sumSgst
      // Cr: Input IGST for sumIgst
      const purchaseAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Purchase", mode: "insensitive" } },
            { code: "5010" },
          ],
        },
      });

      const itcCgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input CGST", mode: "insensitive" } },
            { code: "1110" },
          ],
        },
      });

      const itcSgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input SGST", mode: "insensitive" } },
            { code: "1120" },
          ],
        },
      });

      const itcIgstAccount = await tx.ledgerAccount.findFirst({
        where: {
          companyId: tenant.companyId,
          OR: [
            { name: { contains: "Input IGST", mode: "insensitive" } },
            { code: "1130" },
          ],
        },
      });

      let supplierAccount = invoice.party.ledgerAccount;
      if (!supplierAccount) {
        supplierAccount = await tx.ledgerAccount.findFirst({
          where: {
            companyId: tenant.companyId,
            OR: [{ partyId: invoice.party.id }, { name: invoice.party.name }],
          },
        });
      }

      if (purchaseAccount && supplierAccount) {
        // Concurrency lock for debit note voucher sequence in this company & FY
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${`seq_${tenant.companyId}_${fy.id}_voucher_DEBIT_NOTE`})::bigint)
        `;

        const existingDebitNoteVouchers = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: VoucherType.DEBIT_NOTE,
          },
          select: { voucherNumber: true },
        });

        const existingVoucherSet = new Set(
          existingDebitNoteVouchers
            .map((v) => v.voucherNumber?.trim().toUpperCase())
            .filter(Boolean) as string[],
        );

        const vYear = returnDate.getFullYear();
        const vPrefix = `V-DN-${vYear}-`;

        let maxVSeq = 0;
        for (const v of existingDebitNoteVouchers) {
          if (!v.voucherNumber) continue;
          const raw = v.voucherNumber.trim();
          if (raw.toUpperCase().startsWith(vPrefix.toUpperCase())) {
            const num = parseInt(raw.slice(vPrefix.length), 10);
            if (!isNaN(num) && num > maxVSeq) {
              maxVSeq = num;
            }
          } else {
            const match = raw.match(/(\d+)$/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (!isNaN(num) && num > maxVSeq) {
                maxVSeq = num;
              }
            }
          }
        }

        let nextVSeq = Math.max(maxVSeq + 1, existingDebitNoteVouchers.length + 1);
        let voucherNumber = `${vPrefix}${String(nextVSeq).padStart(4, "0")}`;
        while (existingVoucherSet.has(voucherNumber.toUpperCase())) {
          nextVSeq++;
          voucherNumber = `${vPrefix}${String(nextVSeq).padStart(4, "0")}`;
        }

        const journalLines: Array<{
          accountId: string;
          debitAmount: Decimal;
          creditAmount: Decimal;
          lineNarration: string;
          sequenceOrder: number;
        }> = [];

        let seq = 1;
        // Dr: Supplier Account (reducing accounts payable liability)
        journalLines.push({
          accountId: supplierAccount.id,
          debitAmount: grandTotal,
          creditAmount: new Decimal(0),
          lineNarration: `Debit Note against bill ${invoice.vendorInvoiceNumber} (${invoice.party.name})`,
          sequenceOrder: seq++,
        });

        // Cr: Purchases (reversing purchase expense)
        journalLines.push({
          accountId: purchaseAccount.id,
          debitAmount: new Decimal(0),
          creditAmount: sumTaxable,
          lineNarration: `Purchase return against bill ${invoice.vendorInvoiceNumber}`,
          sequenceOrder: seq++,
        });

        // Cr: Input CGST Reversal
        if (sumCgst.gt(0)) {
          const acc =
            itcCgstAccount ||
            (await tx.ledgerAccount.findFirst({
              where: {
                companyId: tenant.companyId,
                OR: [
                  { name: { contains: "Input CGST", mode: "insensitive" } },
                  { code: "1110" },
                ],
              },
            }));
          if (acc) {
            journalLines.push({
              accountId: acc.id,
              debitAmount: new Decimal(0),
              creditAmount: sumCgst,
              lineNarration: `ITC CGST Reversal on return ${returnNumber}`,
              sequenceOrder: seq++,
            });
          }
        }

        // Cr: Input SGST Reversal
        if (sumSgst.gt(0)) {
          const acc =
            itcSgstAccount ||
            (await tx.ledgerAccount.findFirst({
              where: {
                companyId: tenant.companyId,
                OR: [
                  { name: { contains: "Input SGST", mode: "insensitive" } },
                  { code: "1120" },
                ],
              },
            }));
          if (acc) {
            journalLines.push({
              accountId: acc.id,
              debitAmount: new Decimal(0),
              creditAmount: sumSgst,
              lineNarration: `ITC SGST Reversal on return ${returnNumber}`,
              sequenceOrder: seq++,
            });
          }
        }

        if (sumUtgst.gt(0)) {
          let utgstAccount = await tx.ledgerAccount.findFirst({
            where: {
              companyId: tenant.companyId,
              OR: [
                { name: { contains: "Input UTGST", mode: "insensitive" } },
                { code: "1140" },
              ],
            },
          });
          if (!utgstAccount) {
            const group = await tx.ledgerGroup.findFirst({
              where: { companyId: tenant.companyId, name: { contains: "Duties & Taxes", mode: "insensitive" } },
            });
            if (!group) {
              throw new BadRequestException("Duties & Taxes ledger group is required to reverse Input UTGST.");
            }
            utgstAccount = await tx.ledgerAccount.create({
              data: {
                organizationId: tenant.organizationId,
                companyId: tenant.companyId,
                groupId: group.id,
                name: "Input UTGST (ITC)",
                code: "1140",
                isTaxLedger: true,
                openingType: "DR",
              },
            });
          }
          journalLines.push({
            accountId: utgstAccount.id,
            debitAmount: new Decimal(0),
            creditAmount: sumUtgst,
            lineNarration: `ITC UTGST Reversal on return ${returnNumber}`,
            sequenceOrder: seq++,
          });
        }

        // Cr: Input IGST Reversal
        if (sumIgst.gt(0)) {
          const acc =
            itcIgstAccount ||
            (await tx.ledgerAccount.findFirst({
              where: {
                companyId: tenant.companyId,
                OR: [
                  { name: { contains: "Input IGST", mode: "insensitive" } },
                  { code: "1130" },
                ],
              },
            }));
          if (acc) {
            journalLines.push({
              accountId: acc.id,
              debitAmount: new Decimal(0),
              creditAmount: sumIgst,
              lineNarration: `ITC IGST Reversal on return ${returnNumber}`,
              sequenceOrder: seq++,
            });
          }
        }

        await tx.voucher.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            financialYearId: fy.id,
            voucherType: VoucherType.DEBIT_NOTE,
            voucherNumber,
            voucherDate: returnDate,
            referenceNo: returnNumber,
            narration: `Debit note ${returnNumber} for return against bill ${invoice.vendorInvoiceNumber}`,
            narrationGujarati: `ડેબિટ નોટ ${returnNumber} - બિલ ${invoice.vendorInvoiceNumber} સામે ખરીદી પરત`,
            totalAmount: grandTotal.toFixed(2),
            isAutoGenerated: true,
            sourceDocument: "PURCHASE_RETURN",
            sourceEntityId: purchaseReturn.id,
            journalEntries: {
              create: journalLines.map((jl) => ({
                accountId: jl.accountId,
                debitAmount: jl.debitAmount.toFixed(2),
                creditAmount: jl.creditAmount.toFixed(2),
                lineNarration: jl.lineNarration,
                sequenceOrder: jl.sequenceOrder,
              })),
            },
          },
        });

        // Update Account Balances
        for (const jl of journalLines) {
          const acc = await tx.ledgerAccount.findUnique({
            where: { id: jl.accountId },
            include: { group: true },
          });
          if (acc) {
            const newBal = applyTransactionToBalance(
              acc.group.nature as any,
              acc.currentBalance.toString(),
              jl.debitAmount,
              jl.creditAmount,
            );
            await tx.ledgerAccount.update({
              where: { id: acc.id },
              data: { currentBalance: newBal.toNumber() },
            });
          }
        }
      }

      // 11. Reconcile Purchase Invoice Balance.
      // Only the un-refunded credit (balanceAmt = grandTotal - paidAmt) reduces the payable invoice balance.
      const currentBalance = toDecimal(invoice.balanceAmount);
      const newBalance = currentBalance.minus(balanceAmt);

      await tx.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          balanceAmount: newBalance.toFixed(2),
        },
      });

      // 11b. If supplier refunded partial/full cash or bank amount at return time, post Receipt Voucher
      if (paidAmt.gt(0)) {
        const payMode = String((dto as any).paymentMode || "CASH").toUpperCase();
        const refundDepositAccount = await this.resolveCreditAccount(
          tx,
          tenant,
          payMode,
          (dto as any).paidFromAccountId,
        );
        const partySupplierAcc = await tx.ledgerAccount.findFirst({
          where: { partyId: invoice.partyId, companyId: tenant.companyId },
        });
        if (refundDepositAccount && partySupplierAcc) {
          const recVoucher = await tx.voucher.create({
            data: {
              organizationId: tenant.organizationId,
              companyId: tenant.companyId,
              financialYearId: fy.id,
              voucherType: VoucherType.RECEIPT,
              voucherNumber: `REC/${returnNumber}/${Date.now().toString(36).toUpperCase()}`,
              voucherDate: returnDate,
              referenceNo: returnNumber,
              narration: `Refund received against Purchase Return #${returnNumber} from ${invoice.party.name}${refundDepositAccount.isBankLedger ? ` (Bank: ${refundDepositAccount.name})` : ""}`,
              narrationGujarati: `ખરીદી પરત #${returnNumber} સામે મળેલ રકમ - ${invoice.party.nameGujarati || invoice.party.name}`,
              totalAmount: paidAmt.toFixed(2),
              paymentMode: payMode,
              isAutoGenerated: true,
              isCancelled: false,
              sourceDocument: "PURCHASE_RETURN",
              sourceEntityId: purchaseReturn.id,
            },
          });
          const recLines = [
            {
              accountId: refundDepositAccount.id,
              debitAmount: paidAmt.toFixed(2),
              creditAmount: "0.00",
              lineNarration: `Refund received for #${returnNumber}`,
              sequenceOrder: 1,
            },
            {
              accountId: partySupplierAcc.id,
              debitAmount: "0.00",
              creditAmount: paidAmt.toFixed(2),
              lineNarration: `Refund settlement against #${returnNumber}`,
              sequenceOrder: 2,
            },
          ];
          for (const rl of recLines) {
            await tx.journalEntry.create({
              data: { voucherId: recVoucher.id, ...rl },
            });
            const acc = await tx.ledgerAccount.findUnique({
              where: { id: rl.accountId },
              include: { group: true },
            });
            if (acc) {
              const newBal = applyTransactionToBalance(
                acc.group.nature as any,
                acc.currentBalance.toString(),
                rl.debitAmount,
                rl.creditAmount,
              );
              await tx.ledgerAccount.update({
                where: { id: acc.id },
                data: { currentBalance: newBal.toNumber() },
              });
            }
          }
        }
      }

      // 12. Audit Log
      await this.audit.record({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        userId: tenant.userId || "",
        action: "CREATE_PURCHASE_RETURN",
        entityName: "PurchaseReturn",
        entityId: purchaseReturn.id,
        newState: {
          returnNumber,
          purchaseInvoiceId: invoice.id,
          vendorInvoiceNumber: invoice.vendorInvoiceNumber,
          partyId: invoice.partyId,
          partyName: invoice.party.name,
          grandTotal: grandTotal.toFixed(2),
          itemsCount: returnItemsData.length,
        },
      });

      return purchaseReturn;
    });
  }

  /**
   * Retrieves purchase returns for a specific purchase invoice.
   */
  async getPurchaseReturnsForInvoice(
    purchaseId: string,
    tenant: TenantContext,
  ) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const invoice = await tx.purchaseInvoice.findFirst({
        where: {
          id: purchaseId,
          companyId: tenant.companyId,
        },
      });

      if (!invoice) {
        throw new NotFoundException(
          `Purchase invoice with ID ${purchaseId} not found.`,
        );
      }

      return tx.purchaseReturn.findMany({
        where: {
          purchaseInvoiceId: purchaseId,
          companyId: tenant.companyId,
        },
        include: {
          party: true,
          items: {
            include: {
              item: true,
              purchaseItem: true,
            },
          },
        },
        orderBy: [{ returnDate: "desc" }, { createdAt: "desc" }],
      });
    });
  }

  /**
   * Retrieves all purchase returns across the company with filtering and pagination.
   */
  async getPurchaseReturns(
    dto: QueryPurchaseReturnsDto,
    tenant: TenantContext,
  ) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const where: any = {
        companyId: tenant.companyId,
      };

      if (dto.partyId) {
        const rawPartyId =
          typeof dto.partyId === "string"
            ? dto.partyId.trim()
            : String(dto.partyId || "").trim();
        const uuidRegex =
          /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

        if (
          !rawPartyId ||
          rawPartyId === "null" ||
          rawPartyId === "undefined" ||
          !uuidRegex.test(rawPartyId)
        ) {
          return {
            items: [],
            data: [],
            total: 0,
            page: 1,
            limit: dto.limit ? Number(dto.limit) : 50,
            totalPages: 0,
          };
        }

        const partyExists = await tx.party.findFirst({
          where: {
            id: rawPartyId,
            companyId: tenant.companyId,
          },
          select: { id: true },
        });

        if (!partyExists) {
          return {
            items: [],
            data: [],
            total: 0,
            page: 1,
            limit: dto.limit ? Number(dto.limit) : 50,
            totalPages: 0,
          };
        }

        where.partyId = rawPartyId;
      }
      if (dto.purchaseInvoiceId) {
        where.purchaseInvoiceId = dto.purchaseInvoiceId;
      }
      if (dto.search && dto.search.trim() !== "") {
        const q = dto.search.trim();
        where.OR = [
          { returnNumber: { contains: q, mode: "insensitive" } },
          { party: { name: { contains: q, mode: "insensitive" } } },
          {
            purchaseInvoice: {
              vendorInvoiceNumber: { contains: q, mode: "insensitive" },
            },
          },
        ];
      }
      if (dto.startDate || dto.endDate) {
        where.returnDate = {};
        if (dto.startDate) {
          where.returnDate.gte = new Date(dto.startDate);
        }
        if (dto.endDate) {
          where.returnDate.lte = new Date(dto.endDate);
        }
      }

      const [rows, total] = await Promise.all([
        tx.purchaseReturn.findMany({
          where,
          select: {
            id: true,
            returnNumber: true,
            returnDate: true,
            reason: true,
            taxableAmount: true,
            grandTotal: true,
            party: {
              select: {
                id: true,
                name: true,
                phone: true,
              },
            },
            purchaseInvoice: {
              select: {
                id: true,
                vendorInvoiceNumber: true,
              },
            },
          },
          orderBy: [{ returnDate: "desc" }, { createdAt: "desc" }],
          take: dto.limit ? Number(dto.limit) : 50,
          skip: dto.offset ? Number(dto.offset) : 0,
        }),
        tx.purchaseReturn.count({ where }),
      ]);

      const items = rows.map((r: any) => ({
        id: r.id,
        returnNumber: r.returnNumber,
        returnDate: r.returnDate,
        createdAt: r.createdAt,
        ...(r.reason ? { reason: r.reason } : {}),
        taxableAmount: Number(r.taxableAmount || 0),
        grandTotal: Number(r.grandTotal || 0),
        paidAmount: Number(r.paidAmount || 0),
        balanceAmount:
          r.balanceAmount !== undefined && r.balanceAmount !== null
            ? Number(r.balanceAmount)
            : Math.max(0, Number(r.grandTotal || 0) - Number(r.paidAmount || 0)),
        paymentMode: r.paymentMode || null,
        party: r.party
          ? {
              id: r.party.id,
              name: r.party.name,
              ...(r.party.phone ? { phone: r.party.phone } : {}),
            }
          : null,
        purchaseInvoice: r.purchaseInvoice ?? null,
      }));

      const limit = dto.limit ? Number(dto.limit) : 50;
      const offset = dto.offset ? Number(dto.offset) : 0;
      const page = Math.floor(offset / Math.max(1, limit)) + 1;

      return {
        ...buildPaginatedResponse(items, total, page, limit),
        offset,
      };
    });
  }

  /**
   * Retrieves single purchase return details by ID.
   */
  async getPurchaseReturnById(id: string, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const purchaseReturn = await tx.purchaseReturn.findFirst({
        where: {
          id,
          companyId: tenant.companyId,
        },
        select: {
          id: true,
          returnNumber: true,
          returnDate: true,
          reason: true,
          taxableAmount: true,
          cgstAmount: true,
          sgstAmount: true,
          igstAmount: true,
          grandTotal: true,
          paidAmount: true,
          balanceAmount: true,
          paymentMode: true,
          purchaseInvoiceId: true,
          party: {
            select: {
              id: true,
              name: true,
              nameGujarati: true,
              phone: true,
              email: true,
              gstin: true,
              gstType: true,
              stateCode: true,
              billingAddress: true,
            },
          },
          purchaseInvoice: {
            select: {
              id: true,
              vendorInvoiceNumber: true,
              invoiceDate: true,
              grandTotal: true,
              balanceAmount: true,
            },
          },
          items: {
            select: {
              id: true,
              itemId: true,
              purchaseItemId: true,
              quantity: true,
              unitPrice: true,
              taxRate: true,
              taxableAmount: true,
              cgstAmount: true,
              sgstAmount: true,
              igstAmount: true,
              totalAmount: true,
              item: {
                select: {
                  id: true,
                  name: true,
                  nameGujarati: true,
                  sku: true,
                  hsnCode: true,
                  primaryUom: { select: { symbol: true, name: true } },
                },
              },
            },
          },
        },
      });

      if (!purchaseReturn) {
        const voucher = await tx.voucher.findFirst({
          where: {
            companyId: tenant.companyId,
            sourceEntityId: id,
          },
        });
        if (voucher) {
          const stockTxs = await tx.stockTransaction.findMany({
            where: {
              companyId: tenant.companyId,
              referenceDocId: id,
            },
            include: { item: true },
          });
          const branch = await tx.branch.findFirst({
            where: { companyId: tenant.companyId },
          });
          const partyName = voucher.narration?.replace(/^Debit note\s+[^\s]+\s+for return against bill\s+/i, "") || "Supplier";
          return {
            id,
            companyId: tenant.companyId,
            purchaseInvoiceId: null as string | null,
            returnNumber: voucher.referenceNo || voucher.voucherNumber,
            returnDate: voucher.voucherDate.toISOString(),
            reason: voucher.narration || "Purchase Return",
            taxableAmount: Number(voucher.totalAmount),
            cgstAmount: 0,
            sgstAmount: 0,
            igstAmount: 0,
            grandTotal: Number(voucher.totalAmount),
            party: {
              id: "historical-party",
              name: partyName,
              stateCode: "24",
            },
            branch,
            items: stockTxs.map((st) => ({
              id: st.id,
              quantity: Math.abs(Number(st.quantity)),
              unitPrice: Number(st.valuationRate),
              taxableAmount: Number(st.totalValuation),
              totalAmount: Number(st.totalValuation),
              item: st.item,
            })),
          };
        }
        throw new NotFoundException(`Purchase return with ID ${id} not found.`);
      }

      return purchaseReturn;
    });
  }

  async deletePurchaseReturn(id: string, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const purchaseReturn = await tx.purchaseReturn.findFirst({
        where: {
          id,
          companyId: tenant.companyId,
        },
      });

      if (!purchaseReturn) {
        throw new NotFoundException(`Purchase return with ID ${id} not found.`);
      }

      // 1. Delete associated stock transactions
      await tx.stockTransaction.deleteMany({
        where: {
          companyId: tenant.companyId,
          referenceDocId: id,
        },
      });

      // 2. Revert account balances and delete associated vouchers
      const vouchers = await tx.voucher.findMany({
        where: {
          companyId: tenant.companyId,
          sourceEntityId: id,
        },
        include: { journalEntries: true },
      });

      for (const voucher of vouchers) {
        for (const entry of voucher.journalEntries) {
          const acc = await tx.ledgerAccount.findUnique({
            where: { id: entry.accountId },
            include: { group: true },
          });
          if (acc) {
            const reversedBalance = applyTransactionToBalance(
              acc.group.nature as any,
              acc.currentBalance.toString(),
              entry.creditAmount,
              entry.debitAmount,
            );
            await tx.ledgerAccount.update({
              where: { id: acc.id },
              data: { currentBalance: reversedBalance.toFixed(2) },
            });
          }
        }
      }

      if (vouchers.length > 0) {
        await tx.voucher.deleteMany({
          where: {
            companyId: tenant.companyId,
            sourceEntityId: id,
          },
        });
      }

      // 3. Restore purchase invoice balance if linked
      if (purchaseReturn.purchaseInvoiceId) {
        const inv = await tx.purchaseInvoice.findUnique({
          where: { id: purchaseReturn.purchaseInvoiceId },
        });
        if (inv) {
          const restoredBalance = toDecimal(inv.balanceAmount).plus(
            toDecimal(purchaseReturn.grandTotal),
          );
          await tx.purchaseInvoice.update({
            where: { id: inv.id },
            data: { balanceAmount: restoredBalance.toFixed(2) },
          });
        }
      }

      // 4. Delete return items
      await tx.purchaseReturnItem.deleteMany({
        where: { returnId: id },
      });

      // 5. Delete return document
      const deleted = await tx.purchaseReturn.delete({
        where: { id },
      });

      await this.audit.record({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        userId: tenant.userId || "",
        action: "DELETE_PURCHASE_RETURN",
        entityName: "PurchaseReturn",
        entityId: id,
        newState: {
          returnNumber: purchaseReturn.returnNumber,
          grandTotal: purchaseReturn.grandTotal?.toString(),
        },
      });

      return { success: true, message: "Purchase return deleted successfully", deleted };
    });
  }

  async updatePurchaseReturn(
    id: string,
    dto: CreatePurchaseReturnDto & { purchaseInvoiceId?: string; returnNumber?: string },
    tenant: TenantContext,
  ) {
    const existing = await this.getPurchaseReturnById(id, tenant);

    // 1. Delete previous return records, stock, and ledger atomically
    await this.deletePurchaseReturn(id, tenant);

    // 2. Re-create with the updated items and preserve returnNumber
    const purchaseId =
      dto.purchaseInvoiceId ||
      (existing as any).purchaseInvoiceId ||
      (existing as any).purchaseInvoice?.id ||
      "";
    return await this.createPurchaseReturn(
      purchaseId,
      {
        ...dto,
        returnNumber: dto.returnNumber || existing.returnNumber,
      },
      tenant,
    );
  }

  async recordPurchasePayment(
    purchaseId: string,
    dto: RecordPurchasePaymentDto,
    tenant: TenantContext,
    idempotencyKey?: string,
  ) {
    return this.recordSupplierPayment(
      {
        ...dto,
        allocations: [
          {
            purchaseInvoiceId: purchaseId,
            amount: dto.amount ?? 0,
            cashDiscount: dto.cashDiscount,
          },
        ],
      },
      tenant,
      idempotencyKey,
    );
  }

  async recordSupplierPayment(
    dto: RecordPurchasePaymentDto,
    tenant: TenantContext,
    idempotencyKey?: string,
  ) {
    const allocations = dto.allocations || [];
    if (allocations.length === 0) {
      throw new BadRequestException("Allocate the payment to at least one purchase bill.");
    }
    const seen = new Set<string>();
    for (const row of allocations) {
      if (!row.purchaseInvoiceId || seen.has(row.purchaseInvoiceId)) {
        throw new BadRequestException("Each purchase bill can appear once in a payment.");
      }
      seen.add(row.purchaseInvoiceId);
    }

    const replayKey = (idempotencyKey || dto.referenceNo || "").trim();
    try {
      const result: any = await this.prisma.executeInTenantContext(tenant, async (tx) => {
        if (replayKey) {
          const lockKey = `purchase_pay_key_${tenant.companyId}_${replayKey}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`;
          const existing = await tx.voucher.findFirst({
            where: {
              companyId: tenant.companyId,
              voucherType: VoucherType.PAYMENT,
              sourceDocument: "PURCHASE_PAYMENT",
              referenceNo: replayKey,
              isCancelled: false,
            },
            include: {
              allocations: true,
              journalEntries: true,
            },
          });
          if (existing) {
            return { replayed: true, voucher: existing, allocations: existing.allocations };
          }
        }

        const ids = [...seen].sort();
        for (const id of ids) {
          const lockKey = `purchase_pay_bill_${tenant.companyId}_${id}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`;
        }

        const bills = await tx.purchaseInvoice.findMany({
          where: { id: { in: ids }, companyId: tenant.companyId },
          include: { party: { include: { ledgerAccount: true } }, financialYear: true },
        });
        if (bills.length !== ids.length) {
          throw new NotFoundException("One or more purchase bills were not found for this company.");
        }

        const partyId = bills[0].partyId;
        if (bills.some((bill) => bill.partyId !== partyId)) {
          throw new BadRequestException("One payment can settle bills from only one supplier.");
        }
        if (bills[0].party.type === "CUSTOMER") {
          await tx.party.update({
            where: { id: partyId },
            data: { type: "BOTH" },
          });
        }

        const paymentDate = dto.paymentDate ? new Date(dto.paymentDate) : new Date();
        if (Number.isNaN(paymentDate.getTime())) {
          throw new BadRequestException("Payment date is invalid.");
        }
        let financialYear = await tx.financialYear.findFirst({
          where: {
            companyId: tenant.companyId,
            startDate: { lte: paymentDate },
            endDate: { gte: paymentDate },
          },
        });
        if (!financialYear) financialYear = bills[0].financialYear;
        const periodCheck = validatePeriodAccess(paymentDate, tenant.companyId, financialYear);
        if (!periodCheck.isAllowed) {
          throw new BadRequestException(periodCheck.reason);
        }

        const byId = new Map(bills.map((bill) => [bill.id, bill]));
        let cashTotal = new Decimal(0);
        let discountTotal = new Decimal(0);
        const settledRows: Array<{ bill: (typeof bills)[number]; cash: Decimal; discount: Decimal }> = [];
        for (const row of allocations) {
          const bill = byId.get(row.purchaseInvoiceId)!;
          const cash = toMoney(row.amount || 0);
          const discount = toMoney(row.cashDiscount || 0);
          if (cash.lessThanOrEqualTo(0)) {
            throw new BadRequestException("Payment amount must be greater than zero.");
          }
          if (discount.lessThan(0)) {
            throw new BadRequestException("Cash discount cannot be negative.");
          }
          const outstanding = toMoney(bill.balanceAmount);
          if (outstanding.lessThanOrEqualTo(0)) {
            throw new BadRequestException(
              `Bill ${bill.vendorInvoiceNumber} has no remaining payable. Supplier advances are not recorded on this screen.`,
            );
          }
          const settled = cash.plus(discount);
          if (settled.greaterThan(outstanding)) {
            throw new BadRequestException(
              `Settlement of ₹${settled.toFixed(2)} exceeds the remaining payable of ₹${outstanding.toFixed(2)} on ${bill.vendorInvoiceNumber}.`,
            );
          }
          cashTotal = cashTotal.plus(cash);
          discountTotal = discountTotal.plus(discount);
          settledRows.push({ bill, cash, discount });
        }
        if (dto.amount !== undefined && dto.amount !== null && String(dto.amount) !== "") {
          const declared = toMoney(dto.amount);
          if (!declared.equals(cashTotal)) {
            throw new BadRequestException("The payment amount must equal the sum of the bill allocations.");
          }
        }

        const mode = dto.paymentMode || PaymentMode.CASH;
        const creditAccount = await this.resolveCreditAccount(
          tx,
          tenant,
          mode as any,
          dto.paidFromAccountId,
        );
        if (!creditAccount) {
          throw new NotFoundException("Choose an active cash or bank account for this payment.");
        }

        let supplierAccount = bills[0].party.ledgerAccount;
        if (!supplierAccount) {
          supplierAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, partyId },
            include: { group: true },
          });
        }
        if (!supplierAccount) {
          throw new NotFoundException("The supplier ledger account was not found.");
        }

        let discountAccount: { id: string } | null = null;
        if (discountTotal.greaterThan(0)) {
          discountAccount = await tx.ledgerAccount.findFirst({
            where: { companyId: tenant.companyId, name: "Discount Received", isActive: true },
          });
          if (!discountAccount) {
            throw new BadRequestException("Discount Received ledger is required before a cash discount can be posted.");
          }
        }

        const supplierDebit = cashTotal.plus(discountTotal);
        const journalLines = [
          {
            accountId: supplierAccount.id,
            debitAmount: supplierDebit.toNumber(),
            creditAmount: 0,
            lineNarration: `Payment to ${bills[0].party.name}`,
          },
          {
            accountId: creditAccount.id,
            debitAmount: 0,
            creditAmount: cashTotal.toNumber(),
            lineNarration: `Paid from ${creditAccount.name}`,
          },
        ];
        if (discountAccount) {
          journalLines.push({
            accountId: discountAccount.id,
            debitAmount: 0,
            creditAmount: discountTotal.toNumber(),
            lineNarration: "Discount received on supplier payment",
          });
        }
        const validation = validateJournalLines(journalLines);
        if (!validation.isValid) {
          throw new BadRequestException(validation.errors.join("; "));
        }

        const voucherNumber = replayKey
          ? `PAY/${replayKey.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "REF"}`
          : `PAY-${Date.now().toString(36).toUpperCase()}`;

        for (const row of settledRows) {
          const nextPaid = toMoney(row.bill.paidAmount).plus(row.cash).plus(row.discount);
          const nextBalance = toMoney(row.bill.balanceAmount).minus(row.cash).minus(row.discount);
          await tx.purchaseInvoice.update({
            where: { id: row.bill.id },
            data: {
              paidAmount: nextPaid.toFixed(2),
              balanceAmount: nextBalance.toFixed(2),
            },
          });
        }

        const voucher = await tx.voucher.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            financialYearId: financialYear.id,
            voucherType: VoucherType.PAYMENT,
            voucherNumber,
            voucherDate: paymentDate,
            referenceNo: replayKey || dto.referenceNo || null,
            narration: `${dto.notes || `Payment to ${bills[0].party.name}`}${creditAccount.isBankLedger && !(dto.notes || "").toLowerCase().includes(creditAccount.name.toLowerCase()) ? ` (Bank: ${creditAccount.name})` : ""}`,
            narrationGujarati: `ચુકવણી - ${bills[0].party.nameGujarati || bills[0].party.name}`,
            totalAmount: supplierDebit.toFixed(2),
            isAutoGenerated: true,
            sourceDocument: "PURCHASE_PAYMENT",
            sourceEntityId: partyId,
            journalEntries: {
              create: journalLines.map((line, index) => ({
                accountId: line.accountId,
                debitAmount: line.debitAmount,
                creditAmount: line.creditAmount,
                lineNarration: line.lineNarration,
                sequenceOrder: index + 1,
              })),
            },
          },
          include: { journalEntries: true },
        });

        for (const line of journalLines) {
          const account = await tx.ledgerAccount.findUnique({
            where: { id: line.accountId },
            include: { group: true },
          });
          if (!account) continue;
          const nextBalance = applyTransactionToBalance(
            account.group.nature as any,
            account.currentBalance.toString(),
            toMoney(line.debitAmount),
            toMoney(line.creditAmount),
          );
          await tx.ledgerAccount.update({
            where: { id: account.id },
            data: { currentBalance: nextBalance.toFixed(2) },
          });
        }

        const createdAllocations = [];
        for (const row of settledRows) {
          createdAllocations.push(
            await tx.paymentAllocation.create({
              data: {
                voucherId: voucher.id,
                purchaseInvoiceId: row.bill.id,
                allocatedAmount: row.cash.toFixed(2),
                cashDiscount: row.discount.toFixed(2),
                allocationDate: paymentDate,
              },
            }),
          );
        }

        await this.audit.record(
          {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            userId: tenant.userId || "00000000-0000-0000-0000-000000000000",
            action: "POST_PURCHASE_PAYMENT",
            entityName: "Voucher",
            entityId: voucher.id,
            newState: {
              voucherNumber: voucher.voucherNumber,
              supplier: bills[0].party.name,
              cashPaid: cashTotal.toFixed(2),
              discount: discountTotal.toFixed(2),
              billIds: ids,
            },
          },
          tx,
        );

        const updatedBills = await tx.purchaseInvoice.findMany({
          where: { id: { in: ids }, companyId: tenant.companyId },
          select: {
            id: true,
            vendorInvoiceNumber: true,
            grandTotal: true,
            paidAmount: true,
            balanceAmount: true,
          },
        });
        return {
          replayed: false,
          voucher,
          allocations: createdAllocations,
          bills: updatedBills,
          supplierName: bills[0]?.party?.name || "Supplier",
        };
      });

      // Post-commit notification dispatch
      if (!result.replayed && result.voucher) {
        try {
          const supplierName = result.supplierName || "Supplier";
          const payAmountNum = Number(result.voucher.totalAmount);
          const billRef = (result.bills || []).map((b: any) => b.vendorInvoiceNumber).join(", ");
          await this.notificationsService.createNotification({
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            type: NotificationType.PAYMENT_SENT,
            title: "Payment Sent",
            message: `Payment Sent: ₹${payAmountNum.toLocaleString("en-IN", { minimumFractionDigits: 2 })} paid to ${supplierName}${billRef ? ` against Purchase Bill ${billRef}` : ""}.`,
            entityType: "PURCHASE_PAYMENT",
            entityId: result.voucher.id,
            data: {
              amount: payAmountNum,
              currency: "INR",
              partyName: supplierName,
              paymentDate: dto.paymentDate || new Date().toISOString().split("T")[0],
              paymentMode: dto.paymentMode || "CASH",
              referenceNumber: billRef,
              voucherId: result.voucher.id,
              action: "OPEN_PAYMENT",
            },
            deepLink: `/purchases/payment-out/${result.voucher.id}`,
          });
        } catch (notifErr: any) {
          this.logger.error(`Notification dispatch failed post-commit: ${notifErr.message}`);
        }
      }

      return result;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException(
          "This payment reference is already used by another voucher. The purchase bill balances were not changed.",
        );
      }
      throw error;
    }
  }

  async listPurchasePayments(purchaseId: string, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const bill = await tx.purchaseInvoice.findFirst({
        where: { id: purchaseId, companyId: tenant.companyId },
        select: {
          id: true,
          vendorInvoiceNumber: true,
          grandTotal: true,
          paidAmount: true,
          balanceAmount: true,
          party: { select: { id: true, name: true, nameGujarati: true } },
        },
      });
      if (!bill) throw new NotFoundException("Purchase bill not found.");
      const payments = await tx.paymentAllocation.findMany({
        where: { purchaseInvoiceId: purchaseId },
        include: {
          voucher: {
            select: {
              id: true,
              voucherNumber: true,
              voucherDate: true,
              referenceNo: true,
              narration: true,
              isCancelled: true,
            },
          },
        },
        orderBy: { allocationDate: "asc" },
      });
      return { bill, payments };
    });
  }

  async deletePurchaseInvoice(id: string, tenant: TenantContext) {
    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const existing = await tx.purchaseInvoice.findFirst({
        where: { id, companyId: tenant.companyId },
      });

      if (!existing) {
        throw new NotFoundException({
          statusCode: 404,
          message: `Purchase bill with ID '${id}' not found.`,
          messageGujarati: `ખરીદી બિલ મળેલ નથી.`,
        });
      }

      // 1. Delete associated stock transactions
      await tx.stockTransaction.deleteMany({
        where: {
          referenceDocType: "PURCHASE_INVOICE",
          referenceDocId: id,
        },
      });

      // 2. Find and delete payment allocations and dedicated payment vouchers
      const linkedAllocations = await tx.paymentAllocation.findMany({
        where: { purchaseInvoiceId: id },
        select: { voucherId: true },
      });
      const allocatedVoucherIds = linkedAllocations
        .map((a: any) => a.voucherId)
        .filter(Boolean);

      await tx.paymentAllocation.deleteMany({
        where: { purchaseInvoiceId: id },
      });

      // 3. Delete purchase return items, vouchers, and returns
      const linkedReturns = await tx.purchaseReturn.findMany({
        where: { purchaseInvoiceId: id },
      });
      for (const pr of linkedReturns) {
        const retVouchers = await tx.voucher.findMany({
          where: {
            companyId: tenant.companyId,
            sourceEntityId: pr.id,
          },
          include: { journalEntries: true },
        });
        for (const voucher of retVouchers) {
          for (const entry of voucher.journalEntries) {
            const acc = await tx.ledgerAccount.findUnique({
              where: { id: entry.accountId },
              include: { group: true },
            });
            if (acc) {
              const reversedBalance = applyTransactionToBalance(
                acc.group.nature as any,
                acc.currentBalance.toString(),
                entry.creditAmount,
                entry.debitAmount,
              );
              await tx.ledgerAccount.update({
                where: { id: acc.id },
                data: { currentBalance: reversedBalance.toFixed(2) },
              });
            }
          }
          await tx.journalEntry.deleteMany({ where: { voucherId: voucher.id } });
          await tx.voucher.deleteMany({ where: { id: voucher.id } });
        }
      }
      await tx.purchaseReturnItem.deleteMany({
        where: { returnDoc: { purchaseInvoiceId: id } },
      });
      await tx.purchaseReturn.deleteMany({
        where: { purchaseInvoiceId: id },
      });

      // 4. Delete gstr2b reconciliation links and scans
      await tx.gstr2bReconciliation.deleteMany({
        where: { purchaseInvoiceId: id },
      });
      await tx.purchaseBillScan.deleteMany({
        where: { purchaseInvoiceId: id },
      });

      // 5. Revert & delete vouchers for this purchase invoice and dedicated payment vouchers
      const invoiceVouchers = await tx.voucher.findMany({
        where: {
          companyId: tenant.companyId,
          OR: [
            { sourceDocument: "PURCHASE_INVOICE", sourceEntityId: id },
            existing.vendorInvoiceNumber ? { referenceNo: existing.vendorInvoiceNumber } : null,
            allocatedVoucherIds.length > 0 ? { id: { in: allocatedVoucherIds } } : null,
          ].filter(Boolean) as any,
        },
        include: { journalEntries: true, allocations: true },
      });
      const vouchersToDelete = invoiceVouchers.filter((v: any) => {
        if (v.sourceDocument === "PURCHASE_INVOICE" && v.sourceEntityId === id) return true;
        if (existing.vendorInvoiceNumber && v.referenceNo === existing.vendorInvoiceNumber) return true;
        if (!v.allocations || v.allocations.length <= 1) return true;
        return false;
      });
      for (const voucher of vouchersToDelete) {
        for (const entry of voucher.journalEntries) {
          const acc = await tx.ledgerAccount.findUnique({
            where: { id: entry.accountId },
            include: { group: true },
          });
          if (acc) {
            const reversedBalance = applyTransactionToBalance(
              acc.group.nature as any,
              acc.currentBalance.toString(),
              entry.creditAmount,
              entry.debitAmount,
            );
            await tx.ledgerAccount.update({
              where: { id: acc.id },
              data: { currentBalance: reversedBalance.toFixed(2) },
            });
          }
        }
        await tx.journalEntry.deleteMany({ where: { voucherId: voucher.id } });
        await tx.voucher.deleteMany({ where: { id: voucher.id } });
      }

      // 6. Delete items
      await tx.purchaseInvoiceItem.deleteMany({
        where: { invoiceId: id },
      });

      // 7. Delete invoice
      await tx.purchaseInvoice.delete({
        where: { id },
      });

      // 8. Audit log
      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "",
          action: "DELETE_PURCHASE_INVOICE",
          entityName: "PurchaseInvoice",
          entityId: existing.id,
          previousState: {
            vendorInvoiceNumber: existing.vendorInvoiceNumber,
            grandTotal: Number(existing.grandTotal),
            partyId: existing.partyId,
          },
          newState: {
            deleted: true,
            vendorInvoiceNumber: existing.vendorInvoiceNumber,
          },
        },
        tx,
      );

      return {
        success: true,
        message: `Purchase bill '${existing.vendorInvoiceNumber}' deleted successfully.`,
        messageGujarati: `ખરીદી બિલ '${existing.vendorInvoiceNumber}' સફળતાપૂર્વક કાઢી નાખવામાં આવ્યું છે.`,
      };
    });
  }

  async bulkDeletePurchaseInvoices(ids: string[], tenant: TenantContext) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        message: "No purchase invoice IDs provided for deletion.",
        messageGujarati: "કાઢી નાખવા માટે કોઈ ખરીદી બિલ પસંદ કરેલ નથી.",
      });
    }

    let deletedCount = 0;
    for (const id of ids) {
      try {
        await this.deletePurchaseInvoice(id, tenant);
        deletedCount++;
      } catch {
        // continue
      }
    }

    return {
      success: true,
      count: ids.length,
      deletedCount,
      message: `${deletedCount} purchase bills deleted successfully.`,
      messageGujarati: `${deletedCount} ખરીદી બિલો સફળતાપૂર્વક કાઢી નાખવામાં આવ્યા છે.`,
    };
  }

  async updatePurchaseInvoice(
    id: string,
    dto: CreatePurchaseInvoiceDto,
    tenant: TenantContext,
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException("Purchase invoice must contain at least one line item.");
    }

    return this.prisma.executeInTenantContext(tenant, async (tx) => {
      const existing = await tx.purchaseInvoice.findFirst({
        where: { id, companyId: tenant.companyId },
        include: { items: true, party: true },
      });

      if (!existing) {
        throw new NotFoundException(`Purchase invoice with ID '${id}' not found.`);
      }

      // If a new vendor invoice number is provided, use it; otherwise preserve existing manual number
      const vendorInvoiceNumber = dto.vendorInvoiceNumber?.trim() || existing.vendorInvoiceNumber;
      const targetPartyId = dto.partyId || existing.partyId;

      if (
        vendorInvoiceNumber !== existing.vendorInvoiceNumber ||
        targetPartyId !== existing.partyId
      ) {
        const conflict = await tx.purchaseInvoice.findFirst({
          where: {
            companyId: tenant.companyId,
            partyId: targetPartyId,
            vendorInvoiceNumber,
            id: { not: id },
          },
        });
        if (conflict) {
          throw new ConflictException(
            `Purchase invoice with vendor invoice number '${vendorInvoiceNumber}' already exists for this supplier.`,
          );
        }
      }

      const party = await tx.party.findFirst({
        where: { id: targetPartyId, companyId: tenant.companyId },
        include: { ledgerAccount: true },
      });
      if (!party) {
        throw new NotFoundException("Supplier party not found.");
      }

      const company = await tx.company.findUnique({
        where: { id: tenant.companyId },
      });
      if (!company) {
        throw new NotFoundException("Company context not found.");
      }

      const invoiceDate = dto.invoiceDate ? new Date(dto.invoiceDate) : existing.invoiceDate;
      const dueDate = dto.dueDate ? new Date(dto.dueDate) : existing.dueDate;
      const placeOfSupply = dto.placeOfSupply?.trim() || existing.placeOfSupply;

      const isInterState = company.stateCode !== placeOfSupply;
      let sumTaxable = new Decimal(0);
      let sumCgst = new Decimal(0);
      let sumSgst = new Decimal(0);
      let sumIgst = new Decimal(0);
      let sumGrand = new Decimal(0);

      const resolvedItems: Array<{
        itemId: string;
        hsnCode: string;
        quantity: Decimal;
        unitPrice: Decimal;
        taxRate: Decimal;
        taxableAmount: Decimal;
        cgstAmount: Decimal;
        sgstAmount: Decimal;
        igstAmount: Decimal;
        totalAmount: Decimal;
      }> = [];

      for (const item of dto.items) {
        const it = await tx.item.findFirst({
          where: { id: item.itemId, companyId: tenant.companyId },
        });
        if (!it) {
          throw new NotFoundException(`Item with ID '${item.itemId}' not found.`);
        }
        const qty = new Decimal(item.quantity);
        const rate = new Decimal(item.unitPrice);
        const taxRate = new Decimal(item.taxRate !== undefined ? item.taxRate : it.taxRate);
        const taxable = qty.times(rate).toDecimalPlaces(2);

        let cgst = new Decimal(0);
        let sgst = new Decimal(0);
        let igst = new Decimal(0);

        if (taxRate.greaterThan(0)) {
          if (isInterState) {
            igst = taxable.times(taxRate).dividedBy(100).toDecimalPlaces(2);
          } else {
            cgst = taxable.times(taxRate).dividedBy(200).toDecimalPlaces(2);
            sgst = cgst;
          }
        }
        const total = taxable.plus(cgst).plus(sgst).plus(igst);

        sumTaxable = sumTaxable.plus(taxable);
        sumCgst = sumCgst.plus(cgst);
        sumSgst = sumSgst.plus(sgst);
        sumIgst = sumIgst.plus(igst);
        sumGrand = sumGrand.plus(total);

        resolvedItems.push({
          itemId: it.id,
          hsnCode: item.hsnCode || it.hsnCode || "1001",
          quantity: qty,
          unitPrice: rate,
          taxRate,
          taxableAmount: taxable,
          cgstAmount: cgst,
          sgstAmount: sgst,
          igstAmount: igst,
          totalAmount: total,
        });
      }

      // Re-adjust stock transactions
      await tx.stockTransaction.deleteMany({
        where: {
          referenceDocId: id,
          referenceDocType: "PURCHASE_INVOICE",
        },
      });

      let warehouseId = dto.warehouseId || existing.branchId;
      const defaultWh = await tx.warehouse.findFirst({
        where: { companyId: tenant.companyId, isDefault: true },
      });
      if (defaultWh) warehouseId = defaultWh.id;

      for (const rItem of resolvedItems) {
        await tx.stockTransaction.create({
          data: {
            organizationId: tenant.organizationId,
            companyId: tenant.companyId,
            warehouseId,
            itemId: rItem.itemId,
            transactionType: StockTransactionType.PURCHASE_RECEIPT,
            transactionDate: invoiceDate,
            quantity: rItem.quantity.toNumber(),
            valuationRate: rItem.unitPrice.toNumber(),
            totalValuation: rItem.taxableAmount.toNumber(),
            referenceDocType: "PURCHASE_INVOICE",
            referenceDocId: id,
          },
        });
      }

      // Delete old items & recreate
      await tx.purchaseInvoiceItem.deleteMany({
        where: { invoiceId: id },
      });

      const freightAmt = Number(
        (dto as any).freightAmount ??
        (dto as any).freight ??
        (dto.additionalCharges
          ? Array.isArray(dto.additionalCharges)
            ? dto.additionalCharges.reduce((a: number, b: any) => a + (Number(b.amount) || 0), 0)
            : dto.additionalCharges
          : 0)
      ) || 0;

      const freightTaxRate = Number(
        (dto as any).freightTaxRate ??
        (dto as any).freightGstRate ??
        (dto as any).shippingAddress?.freightTaxRate ??
        (Array.isArray(dto.additionalCharges)
          ? dto.additionalCharges.find((c: any) => Number(c?.taxRate) > 0)?.taxRate
          : 0) ??
        0
      ) || 0;

      if (freightAmt > 0 && freightTaxRate > 0) {
        const freightTax = new Decimal(freightAmt).times(freightTaxRate).dividedBy(100).toDecimalPlaces(2);
        const isInterStateFreight = sumIgst.gt(0) || (company?.stateCode && placeOfSupply && company.stateCode !== placeOfSupply);
        if (isInterStateFreight) {
          sumIgst = sumIgst.plus(freightTax);
        } else {
          const half = freightTax.dividedBy(2).toDecimalPlaces(2);
          sumCgst = sumCgst.plus(half);
          sumSgst = sumSgst.plus(freightTax.minus(half));
        }
      }

      const rawGrand = sumTaxable.plus(sumCgst).plus(sumSgst).plus(sumIgst).plus(freightAmt);
      const roundedGrand = new Decimal(Math.round(rawGrand.toNumber()));
      const roundOff = roundedGrand.minus(rawGrand);
      const existingPaidNum = Number(existing.paidAmount || 0);
      const newBalanceAmount = Math.max(0, roundedGrand.minus(existingPaidNum).toNumber());

      // Update purchase invoice record
      const updated = await tx.purchaseInvoice.update({
        where: { id },
        data: {
          partyId: targetPartyId,
          vendorInvoiceNumber,
          invoiceDate,
          dueDate,
          placeOfSupply,
          taxableAmount: sumTaxable.toNumber(),
          cgstAmount: sumCgst.toNumber(),
          sgstAmount: sumSgst.toNumber(),
          igstAmount: sumIgst.toNumber(),
          roundOff: roundOff.toNumber(),
          grandTotal: roundedGrand.toNumber(),
          balanceAmount: newBalanceAmount,
          notes: dto.notes !== undefined ? dto.notes : existing.notes,
          termsAndConditions: dto.termsAndConditions !== undefined ? dto.termsAndConditions : existing.termsAndConditions,
          shippingAddress: (() => {
            const baseShip = (dto as any).shippingAddress !== undefined ? (dto as any).shippingAddress : existing.shippingAddress;
            const shipObj = typeof baseShip === "object" && baseShip !== null ? { ...baseShip } : (baseShip ? { address: baseShip } : {});
            shipObj.freight = freightAmt;
            shipObj.freightAmount = freightAmt;
            shipObj.freightTaxRate = freightTaxRate;
            if ((dto as any).vehicleNumber !== undefined) shipObj.vehicleNo = (dto as any).vehicleNumber;
            if ((dto as any).transportMode !== undefined) shipObj.transportMode = (dto as any).transportMode;
            return shipObj;
          })(),
          items: {
            create: resolvedItems.map((r) => ({
              itemId: r.itemId,
              hsnCode: r.hsnCode,
              quantity: r.quantity.toNumber(),
              unitPrice: r.unitPrice.toNumber(),
              taxableAmount: r.taxableAmount.toNumber(),
              taxRate: r.taxRate.toNumber(),
              cgstAmount: r.cgstAmount.toNumber(),
              sgstAmount: r.sgstAmount.toNumber(),
              igstAmount: r.igstAmount.toNumber(),
              totalAmount: r.totalAmount.toNumber(),
            })),
          },
        },
        include: {
          items: { include: { item: true } },
          party: true,
        },
      });

      await this.audit.record(
        {
          organizationId: tenant.organizationId,
          companyId: tenant.companyId,
          userId: tenant.userId || "",
          action: "UPDATE_PURCHASE_INVOICE",
          entityName: "PurchaseInvoice",
          entityId: updated.id,
          previousState: {
            vendorInvoiceNumber: existing.vendorInvoiceNumber,
            grandTotal: Number(existing.grandTotal),
            partyId: existing.partyId,
          },
          newState: {
            vendorInvoiceNumber: updated.vendorInvoiceNumber,
            grandTotal: Number(updated.grandTotal),
            partyId: updated.partyId,
          },
        },
        tx,
      );

      return updated;
    });
  }
}
