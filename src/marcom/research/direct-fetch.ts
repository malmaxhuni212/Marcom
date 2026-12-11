/**
 * Stage 1 ($0 cost): Safe direct HTTP fetcher for user-supplied website links.
 *
 * Fetches the lead's homepage (and optionally one /contact or /about page when email or text
 * is thin), strips HTML to readable text, extracts public email addresses and social links,
 * and enforces strict SSRF / private-network blocking and response size/time limits.
 */

export interface DirectFetchedPage {
  url: string;
  title: string;
  text: string;
  emails: string[];
  socialUrls: Array<{ platform: DirectSocialPlatform; url: string }>;
  retrievedAt: string;
}

export type DirectSocialPlatform =
  | 'linkedin'
  | 'instagram'
  | 'facebook'
  | 'x'
  | 'tiktok'
  | 'youtube'
  | 'threads'
  | 'bluesky'
  | 'goodreads'
  | 'substack'
  | 'medium'
  | 'other';

export interface DirectSiteFetchResult {
  pages: DirectFetchedPage[];
  combinedText: string;
  emails: string[];
  socialUrls: Array<{ platform: DirectSocialPlatform; url: string }>;
  fetchedOk: boolean;
  skipReason?: string;
}

const DIRECT_FETCH_TIMEOUT_MS = 5_500;
const MAX_HTML_BYTES = 260_000;
const MAX_PAGE_TEXT_CHARS = 2_600;
const MAX_COMBINED_TEXT_CHARS = 3_600;

const WALLED_DOMAINS = [
  'linkedin.com',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'tiktok.com',
  'threads.net',
];

const IGNORED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'sentry.io',
  'wixpress.com',
  'wordpress.org',
  'wordpress.com',
  'squarespace.com',
  'cloudflare.com',
  'w3.org',
  'schema.org',
  'gravatar.com',
  'googleapis.com',
  'googletagmanager.com',
]);

const EMAIL_PATTERN = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12}\b/gi;
const MAILTO_PATTERN = /mailto:([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})/gi;

function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export function isDirectFetchSafeUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateOrBlockedHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isWalledSocialHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  return WALLED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 31 && n < 127 ? String.fromCharCode(n) : ' ';
    });
}

function extractTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

function extractMetaDescription(html: string): string {
  const match =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i) ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
  return match ? decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim().slice(0, 400) : '';
}

function stripHtmlToText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/section|\/article|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function extractPublicEmailsFromHtml(html: string, visibleText: string): string[] {
  const found = new Set<string>();
  const addCandidate = (raw: string) => {
    const email = raw.trim().toLowerCase().replace(/[.,;:]+$/, '');
    if (email.length < 6 || email.length > 120) return;
    if (/\.(png|jpg|jpeg|gif|svg|webp|css|js|woff|woff2|pdf)$/i.test(email)) return;
    const domain = email.split('@')[1] ?? '';
    if (!domain || IGNORED_EMAIL_DOMAINS.has(domain)) return;
    if (domain.includes('..') || !domain.includes('.')) return;
    if (/^(noreply|no-reply|donotreply|mailer-daemon|postmaster)@/i.test(email)) return;
    found.add(email);
  };

  for (const match of html.matchAll(MAILTO_PATTERN)) {
    if (match[1]) addCandidate(match[1]);
  }
  for (const match of visibleText.matchAll(EMAIL_PATTERN)) {
    if (match[0]) addCandidate(match[0]);
  }
  return [...found].slice(0, 6);
}

export function detectSocialPlatform(url: string): DirectSocialPlatform | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.replace(/\/+$/, '');
    if (!path || path === '/' || /^\/(share|sharer|intent|home|login|signup)/i.test(path)) {
      return null;
    }
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
    if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
    if (host === 'x.com' || host === 'twitter.com') return 'x';
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) return 'youtube';
    if (host === 'threads.net') return 'threads';
    if (host === 'bsky.app') return 'bluesky';
    if (host === 'goodreads.com' || host.endsWith('.goodreads.com')) return 'goodreads';
    if (host.endsWith('.substack.com') || host === 'substack.com') return 'substack';
    if (host === 'medium.com' || host.endsWith('.medium.com')) return 'medium';
    return null;
  } catch {
    return null;
  }
}

function extractLinksFromHtml(
  html: string,
  baseUrl: URL,
): {
  socialUrls: Array<{ platform: DirectSocialPlatform; url: string }>;
  contactOrAboutUrl: string | null;
} {
  const socials = new Map<string, { platform: DirectSocialPlatform; url: string }>();
  let contactUrl: string | null = null;
  let aboutUrl: string | null = null;

  const hrefPattern = /href=["']([^"'#]+)["']/gi;
  for (const match of html.matchAll(hrefPattern)) {
    const rawHref = match[1]?.trim();
    if (!rawHref || /^(mailto:|tel:|javascript:)/i.test(rawHref)) continue;
    let resolved: URL;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;

    const platform = detectSocialPlatform(resolved.toString());
    if (platform) {
      const key = `${platform}:${resolved.hostname}${resolved.pathname.replace(/\/+$/, '')}`.toLowerCase();
      if (!socials.has(key) && socials.size < 8) {
        socials.set(key, { platform, url: resolved.toString() });
      }
      continue;
    }

    // Look for same-origin /contact or /about subpage
    if (resolved.origin === baseUrl.origin && resolved.pathname !== baseUrl.pathname) {
      const p = resolved.pathname.toLowerCase();
      if (!contactUrl && /\/(contact|contact-us|get-in-touch|connect|inquiries|enquiries|press)\b/.test(p)) {
        contactUrl = resolved.toString();
      } else if (!aboutUrl && /\/(about|about-us|team|who-we-are|mission|editorial)\b/.test(p)) {
        aboutUrl = resolved.toString();
      }
    }
  }

  return {
    socialUrls: [...socials.values()],
    contactOrAboutUrl: contactUrl ?? aboutUrl,
  };
}

async function fetchOnePage(
  url: URL,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ page: DirectFetchedPage; contactOrAboutUrl: string | null } | null> {
  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; MARCOMLeadAnalyzer/1.0)',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) return null;
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType && !contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('xhtml')) {
    return null;
  }

  // Re-check final redirected URL for SSRF safety
  const finalUrl = isDirectFetchSafeUrl(response.url || url.toString());
  if (!finalUrl) return null;

  const reader = response.body?.getReader();
  let html = '';
  if (reader) {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    try {
      while (totalBytes < MAX_HTML_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        html += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  } else {
    html = (await response.text()).slice(0, MAX_HTML_BYTES);
  }

  const title = extractTitle(html) || finalUrl.hostname.replace(/^www\./, '');
  const metaDesc = extractMetaDescription(html);
  const bodyText = stripHtmlToText(html);
  const text = [metaDesc, bodyText]
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_PAGE_TEXT_CHARS);
  const emails = extractPublicEmailsFromHtml(html, bodyText);
  const { socialUrls, contactOrAboutUrl } = extractLinksFromHtml(html, finalUrl);

  return {
    page: {
      url: finalUrl.toString(),
      title,
      text,
      emails,
      socialUrls,
      retrievedAt: new Date().toISOString(),
    },
    contactOrAboutUrl,
  };
}

/**
 * Stage 1 ($0) direct website fetcher for one lead.
 * Fetches the supplied website homepage and (if email is still missing or text is thin)
 * follows at most one same-origin /contact or /about page.
 */
export async function directFetchLeadWebsite(
  rawUrl: string | undefined,
  options?: {
    alreadyHasEmail?: boolean;
    timeoutMs?: number;
    fetchImplementation?: typeof fetch;
  },
): Promise<DirectSiteFetchResult> {
  if (!rawUrl?.trim()) {
    return {
      pages: [],
      combinedText: '',
      emails: [],
      socialUrls: [],
      fetchedOk: false,
      skipReason: 'No website URL supplied',
    };
  }

  const safeUrl = isDirectFetchSafeUrl(rawUrl);
  if (!safeUrl) {
    return {
      pages: [],
      combinedText: '',
      emails: [],
      socialUrls: [],
      fetchedOk: false,
      skipReason: 'URL is invalid or blocked for direct fetch',
    };
  }

  if (isWalledSocialHost(safeUrl.hostname)) {
    return {
      pages: [],
      combinedText: '',
      emails: [],
      socialUrls: [],
      fetchedOk: false,
      skipReason: 'Login-walled social platform (skipped direct fetch)',
    };
  }

  const fetchImpl = options?.fetchImplementation ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DIRECT_FETCH_TIMEOUT_MS;

  try {
    const primary = await fetchOnePage(safeUrl, fetchImpl, timeoutMs);
    if (!primary) {
      return {
        pages: [],
        combinedText: '',
        emails: [],
        socialUrls: [],
        fetchedOk: false,
        skipReason: 'Website returned an error or non-HTML content',
      };
    }

    const pages: DirectFetchedPage[] = [primary.page];
    const emails = new Set<string>(primary.page.emails);
    const socialMap = new Map<string, { platform: DirectSocialPlatform; url: string }>();
    for (const s of primary.page.socialUrls) {
      socialMap.set(`${s.platform}:${s.url.toLowerCase()}`, s);
    }

    const needsSecondPage =
      (!options?.alreadyHasEmail && emails.size === 0) || primary.page.text.length < 400;
    if (needsSecondPage && primary.contactOrAboutUrl) {
      const secondSafe = isDirectFetchSafeUrl(primary.contactOrAboutUrl);
      if (secondSafe) {
        const secondary = await fetchOnePage(secondSafe, fetchImpl, timeoutMs).catch(() => null);
        if (secondary) {
          pages.push(secondary.page);
          for (const e of secondary.page.emails) emails.add(e);
          for (const s of secondary.page.socialUrls) {
            socialMap.set(`${s.platform}:${s.url.toLowerCase()}`, s);
          }
        }
      }
    }

    const combinedText = pages
      .map((p) => `[${p.title} — ${p.url}]\n${p.text}`)
      .join('\n\n')
      .slice(0, MAX_COMBINED_TEXT_CHARS);

    return {
      pages,
      combinedText,
      emails: [...emails],
      socialUrls: [...socialMap.values()],
      fetchedOk: true,
    };
  } catch {
    return {
      pages: [],
      combinedText: '',
      emails: [],
      socialUrls: [],
      fetchedOk: false,
      skipReason: 'Website could not be reached within timeout',
    };
  }
}

/**
 * Runs an async mapper with bounded concurrency while preserving output order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
