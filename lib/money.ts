/** "₹12,34,567", "₹1,234.50", "₹0": en-IN grouping, no decimals for whole rupees, else exactly 2. Values are rupees. */
export function formatInr(n: number): string {
  if (!Number.isFinite(n)) return "₹0";
  const r = Math.round(Math.abs(n) * 100) / 100;
  const [int = "0", frac] = r.toFixed(2).split(".");
  const head = int.length > 3 ? int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + int.slice(-3) : int;
  const body = frac === "00" ? head : `${head}.${frac}`;
  return `${n < 0 && r > 0 ? "-" : ""}₹${body}`;
}
