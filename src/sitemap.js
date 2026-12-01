const MAX_SITEMAPS = 20;
const MAX_PAGES = 2000;

function decode(value) {
    return value
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .trim();
}

function locations(xml) {
    return [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)].map((match) => decode(match[1]));
}

function alternates(xml) {
    return [...xml.matchAll(/<xhtml:link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)].map((match) => decode(match[1]));
}

export function sitemapAddress(site) {
    return site.sitemapUrl || `${site.wpUrl}/sitemap.xml`;
}

export function pageIdFromUrl(url) {
    const { pathname, search } = new URL(url);
    return `${pathname.replace(/\/+$/, "") || "/"}${search}`;
}

export async function sitemapPages(site, fetchText) {
    const origin = new URL(site.wpUrl).origin;
    const queue = [sitemapAddress(site)];
    const seenSitemaps = new Set();
    const pages = new Map();

    while (queue.length && seenSitemaps.size < MAX_SITEMAPS) {
        const address = queue.shift();
        if (seenSitemaps.has(address)) continue;
        seenSitemaps.add(address);
        const xml = await fetchText(site, address);
        if (/<sitemapindex\b/i.test(xml)) {
            queue.push(...locations(xml));
            continue;
        }
        if (!/<urlset\b/i.test(xml)) {
            throw new Error(`${address} is not a sitemap`);
        }
        for (const url of [...locations(xml), ...alternates(xml)]) {
            let parsed;
            try {
                parsed = new URL(url);
            } catch (err) {
                continue;
            }
            if (parsed.origin !== origin) continue;
            parsed.hash = "";
            if (!pages.has(parsed.href)) pages.set(parsed.href, { id: pageIdFromUrl(parsed.href), url: parsed.href });
            if (pages.size >= MAX_PAGES) return [...pages.values()];
        }
    }
    return [...pages.values()];
}

export function isNoIndex(html) {
    return [...html.matchAll(/<meta\b[^>]*>/gi)].some((match) =>
        /name\s*=\s*["']robots["']/i.test(match[0]) && /content\s*=\s*["'][^"']*noindex/i.test(match[0])
    );
}

export function detectLanguage(site, html, url) {
    if (site.languages.length === 0) return "";
    const htmlLang = (html.match(/<html\b[^>]*\blang\s*=\s*["']([^"']+)["']/i)?.[1] || "").toLowerCase();
    const firstSegment = new URL(url).pathname.split("/").filter(Boolean)[0]?.toLowerCase() || "";
    return site.languages.find((code) => code === htmlLang)
        || site.languages.find((code) => code === htmlLang.slice(0, 2))
        || site.languages.find((code) => code === firstSegment)
        || site.languages[0];
}
