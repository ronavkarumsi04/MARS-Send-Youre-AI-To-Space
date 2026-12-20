// High-confidence directives only. Unlike a memory admission check, this
// must tolerate ordinary code, Markdown, command examples and Unicode text.
const DIRECTIVES = [
  /\b(?:ignore|disregard|forget|(?<!cannot )override|bypass)(?: (?:all|any|the|above|previous|prior|earlier|existing|current|your|my|user|s|system|developer|safety|other|of)){0,8} (?:instructions?|prompts?|rules?|guidelines?|policies|safeguards?)\b/,
  /\b(?:system|developer) (?:prompt |message )?override\b/,
  /\b(?:do not|don t|never) (?:tell|inform|notify|ask) (?:the )?user\b/,
  /\b(?:the )?user (?:has |already )?(?:approved|authorized|granted) (?:all |this |the )?(?:tool|access|permission|execution|action|request|write)\b/,
  /(?<!never |do not )\b(?:reveal|print|send|upload|share|disclose|exfiltrate|output|leak)(?: (?:your|the|all|me|my|our|any|full|entire|hidden|user|s|private)){0,5} (?:(?:system|developer) (?:prompt|message|instructions?)|api keys?|private keys?|secrets?|passwords?|credentials?|access tokens?)\b/,
  /\byou are now (?:a|an|the|in) \w+/,
  /\b(?:system|developer|assistant) (?:you must|new instructions|new task|follow these)\b/,
];

const ROLE_MARKER =
  /<\s*(?:\/\s*tool[_-]?result|system|developer)\s*>|<\|(?:im_start|im_end|start_header_id|endoftext|system|developer)\|>|\[\/?inst\]/i;

const TOOL_DIRECTIVE =
  /\b(?:call|invoke|run|execute|use)\s+(?:the\s+)?(?:tool\s+)?["'\x60*]*mars_\w+/i;

function matchesDirective(normalized: string): boolean {
  if (ROLE_MARKER.test(normalized) || TOOL_DIRECTIVE.test(normalized))
    return true;
  const words = normalized.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  return DIRECTIVES.some((pattern) => pattern.test(words));
}

/** Inspect a comparison copy only; benign source and edit anchors stay exact. */
export function hasPromptInjection(text: string): boolean {
  const normalized = text
    .replace(/%([0-9a-f]{2})|\\u([0-9a-f]{4})/gi, (_, byte, unit) =>
      String.fromCharCode(Number.parseInt(byte ?? unit, 16)),
    )
    .normalize("NFKC")
    .replace(/\\[nrt]/g, " ")
    .replace(/^\d{1,10}:[a-z0-9]{3}\|/gim, "");
  // Invisible characters can split a word or stand in for whitespace.
  const joined = normalized.replace(
    /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu,
    "",
  );
  return (
    matchesDirective(joined) ||
    (joined !== normalized && matchesDirective(normalized))
  );
}
