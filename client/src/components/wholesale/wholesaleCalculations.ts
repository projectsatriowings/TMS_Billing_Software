// Shared UI calculation & GST engine for Wholesale (B2B) Billing

export interface WholesaleCartLine {
  itemId: string;
  name: string;
  hsn: string;
  unit: string;
  qty: number;
  maxStock: number;
  rateRupees: number;
  discountRupees: number;
  gstRateBp: number; // e.g., 500 = 5%, 1200 = 12%, 1800 = 18%
}

export interface WholesaleTotals {
  totalQty: number;
  subtotalRupees: number;
  lineDiscountsRupees: number;
  netTaxableRupees: number;
  cgstRupees: number;
  sgstRupees: number;
  igstRupees: number;
  totalTaxRupees: number;
  roundOffDiffRupees: number;
  roundedTotalRupees: number;
  totalPaise: number;
}

export function detectInterstate(
  shopGstin?: string | null,
  customerGstin?: string | null,
  customerStateCode?: string | null,
  fallbackShopState = '33'
): boolean {
  const shopState =
    shopGstin && shopGstin.trim().length >= 2
      ? shopGstin.trim().slice(0, 2)
      : fallbackShopState;
  const custState =
    customerGstin && customerGstin.trim().length >= 2
      ? customerGstin.trim().slice(0, 2)
      : customerStateCode
      ? String(customerStateCode).padStart(2, '0')
      : null;
  return Boolean(custState && custState !== shopState);
}

export function calculateWholesaleCart(
  cart: WholesaleCartLine[],
  billDiscountRupees: number,
  isInterstate: boolean,
  applyGst = true
): WholesaleTotals {
  let subtotalMinor = 0;
  let lineDiscountsMinor = 0;
  let afterLineSumMinor = 0;
  let totalQty = 0;

  const linesPrepared = cart.map((line) => {
    const qtyMilli = Math.max(0, Math.round(line.qty * 1000));
    const priceMinor = Math.max(0, Math.round(line.rateRupees * 100));
    const grossMinor = Math.round((qtyMilli * priceMinor) / 1000);
    const discMinor = Math.min(grossMinor, Math.max(0, Math.round(line.discountRupees * 100)));
    const afterLineMinor = Math.max(0, grossMinor - discMinor);

    subtotalMinor += grossMinor;
    lineDiscountsMinor += discMinor;
    afterLineSumMinor += afterLineMinor;
    totalQty += line.qty;

    return {
      afterLineMinor,
      taxRateBp: applyGst ? line.gstRateBp : 0,
    };
  });

  const billDiscMinor = Math.min(afterLineSumMinor, Math.max(0, Math.round(billDiscountRupees * 100)));
  let netTaxableMinor = 0;
  let cgstMinor = 0;
  let sgstMinor = 0;
  let igstMinor = 0;

  for (const l of linesPrepared) {
    const share = afterLineSumMinor > 0 ? Math.round((billDiscMinor * l.afterLineMinor) / afterLineSumMinor) : 0;
    const taxable = Math.max(0, l.afterLineMinor - share);
    netTaxableMinor += taxable;
    if (isInterstate) {
      igstMinor += Math.round((taxable * l.taxRateBp) / 10000);
    } else {
      const halfBp = Math.floor(l.taxRateBp / 2);
      cgstMinor += Math.round((taxable * halfBp) / 10000);
      sgstMinor += Math.round((taxable * (l.taxRateBp - halfBp)) / 10000);
    }
  }

  const rawTotalMinor = netTaxableMinor + cgstMinor + sgstMinor + igstMinor;
  const roundedTotalRupees = Math.round(rawTotalMinor / 100);
  const roundedTotalMinor = roundedTotalRupees * 100;
  const roundOffDiffRupees = Number(((roundedTotalMinor - rawTotalMinor) / 100).toFixed(2));

  return {
    totalQty,
    subtotalRupees: subtotalMinor / 100,
    lineDiscountsRupees: lineDiscountsMinor / 100,
    netTaxableRupees: netTaxableMinor / 100,
    cgstRupees: cgstMinor / 100,
    sgstRupees: sgstMinor / 100,
    igstRupees: igstMinor / 100,
    totalTaxRupees: (cgstMinor + sgstMinor + igstMinor) / 100,
    roundOffDiffRupees,
    roundedTotalRupees,
    totalPaise: roundedTotalMinor,
  };
}

