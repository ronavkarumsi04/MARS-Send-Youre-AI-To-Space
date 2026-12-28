export const heldOutRetrievalCases = [
  [
    "delivery",
    "Persist the webhook idempotency key before acknowledging delivery.",
    "How can duplicate callbacks avoid doing the same work twice?",
  ],
  [
    "retention",
    "Redis TTL distinguishes volatile keys from permanent entries during eviction.",
    "How long will cached values survive before automatic removal?",
  ],
  [
    "browser",
    "Handle CORS preflight OPTIONS requests before authentication middleware.",
    "Why does the browser ask permission before the actual cross-origin request?",
  ],
  [
    "downloads",
    "Generate short-lived S3 presigned URLs for private bucket downloads.",
    "How do I share a temporary link to an object without making storage public?",
  ],
  [
    "images",
    "Docker multi-stage builds copy only compiled binaries into the final image.",
    "Can we leave the compiler out of the container we ship?",
  ],
  [
    "navigation",
    "GraphQL connections return a cursor and hasNextPage in pageInfo.",
    "What tells the client whether it can fetch more records after this batch?",
  ],
  [
    "timing",
    "OpenTelemetry spans propagate trace context through outbound service calls.",
    "How do we follow a single operation across microservices?",
  ],
  [
    "exposure",
    "Disable hazardous behavior centrally through a feature-flag kill switch.",
    "Can operators turn off a rollout immediately without shipping another version?",
  ],
  [
    "history",
    "Use git bisect with a reproducible test to locate the first bad commit.",
    "How can we binary search revisions to find where behavior broke?",
  ],
  [
    "accessibility",
    "Trap focus inside the ARIA dialog until Escape closes it.",
    "Tab navigation must stay within the modal while it is open.",
  ],
  [
    "quota",
    "Respect Retry-After on HTTP 429 responses and apply jittered exponential backoff.",
    "What should a client do when the server refuses bursts of traffic?",
  ],
  [
    "durability",
    "Run a SQLite WAL checkpoint after long-lived readers finish.",
    "How do we merge the write-ahead log into the database file after queries drain?",
  ],
  [
    "precision",
    "Represent monetary amounts as integer minor units instead of floats.",
    "How can we prevent rounding errors when totaling currency?",
  ],
  [
    "events",
    "Buffer pointer events until requestAnimationFrame to avoid repeated layout.",
    "Why should drag handlers wait for the next paint before updating positions?",
  ],
  [
    "quoting",
    "Use parameterized SQL statements rather than concatenating user-supplied values.",
    "How do quoted inputs remain data instead of being interpreted as query syntax?",
  ],
  [
    "jobs",
    "Renew the consumer lease periodically until the queue message is acknowledged.",
    "How can a long-running worker keep another consumer from picking up its unfinished job?",
  ],
  [
    "images-web",
    "Add intrinsic width and height to image markup to prevent cumulative layout shift.",
    "How do we stop the page jumping as pictures arrive?",
  ],
  [
    "numbers",
    "Normalize Unicode numerals before parsing international phone numbers.",
    "Why are valid Arabic digits not accepted by the contact form?",
  ],
] as const;
