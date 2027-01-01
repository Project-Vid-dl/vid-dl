// ─────────────────────────────────────────────
// CONTENT RESTRICTIONS
// ─────────────────────────────────────────────
// Centralised rule engine for domain-based,
// format-based, and other download restrictions.
// Add new rules below as the product evolves.

const BLOCKED_DOMAINS = [
  "netflix.com",
  "disneyplus.com",
  "hotstar.com",
  "primevideo.com",
  "hbo.com",
  "hbomax.com",
];

const BLOCKED_MESSAGE =
  "Downloads from DRM-protected paid streaming platforms (Netflix, Disney+, etc.) are blocked. This software only processes publicly accessible media.";

/**
 * Check whether a URL should be blocked under any active rule.
 *
 * Returns an object `{ blocked, rule, domain, message }`:
 *   blocked  – true/false
 *   rule     – short rule name (e.g. "drm_domain")
 *   domain   – the matching domain or null
 *   message  – user-facing explanation
 *
 * When no rule matches, returns `{ blocked: false }`.
 */
export function checkUrl(url) {
  if (!url) return { blocked: false };

  // ── Rule: DRM domain blocklist ──
  let hostname;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return { blocked: false };
  }

  for (const domain of BLOCKED_DOMAINS) {
    if (hostname === domain || hostname.endsWith("." + domain)) {
      return {
        blocked: true,
        rule: "drm_domain",
        domain,
        message: BLOCKED_MESSAGE,
      };
    }
  }

  return { blocked: false };
}
