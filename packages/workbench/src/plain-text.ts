/**
 * Small plain-text helper shared by the Wave 3 host modules.
 * Removes C0/C1 control characters without regex control escapes.
 */
export function stripControlChars(
  value: string,
  options: { keepNewlines?: boolean } = {},
): string {
  const keep = options.keepNewlines === true;
  const source = keep
    ? value.normalize("NFC").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
    : value.normalize("NFC");
  let out = "";
  for (const ch of source) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x0a) {
      out += keep ? "\n" : " ";
      continue;
    }
    if (code === 0x09) {
      out += keep ? "\t" : " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Single-line plain text: controls become spaces, whitespace is collapsed. */
export function plainLine(value: string): string {
  return stripControlChars(value).replace(/\s+/g, " ").trim();
}
