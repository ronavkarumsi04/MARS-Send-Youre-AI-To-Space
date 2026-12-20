import {
  hasCredentialContext,
  isCredentialField,
  redactSecrets,
} from "@mars/contracts";

// Cards are JSON embedded in Markdown. Check decoded string values too, but
// never turn an escaped tag or quote into live markup.
export function redactChatText(text: string, known: readonly string[] = []) {
  const clean = redactSecrets(text, known);
  if (!clean.includes("\\")) return clean;
  const checked = clean.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (literal, offset: number) => {
      if (!literal.includes("\\")) return literal;
      try {
        const decoded: string = JSON.parse(literal);
        if (
          isCredentialField(decoded) &&
          /^\s*:/.test(clean.slice(offset + literal.length))
        )
          return JSON.stringify(decoded);
        const safe = redactSecrets(decoded, known);
        return safe === decoded ? literal : JSON.stringify(safe);
      } catch {
        return literal;
      }
    },
  );
  return checked === clean ? clean : redactSecrets(checked, known);
}

/** Hold incomplete words, headers and JSON until their credential boundaries
 * are known. Never send a raw delta that the renderer would have to retract. */
export function chatDeltaFilter(
  known: readonly string[],
  emit: (text: string) => void,
) {
  let pending = "";
  let remaining = 32000;
  return (chunk: string, final = false) => {
    pending += chunk;
    // A closing card tag cannot terminate a multi-line private key.
    if (!final && pending.includes("-----BEGIN")) return;
    let end = pending.length;
    if (!final && !pending.endsWith("</gen-ui>")) {
      if (!/\s/.test(chunk)) return;
      end = Math.max(pending.lastIndexOf(" "), pending.lastIndexOf("\n")) + 1;
      const prefix = pending.slice(0, end);
      const beforeHeader = prefix.replace(
        /(?:^|\n)<gen-ui name="[a-z]+" id="[\w-]+">\s*$/i,
        "",
      );
      if (/["\\]/.test(beforeHeader) || hasCredentialContext(beforeHeader))
        return;
    }
    const safe = redactChatText(pending.slice(0, end), known).slice(
      0,
      remaining,
    );
    pending = pending.slice(end);
    remaining -= safe.length;
    if (safe) emit(safe);
  };
}
