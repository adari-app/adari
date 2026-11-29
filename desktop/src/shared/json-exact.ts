// The checks a small JSON file in the machine's `~/.adari` passes before
// Adari rewrites it: it reads as one JSON object, and every value in it comes
// back exactly when it is written again (JSON.parse, then JSON.stringify).
// Used by the start commands' save (main/start-commands-write.ts) and the
// shared sidebar file (sidebar-shared.ts); the iPhone and iPad app has the
// same checks (HerdrKit StartCommandsWrite.swift).

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The bytes as one JSON object and their text; null when they are not UTF-8 JSON holding one object. */
export function jsonObjectOf(data: Uint8Array): { object: Record<string, unknown>; text: string } | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? { object: parsed, text } : null;
  } catch {
    return null;
  }
}

/** A JSON number literal as sign, significant digits and exponent ("1.50e2" and "150" alike: "15e1"). */
function numberValueOf(literal: string): string | null {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (parts === null) return null;
  let digits = `${parts[2]}${parts[3] ?? ""}`.replace(/^0+/, "");
  let exponent = Number(parts[4] ?? "0") - (parts[3]?.length ?? 0);
  if (digits === "") return `${parts[1]}0`;
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
  digits = digits.slice(0, digits.length - trailing);
  exponent += trailing;
  return `${parts[1]}${digits}e${exponent}`;
}

/**
 * The first number in the JSON text that JSON.parse and JSON.stringify would not give back
 * as the same value (9007199254740993 comes back as ...992, 1e400 as null, -0 as 0); null when every one does.
 * The text is valid JSON (parsed already), so outside strings a run of number characters is one number.
 */
export function inexactNumberIn(text: string): string | null {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') {
      for (index += 1; index < text.length && text[index] !== '"'; index += 1) if (text[index] === "\\") index += 1;
      continue;
    }
    if (char !== "-" && (char < "0" || char > "9")) continue;
    let end = index + 1;
    while (end < text.length && /[0-9eE.+-]/.test(text[end]!)) end += 1;
    const literal = text.slice(index, end);
    const value = Number(literal);
    if (!Number.isFinite(value) || numberValueOf(literal) !== numberValueOf(JSON.stringify(value))) return literal;
    index = end - 1;
  }
  return null;
}

/**
 * The first `\uD800`-`\uDFFF` escape in the JSON text's strings that is not one half of a pair (as written); null
 * when there is none (StartCommandsWrite.loneSurrogate). The phone cannot hold such a string, so a file the two
 * apps share is not rewritten by either when it holds one: both read and write it alike.
 */
export function loneSurrogateIn(text: string): string | null {
  const unitAt = (index: number): number | null => {
    if (index + 6 > text.length || text[index] !== "\\" || text[index + 1] !== "u") return null;
    const hex = text.slice(index + 2, index + 6);
    return /^[0-9A-Fa-f]{4}$/.test(hex) ? Number.parseInt(hex, 16) : null;
  };
  let inString = false;
  for (let index = 0; index < text.length; ) {
    const char = text[index]!;
    if (!inString) {
      if (char === '"') inString = true;
      index += 1;
    } else if (char === '"') {
      inString = false;
      index += 1;
    } else if (char === "\\") {
      const high = unitAt(index);
      if (high === null) {
        index += 2;
      } else if (high >= 0xd800 && high <= 0xdbff && (unitAt(index + 6) ?? 0) >= 0xdc00 && (unitAt(index + 6) ?? 0) <= 0xdfff) {
        index += 12;
      } else if (high >= 0xd800 && high <= 0xdfff) {
        return text.slice(index, index + 6);
      } else {
        index += 6;
      }
    } else {
      index += 1;
    }
  }
  return null;
}
