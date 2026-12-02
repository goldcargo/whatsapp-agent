/**
 * Normaliza un teléfono a solo dígitos con indicativo de país.
 * Un celular colombiano de 10 dígitos sin indicativo (3XXXXXXXXX) recibe el 57.
 */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("3")) return `57${digits}`;
  return digits;
}

/** "+57 300 123 4567, 3109876543" → ["573001234567", "573109876543"] (sin duplicados). */
export function parsePhoneList(raw = ""): string[] {
  const numbers = raw
    .split(/[,;\n]/)
    .map(normalizePhone)
    .filter((n) => n.length >= 7);
  return [...new Set(numbers)];
}
