/**
 * Common request headers and typical values, offered as suggestions in the
 * header tables. Any other name or value can still be typed.
 */
export const COMMON_REQUEST_HEADERS: readonly { name: string; values: readonly string[] }[] = [
  { name: "Accept", values: ["application/json", "application/xml", "text/plain", "text/html", "*/*"] },
  { name: "Accept-Encoding", values: ["gzip, deflate, br", "gzip", "identity"] },
  { name: "Accept-Language", values: ["en-US,en;q=0.9", "*"] },
  { name: "Authorization", values: ["Bearer {{token}}", "Basic {{credentials}}"] },
  { name: "Cache-Control", values: ["no-cache", "no-store", "max-age=0"] },
  { name: "Connection", values: ["keep-alive", "close"] },
  {
    name: "Content-Type",
    values: [
      "application/json",
      "application/xml",
      "application/x-www-form-urlencoded",
      "multipart/form-data",
      "text/plain",
      "text/html",
      "application/octet-stream",
    ],
  },
  { name: "Cookie", values: [] },
  { name: "If-Match", values: ["*"] },
  { name: "If-Modified-Since", values: [] },
  { name: "If-None-Match", values: ["*"] },
  { name: "Origin", values: [] },
  { name: "Pragma", values: ["no-cache"] },
  { name: "Prefer", values: ["return=representation", "return=minimal"] },
  { name: "Range", values: ["bytes=0-1023"] },
  { name: "Referer", values: [] },
  { name: "User-Agent", values: ["Peafowl"] },
  { name: "X-API-Key", values: ["{{apiKey}}"] },
  { name: "X-Correlation-ID", values: [] },
  { name: "X-Forwarded-For", values: [] },
  { name: "X-Request-ID", values: [] },
  { name: "X-Requested-With", values: ["XMLHttpRequest"] },
];

const HEADER_NAMES = COMMON_REQUEST_HEADERS.map((h) => h.name);
const VALUES_BY_NAME = new Map(COMMON_REQUEST_HEADERS.map((h) => [h.name.toLowerCase(), [...h.values]]));
const NO_VALUES: string[] = [];

export function headerNameSuggestions(): string[] {
  return HEADER_NAMES;
}

/** Typical values for a header (case-insensitive name); empty for unknown headers. */
export function headerValueSuggestions(name: string): string[] {
  return VALUES_BY_NAME.get(name.trim().toLowerCase()) ?? NO_VALUES;
}
