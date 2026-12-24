const API_BASE = import.meta.env?.VITE_PAPER_API_BASE_URL?.replace(/\/$/, '') || '';

/**
 * The site icon the Worker relays for an institution's homepage (`/institution-logo`),
 * square like an app icon; '' without a Worker or a homepage. The Worker asks for an
 * allowed Origin, so the image is loaded with `crossOrigin="anonymous"`.
 */
export function institutionIconUrl(homepageUrl: string | null | undefined) {
  try {
    const host = API_BASE && homepageUrl ? new URL(homepageUrl).hostname : '';
    return host ? `${API_BASE}/institution-logo?domain=${encodeURIComponent(host)}&v=2` : '';
  } catch {
    return '';
  }
}
