import { Actor, log } from 'apify';
import { PlaywrightCrawler } from 'crawlee';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeCountryCode } from './utils.js';

const SYMBOL_TO_CODE = {
    '$': 'USD',
    '€': 'EUR',
    '£': 'GBP',
    '₹': 'INR',
};

/** Parse /companies/{companySlug}/salaries/{positionSlug} from Levels.fyi URL */
function parseSalaryPageUrl(url) {
    try {
        const u = new URL(url);
        const m = u.pathname.match(/\/companies\/([^/]+)\/salaries\/([^/?#]+)/);
        if (m) return { companySlug: m[1], positionSlug: m[2] };
    } catch (_) { }
    return { companySlug: null, positionSlug: null };
}

/** URL для LLM/markdown API: .../salaries/software-engineer → .../salaries/software-engineer.md */
function getMarkdownUrl(salaryPageUrl) {
    try {
        const u = new URL(salaryPageUrl);
        if (!u.pathname.match(/\/companies\/[^/]+\/salaries\/[^/]+/)) return null;
        if (u.pathname.endsWith('.md')) return salaryPageUrl;
        u.pathname = u.pathname.replace(/(\/salaries\/[^/]+)$/, '$1.md');
        return u.toString();
    } catch (_) { }
    return null;
}

/** Парсинг одного блока компенсации из markdown (Base:, Stock, Bonus:) */
function parseMdCompensation(text) {
    const baseM = text.match(/Base[:\s]*([€$£\d.,KMB\s]+)/i);
    const stockM = text.match(/Stock[^:]*[:\s]*([€$£\d.,KMB\s]+)/i);
    const bonusM = text.match(/Bonus[:\s]*([€$£\d.,KMB\s]+)/i);
    const base = baseM ? parseCompactMoney(baseM[1].trim(), null) : { raw: null, amount: null, currency: null };
    const stock = stockM ? parseCompactMoney(stockM[1].trim(), base.currency) : { raw: null, amount: null, currency: null };
    const bonus = bonusM ? parseCompactMoney(bonusM[1].trim(), base.currency) : { raw: null, amount: null, currency: null };
    return { base, stock, bonus };
}

function parseCompactMoney(raw, fallbackCurrency = null) {
    const text = (raw ?? '').toString().replace(/\u00A0/g, ' ').trim();
    if (!text || text.toUpperCase() === 'N/A') {
        return { raw: text || null, amount: null, currency: fallbackCurrency };
    }
    const symbol = (text.match(/[€£$₹]/) || [])[0] ?? null;
    const code = (text.match(/\b[A-Z]{3}\b/) || [])[0] ?? null;
    const currency = code ?? (symbol ? SYMBOL_TO_CODE[symbol] : fallbackCurrency);
    const compact = text.replace(/,/g, '').replace(/\s/g, '');
    const m = compact.match(/(-?\d+(\.\d+)?)([KMB])?/i);
    if (!m) return { raw: text, amount: null, currency };
    let value = Number(m[1]);
    const suffix = (m[3] || '').toUpperCase();
    if (suffix === 'K') value *= 1e3;
    if (suffix === 'M') value *= 1e6;
    if (suffix === 'B') value *= 1e9;
    return { raw: text, amount: Math.round(value), currency };
}

await Actor.init();
const input = await Actor.getInput() ?? {};

const {
    startUrls,
    maxItems = 0,
    useApifyProxy = true,
    maxConcurrency = 2,
    maxRequestsPerMinute = 20,
} = input;

if (!Array.isArray(startUrls) || !startUrls.length) {
    throw new Error('Input.startUrls must be a non-empty array of salary page URLs.');
}

Actor.on('aborting', async () => {
    await delay(1000);
    await Actor.exit();
});

const proxyConfiguration = useApifyProxy
    ? await Actor.createProxyConfiguration({ groups: ['RESIDENTIAL'] })
    : undefined;

let pushed = 0;

const crawler = new PlaywrightCrawler({
    proxyConfiguration,
    maxConcurrency,
    maxRequestsPerMinute,
    navigationTimeoutSecs: 120,
    requestHandlerTimeoutSecs: 180,
    // Ждём только DOM, не все ресурсы — меньше шанс ERR_TIMED_OUT на тяжёлых страницах
    preNavigationHooks: [
        async (_ctx, gotoOptions) => {
            gotoOptions.waitUntil = gotoOptions.waitUntil ?? 'domcontentloaded';
            gotoOptions.timeout = gotoOptions.timeout ?? 120_000;
        },
    ],

    async requestHandler({ page, request, pushData }) {
        const url = request.loadedUrl || request.url;
        const { companySlug, positionSlug } = parseSalaryPageUrl(url);
        const userData = request.userData || {};

        // Карточки зарплат: MuiGrid с .input-text-label (Base, Stock (/yr), Bonus, Years at company, Years exp)
        await page.waitForSelector('.input-text-label', { timeout: 25000 }).catch(() => { });

        // Локация страницы: кнопка #toggle-region-button, текст в [class*="locationLabel"] (напр. "Cyprus") → ISO (CY)
        const locationName = await page.$eval(
            '#toggle-region-button [class*="locationLabel"]',
            (el) => el?.innerText?.trim() ?? ''
        ).catch(() => null).then((s) => (s || null));
        const locationIso = locationName ? normalizeCountryCode(locationName) : null;

        const cards = await page.$$eval(
            '.MuiGrid-container',
            (containers) =>
                containers
                    .filter((c) => {
                        const labels = Array.from(c.querySelectorAll('.input-text-label')).map((el) => el.innerText?.trim() ?? '');
                        return labels.some((l) => l === 'Base');
                    })
                    .map((container) => {
                        const pairs = {};
                        container.querySelectorAll('.MuiGrid-item').forEach((item) => {
                            const labelEl = item.querySelector('.input-text-label');
                            const valueEl = labelEl?.nextElementSibling || item.querySelector('[class*="jss"]') || item.children[1];
                            const label = labelEl?.innerText?.trim() ?? '';
                            const value = valueEl?.innerText?.trim() ?? '';
                            if (label) pairs[label] = value;
                        });
                        return pairs;
                    })
        );

        for (const card of cards) {
            if (maxItems && pushed >= maxItems) return;

            const baseRaw = card['Base'] ?? card['base'] ?? '';
            const stockRaw = card['Stock (/yr)'] ?? card['Stock'] ?? '';
            const bonusRaw = card['Bonus'] ?? card['bonus'] ?? '';
            const levelName = card['Level'] ?? card['Level Name'] ?? null;
            const yearsAtCompany = card['Years at company'] ?? card['Years at Company'] ?? null;
            const yearsExp = card['Years exp'] ?? card['Years of Experience'] ?? null;

            const base = parseCompactMoney(baseRaw, null);
            const stock = parseCompactMoney(stockRaw, base.currency);
            const bonus = parseCompactMoney(bonusRaw, base.currency);

            const hasAny = (base.amount != null) || (stock.amount != null) || (bonus.amount != null);
            if (!hasAny && !levelName) continue;

            await pushData({
                companySlug: companySlug ?? userData.companySlug ?? null,
                companyName: userData.companyName ?? null,
                positionSlug: positionSlug ?? userData.positionSlug ?? null,
                location: locationName ?? null,
                locationIso: locationIso ?? null,
                level: levelName ?? null,
                base: base ?? { raw: null, amount: null, currency: null },
                stockPerYear: stock ?? { raw: null, amount: null, currency: null },
                bonus: bonus ?? { raw: null, amount: null, currency: null },
                yearsAtCompany: yearsAtCompany ?? null,
                yearsExp: yearsExp ?? null,
                sourceUrl: url,
                scrapedAt: new Date().toISOString(),
            });
            pushed += 1;
        }

        log.info(`Salary page ${companySlug ?? url}: ${cards.length} cards, pushed so far: ${pushed}`);
    },
});

const allRequests = startUrls
    .map((rawUrl) => {
        const url = (typeof rawUrl === 'string' ? rawUrl : rawUrl?.url ?? '').trim();
        if (!url) return null;
        const { companySlug, positionSlug } = parseSalaryPageUrl(url);
        return { url, userData: { companySlug, positionSlug } };
    })
    .filter(Boolean);

if (!allRequests.length) {
    throw new Error('No valid start URLs. Expected Levels.fyi salary URLs like https://www.levels.fyi/companies/.../salaries/...');
}

// Сначала пробуем .md endpoint (HTTP, без браузера) — быстрее и не падает по ERR_TIMED_OUT
const urlsForBrowser = [];
for (const req of allRequests) {
    const mdUrl = getMarkdownUrl(req.url);
    if (!mdUrl) {
        urlsForBrowser.push(req);
        continue;
    }
    try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 15_000);
        const res = await fetch(mdUrl, {
            signal: controller.signal,
            headers: { Accept: 'text/markdown, text/plain, */*', 'User-Agent': 'LevelsFyiParser/1.0 (Apify)' },
        });
        clearTimeout(t);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const { base, stock, bonus } = parseMdCompensation(text);
        const locationNameMd = (text.match(/Location:\s*(.+?)(?:\n|$)/i)?.[1] ?? text.match(/\*\*Location:\*\*\s*(.+?)(?:\n|$)/i)?.[1] ?? null);
        const locationNameMdClean = (locationNameMd ?? '').replace(/\*/g, '').trim() || null;
        const locationIsoMd = locationNameMdClean ? normalizeCountryCode(locationNameMdClean) : null;
        const hasAny = (base.amount != null) || (stock.amount != null) || (bonus.amount != null);
        if (hasAny) {
            await Actor.pushData({
                companySlug: req.userData.companySlug ?? null,
                companyName: null,
                positionSlug: req.userData.positionSlug ?? null,
                location: locationNameMdClean ?? null,
                locationIso: locationIsoMd ?? null,
                level: 'Median',
                base,
                stockPerYear: stock,
                bonus,
                yearsAtCompany: null,
                yearsExp: null,
                sourceUrl: req.url,
                scrapedAt: new Date().toISOString(),
                source: 'md',
            });
            pushed += 1;
            log.info(`Fetched via .md: ${req.url}`);
        } else {
            urlsForBrowser.push(req);
        }
    } catch (err) {
        log.debug(`MD fetch failed for ${req.url}, will use browser`, { message: err?.message });
        urlsForBrowser.push(req);
    }
}

if (urlsForBrowser.length > 0) {
    await crawler.run(urlsForBrowser);
}

await Actor.exit();
