const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

/**
 * Parses a strict non-negative decimal string into exact integer atomic units
 * scaled by 10^decimals (zero floating-point rounding).
 */
export function parseScaledDecimal(raw: string, decimals: number): bigint {
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid decimal value '${raw}'`);
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > decimals) {
    throw new Error(`Decimal value '${raw}' exceeds maximum ${decimals} fractional digits`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const scale = 10n ** BigInt(decimals);
  return BigInt(wholePart) * scale + (paddedFrac.length > 0 ? BigInt(paddedFrac) : 0n);
}

/**
 * Formats an exact integer atomic amount back to a fixed-precision decimal string.
 */
export function formatScaledDecimal(atomic: bigint, decimals: number): string {
  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

/**
 * Computes an exact basis-point fee (1 bps = 0.01% = 1 / 10,000) using BigInt division.
 */
export function calculateBpsFee(amountAtomic: bigint, feeBps: bigint): bigint {
  if (amountAtomic < 0n || feeBps < 0n) {
    throw new Error('Amount and fee basis points must be non-negative');
  }
  return (amountAtomic * feeBps) / 10_000n;
}
