import { guardReasonText } from "@aevum-kit/aevum";

export { guardReasonText };

/** Short label for a guard reason code, for buttons and banners. */
export function guardReasonShort(reason: number): string {
  switch (reason) {
    case 0:
      return "Guard passed";
    case 1:
      return "Payee inactive";
    case 2:
      return "Payee wallet mismatch";
    case 3:
      return "Already paid";
    case 4:
      return "Cancelled";
    case 5:
      return "Over per-payment cap";
    case 6:
      return "Over session total cap";
    case 7:
      return "Session expired";
    case 8:
      return "Session revoked";
    case 9:
      return "No session";
    default:
      return `Unknown reason ${reason}`;
  }
}

/** tUSD8 has 6 decimals. */
export function formatTusd8(value: bigint, decimals = 6): string {
  return `${(Number(value) / 10 ** decimals).toFixed(2)} tUSD8`;
}
