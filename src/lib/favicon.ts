/**
 * Favicon service — candidate brand icon URLs for a given website, one per
 * provider, in the order they should be tried.
 */

const PROVIDERS = [
  (domain: string) =>
    `https://www.google.com/s2/favicons?domain=${domain}&sz=128`,
  (domain: string) => `https://icon.horse/icon/${domain}`,
  (domain: string) => `https://icons.duckduckgo.com/ip3/${domain}.ico`,
];

/**
 * Strips the protocol and trailing slash from a URL so we get a bare domain
 * that works as a query parameter for every provider.
 *
 * e.g. "https://www.chase.com/" → "www.chase.com"
 */
function extractDomain(website: string): string {
  try {
    return new URL(website).hostname;
  } catch {
    // Already a bare domain or invalid — use as-is.
    return website.replace(/^https?:\/\//, "").replace(/\/$/, "");
  }
}

/**
 * Returns the favicon URL for a given website without network validation —
 * useful for client-side <img> rendering where the browser handles the
 * fallback gracefully.  Falls back through providers via `onError`.
 *
 * Returns an ordered list of URLs to try so the component can implement
 * its own fallback chain.
 */
export function getFaviconUrls(website: string): string[] {
  const domain = extractDomain(website);
  return PROVIDERS.map((buildUrl) => buildUrl(domain));
}
