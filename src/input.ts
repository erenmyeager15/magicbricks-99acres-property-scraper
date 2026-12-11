import type {
    ActorInput,
    NormalizedInput,
    PropertySource,
    SearchUrlDefinition,
    TransactionType,
} from './types.js';
import { PropertyFailureError } from './failures.js';
import { splitCityList } from './city-aliases.js';

function invalidInput(message: string): never {
    throw new PropertyFailureError({ category: 'INPUT_INVALID', message });
}

const DEFAULT_CITIES = ['Mumbai'];
const DEFAULT_PROXY: Record<string, unknown> = {
    useApifyProxy: true,
    apifyProxyGroups: ['RESIDENTIAL'],
    apifyProxyCountry: 'IN',
};
const MAX_CITIES = 20;
const MAX_RESULTS = 500;
const MAX_SEARCH_URLS = 10;
const MAGICBRICKS_CITY_RESULTS_PATH = /-in-([^/]+?)(?:-for-(?:sale|rent))?-pppf([rs])\/?$/i;

function titleFromSlug(value: string): string {
    return value
        .split(/[-_]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

function cityFromSearchUrl(url: URL, source: Exclude<PropertySource, 'both'>, fallbackCity: string): string {
    const queryCity = url.searchParams.get('cityName')
        ?? url.searchParams.get('city')
        ?? url.searchParams.get('city_name');
    if (queryCity?.trim()) return queryCity.replace(/\s+/g, ' ').trim();

    let decodedPath: string;
    try { decodedPath = decodeURIComponent(url.pathname); }
    catch { return invalidInput('Search URL path must contain valid URL-encoded characters.'); }
    const pathMatch = source === '99acres'
        ? decodedPath.match(/-in-([^/]+?)-ffid(?:-|\/|$)/i)
        : decodedPath.match(MAGICBRICKS_CITY_RESULTS_PATH)
            ?? decodedPath.match(/property-for-(?:sale|rent)-in-([^/?]+)/i)
            ?? decodedPath.match(/^\/new-projects[-/]([a-z][a-z-]*?)(?:-(?:residential|commercial)-projects)?\/?$/i)
            ?? decodedPath.match(/^\/propertydetails\/.*-in-([a-z][a-z-]*?)(?:&|$)/i);

    return pathMatch?.[1] ? titleFromSlug(pathMatch[1]) : fallbackCity;
}

function transactionFromSearchUrl(url: URL, source: Exclude<PropertySource, 'both'>): TransactionType {
    if (source === 'magicbricks') {
        const marker = url.pathname.match(MAGICBRICKS_CITY_RESULTS_PATH)?.[2]?.toLowerCase();
        if (marker) return marker === 'r' ? 'rent' : 'sale';
    }
    const routeType = url.pathname.match(/(?:^|[/-])for-(sale|rent)(?:[/-]|$)/i)?.[1]?.toLowerCase();
    if (routeType === 'sale' || routeType === 'rent') return routeType;

    // Keep the existing rental hint on generic routes. Campaign attribution is not a search filter.
    const rentalQuery = [...url.searchParams].some(([key, value]) => !/^utm_/i.test(key) && /\brent\b/i.test(`${key}=${value}`));
    return /\brent\b/i.test(url.pathname) || rentalQuery ? 'rent' : 'sale';
}

/** Listing and project pages hold one property, not a results list. Verified
 * 13 Nov 2026: a MagicBricks project page (-pdpid-) returns no listing cards. */
export function singlePageKind(url: URL, source: Exclude<PropertySource, 'both'>): 'listing' | 'project' | null {
    const path = url.pathname.toLowerCase();
    if (source === 'magicbricks') {
        if (/^\/propertydetails[/-]/.test(path)) return 'listing';
        if (/-pdpid-[a-z0-9]+/.test(path)) return 'project';
        return null;
    }
    if (/-spid-[a-z]?\d+/.test(path)) return 'listing';
    if (/-npxid-[a-z]?\d+/.test(path)) return 'project';
    return null;
}

/** MagicBricks /new-projects-Bangalore and 99acres /new-projects-in-mumbai-ffid
 * (also new-launch, under-construction and ready-to-move) list projects. */
export function isProjectDirectory(url: URL, source: Exclude<PropertySource, 'both'>): boolean {
    return source === 'magicbricks'
        ? /^\/new-projects(?:[-/]|$)/i.test(url.pathname)
        : /^\/[a-z-]*projects-in-[a-z0-9-]+-ffid(?:-page-\d+)?\/?$/i.test(url.pathname);
}

function searchUrlSource(url: URL): Exclude<PropertySource, 'both'> | null {
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'magicbricks.com' || hostname.endsWith('.magicbricks.com')) return 'magicbricks';
    if (hostname === '99acres.com' || hostname.endsWith('.99acres.com')) return '99acres';
    return null;
}

export function searchUrlStartPage(url: URL, source: Exclude<PropertySource, 'both'>): number {
    const pages = url.searchParams.getAll('page');
    const pathPage = source === '99acres'
        ? url.pathname.match(/-ffid-page-([^/]+)\/?$/i)?.[1] : undefined;
    if (pathPage !== undefined) pages.push(pathPage);
    if (pages.length === 0) return 1;

    const numbers = pages.map(value => /^\d+$/.test(value) ? Number(value) : NaN);
    if (numbers.some(page => !Number.isSafeInteger(page) || page < 1 || page > Number.MAX_SAFE_INTEGER - 20)
        || numbers.some(page => page !== numbers[0])) {
        invalidInput('Search URL starting page must be one positive integer, with matching path and query page values.');
    }
    return numbers[0];
}

function searchUrlValue(rawValue: unknown): string | null {
    if (typeof rawValue === 'string') return rawValue;
    if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)
        && typeof (rawValue as { url?: unknown }).url === 'string') {
        return (rawValue as { url: string }).url;
    }
    return null;
}

/** MagicBricks city landing pages (/property-for-sale-rent-in-Mumbai/residential-real-estate-Mumbai)
 * are overviews without result cards (live, 10 Dec 2026). Search that city's results instead. */
export function magicCityLandingSearch(url: URL, fallback: TransactionType): URL | null {
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return null; }
    const city = path.match(/^\/property-for-sale-rent-in-([^/]+)\/(?:premium-)?residential-real-estate(?:-[^/]*)?\/?$/i)?.[1];
    if (!city?.trim()) return null;
    const category = url.searchParams.get('category')?.toUpperCase();
    const type = category === 'R' ? 'rent' : category === 'S' ? 'sale' : fallback;
    const name = city.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
    return new URL(`https://www.magicbricks.com/property-for-${type}/residential-real-estate?cityName=${encodeURIComponent(name)}`);
}

/** One unusable entry no longer fails the others: it is skipped and named in
 * the notes. Blank list-editor rows are ignored. Only when nothing usable is
 * left does the first entry's error fail the run, before any request. */
function normalizeSearchUrls(value: unknown, fallbackCity: string, fallbackTransaction: TransactionType, notes: string[]): SearchUrlDefinition[] {
    if (value === undefined || value === null) return [];
    const values = (Array.isArray(value) ? value : [value]).filter(item => item !== null && item !== undefined
        && !(typeof searchUrlValue(item) === 'string' && !searchUrlValue(item)!.trim()));
    if (values.length > MAX_SEARCH_URLS) notes.push(`Searched the first ${MAX_SEARCH_URLS} of ${values.length} search URLs.`);

    const seen = new Set<string>();
    const output: SearchUrlDefinition[] = [];
    const errors: PropertyFailureError[] = [];

    for (const rawValue of values.slice(0, MAX_SEARCH_URLS)) {
        try {
            const search = normalizeSearchUrl(rawValue, fallbackCity, fallbackTransaction);
            if (seen.has(search.url)) continue;
            seen.add(search.url);
            output.push(search);
        } catch (error) {
            if (!(error instanceof PropertyFailureError)) throw error;
            errors.push(error);
        }
    }
    if (output.length === 0 && errors.length > 0) throw errors[0];
    if (errors.length > 0) {
        notes.push(`Skipped ${errors.length} search URL${errors.length === 1 ? '' : 's'}: ${[...new Set(errors.map(error => error.message))].join(' ')}`);
    }
    return output;
}

function normalizeSearchUrl(rawValue: unknown, fallbackCity: string, fallbackTransaction: TransactionType): SearchUrlDefinition {
    const rawUrl = searchUrlValue(rawValue);
    if (!rawUrl?.trim()) {
        invalidInput('Each searchUrls item must be a URL string or an object containing a URL string.');
    }
    if (rawUrl.length > 2_048) invalidInput('Each searchUrls item must be 2,048 characters or fewer.');

    // "www.magicbricks.com/..." copied without the scheme is still a portal URL.
    let text = rawUrl.trim().replace(/^["'<\s]+|["'>\s]+$/g, '');
    if (/^(?:[a-z0-9-]+\.)?(?:magicbricks|99acres)\.com(?:[/?#]|$)/i.test(text)) text = `https://${text}`;
    let url: URL;
    try {
        url = new URL(text);
    } catch {
        invalidInput('Invalid search URL. Each searchUrls item must be a complete public portal URL.');
    }

    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
        invalidInput('Search URL must be a standard public HTTPS URL without credentials or a custom port.');
    }

    const source = searchUrlSource(url);
    if (!source) invalidInput('Search URL must use magicbricks.com or 99acres.com.');
    if (source === 'magicbricks') url = magicCityLandingSearch(url, fallbackTransaction) ?? url;
    // /new-projects/Bangalore-Residential-projects has no project list markup
    // (live, 10 Dec 2026); /new-projects-Bangalore lists the same projects.
    const residentialProjects = source === 'magicbricks' ? url.pathname.match(/^\/new-projects\/([a-z][a-z-]*?)-residential-projects\/?$/i)?.[1] : undefined;
    if (residentialProjects) url = new URL(`https://www.magicbricks.com/new-projects-${residentialProjects}`);
    // Live 10 Dec 2026: listing, project and new-projects pages carry their
    // data as JSON-LD or page state, so they are read once instead of rejected.
    const pageKind = singlePageKind(url, source) ?? (isProjectDirectory(url, source) ? 'projects' : undefined);
    searchUrlStartPage(url, source);

    url.protocol = 'https:';
    url.hash = '';
    const normalizedUrl = url.toString();
    const city = cityFromSearchUrl(url, source, fallbackCity);

    return {
        source,
        transactionType: transactionFromSearchUrl(url, source),
        city,
        citySlug: city.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom-search',
        url: normalizedUrl,
        ...(pageKind ? { pageKind } : {}),
    };
}

const MONEY_UNITS: Record<string, number> = {
    '': 1, k: 1_000, thousand: 1_000, l: 100_000, lac: 100_000, lacs: 100_000, lakh: 100_000, lakhs: 100_000,
    cr: 10_000_000, crs: 10_000_000, crore: 10_000_000, crores: 10_000_000,
};

/** API clients send "50 lakh", "1.5 Cr" or "₹25,000"; the form sends integers. */
function normalizeMoneyFilter(value: unknown, field: string): number | null {
    if (value === null || value === undefined || value === '') return null;
    let parsed = NaN;
    if (typeof value === 'number') parsed = value;
    else {
        const text = String(value).toLowerCase().replace(/₹|\binr\b|\brs\.?/g, '').replace(/,/g, '').replace(/\s+/g, ' ').trim();
        const match = text.match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/);
        if (match && MONEY_UNITS[match[2]] !== undefined) parsed = Math.round(Number(match[1]) * MONEY_UNITS[match[2]]);
    }
    if (!Number.isFinite(parsed) || parsed < 0) {
        invalidInput(`${field} must be a non-negative INR amount, such as 5000000 or "50 lakh".`);
    }
    return parsed;
}

function normalizeProxyConfiguration(input: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!input) return { ...DEFAULT_PROXY };
    const configuration = { ...input };
    if (configuration.useApifyProxy !== undefined && typeof configuration.useApifyProxy !== 'boolean') {
        invalidInput('proxyConfiguration.useApifyProxy must be true or false.');
    }
    if (configuration.proxyUrls !== undefined) {
        if (!Array.isArray(configuration.proxyUrls)) invalidInput('proxyUrls must be a list of HTTP or HTTPS proxy URLs.');
        if (configuration.proxyUrls.length === 0) {
            // An empty editor list is not a custom route. Preserve the explicit
            // Apify/off selection; do not infer permission to buy proxy traffic.
            if (configuration.useApifyProxy === undefined) {
                invalidInput('Empty proxyUrls requires an explicit useApifyProxy choice: true for Apify Proxy, or false for no proxy.');
            }
            delete configuration.proxyUrls;
        } else {
            for (const value of configuration.proxyUrls) {
                let url: URL;
                try {
                    if (typeof value !== 'string' || !value.trim()) throw new Error();
                    url = new URL(value);
                    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error();
                } catch {
                    invalidInput('proxyUrls must contain complete HTTP or HTTPS proxy URLs; blank and null entries are not supported.');
                }
            }
            return configuration;
        }
    }
    if (configuration.useApifyProxy === false) return configuration;
    const groups = requestedApifyGroups(configuration);
    const hasCountry = configuration.apifyProxyCountry !== undefined || configuration.countryCode !== undefined;
    if (groups.length === 0) {
        // Automatic or unset. Apify's automatic pool is datacenter, which both
        // portals reject with HTTP 403 (verified 11 Dec 2026), so keep Residential.
        return { ...configuration, useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'],
            apifyProxyCountry: hasCountry ? configuration.apifyProxyCountry ?? configuration.countryCode : 'IN' };
    }
    // India is added only for Residential. A datacenter group with country IN
    // has no IPs: Apify Proxy cancels every request (verified 11 Dec 2026).
    return { ...configuration, useApifyProxy: true,
        ...(!hasCountry && groups.some(group => group.toUpperCase() === 'RESIDENTIAL') ? { apifyProxyCountry: 'IN' } : {}) };
}

/** The proxy groups the SDK will use: non-empty legacy `groups` take precedence. */
export function requestedApifyGroups(configuration: Record<string, unknown> | undefined): string[] {
    const legacy = Array.isArray(configuration?.groups) && configuration.groups.length > 0 ? configuration.groups : null;
    const groups = legacy ?? (Array.isArray(configuration?.apifyProxyGroups) ? configuration.apifyProxyGroups : []);
    return groups.map(group => String(group).trim()).filter(Boolean);
}

function normalizeCities(value: unknown, notes: string[]): string[] {
    if (value === undefined || value === null) return DEFAULT_CITIES;
    const values = Array.isArray(value) ? value : [value];
    const texts: string[] = [];
    for (const item of values) {
        if (typeof item === 'string') texts.push(item);
        // A PIN code sent as a JSON number by an API client.
        else if (typeof item === 'number' && Number.isInteger(item) && item >= 100_000 && item <= 999_999) texts.push(String(item));
        else invalidInput('cities must contain Indian city names.');
    }
    const entries: string[] = [];
    for (const text of texts.flatMap(item => item.split(/[\r\n;]+/))) {
        const entry = text.replace(/\s+/g, ' ').trim();
        if (!entry) continue;
        const parts = splitCityList(entry);
        if (parts.length > 1) notes.push(`Searched "${entry}" as ${parts.length} separate cities.`);
        entries.push(...parts);
    }
    const unique = [...new Set(entries)];
    if (unique.length > MAX_CITIES) notes.push(`Searched the first ${MAX_CITIES} of ${unique.length} cities.`);
    const cities = unique.slice(0, MAX_CITIES);
    return cities.length ? cities : DEFAULT_CITIES;
}

/** "MagicBricks", "99Acres" or "Both portals" from API clients and AI agents. */
function normalizeSource(value: unknown): PropertySource {
    const text = typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
    if (/^(?:99acres?|ninetynineacres)(?:com)?$/.test(text)) return '99acres';
    if (/^(?:both|bothportals|all|allportals|magicbricks(?:and)?99acres|99acres(?:and)?magicbricks)$/.test(text)) return 'both';
    return 'magicbricks';
}

function normalizeTransaction(value: unknown): TransactionType {
    const text = typeof value === 'string' ? value.toLowerCase().replace(/[^a-z]/g, '') : '';
    return /^(?:r|rent|rental|rentals|lease|forrent|tolet)$/.test(text) ? 'rent' : 'sale';
}

function hasSuppliedValues(value: unknown): boolean {
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'string') return value.trim().length > 0;
    return value !== undefined && value !== null;
}

export function normalizeInput(input: ActorInput | null): NormalizedInput {
    if (input !== null && (typeof input !== 'object' || Array.isArray(input))) invalidInput('Actor input must be a JSON object.');
    if (input?.monitorStoreName !== undefined && input.monitorStoreName !== null && typeof input.monitorStoreName !== 'string') {
        invalidInput('monitorStoreName must be a text name, or omitted to disable monitoring.');
    }
    if (input?.proxyConfiguration !== undefined && input.proxyConfiguration !== null
        && (typeof input.proxyConfiguration !== 'object' || Array.isArray(input.proxyConfiguration))) {
        invalidInput('proxyConfiguration must be a proxy configuration object.');
    }
    const notes: string[] = [];
    const source = normalizeSource(input?.source);
    const transactionType = normalizeTransaction(input?.transactionType);
    if (input?.city !== undefined && input.city !== null && typeof input.city !== 'string') {
        invalidInput('city must be an Indian city name.');
    }
    const normalizedCities = normalizeCities(hasSuppliedValues(input?.cities) ? input?.cities : input?.city, notes);
    const suppliedSearchUrls = hasSuppliedValues(input?.searchUrls)
        ? input?.searchUrls : input?.searchUrl ?? input?.startUrls;
    // PIN codes, states and unlisted localities in the City field are resolved
    // per entry by location-resolver.ts, so one of them cannot fail the whole run.
    const searchUrls = normalizeSearchUrls(suppliedSearchUrls, normalizedCities[0], transactionType, notes);
    let minPrice = normalizeMoneyFilter(input?.minPrice, 'minPrice');
    let maxPrice = normalizeMoneyFilter(input?.maxPrice, 'maxPrice');

    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
        // The two fields were filled the wrong way round; the range itself is clear.
        [minPrice, maxPrice] = [maxPrice, minPrice];
        notes.push(`minPrice was greater than maxPrice, so the two were swapped: INR ${minPrice} to INR ${maxPrice}.`);
    }

    const rawMaxResults = input?.maxResults ?? input?.maxItems ?? 1;
    const requestedMaxResults = typeof rawMaxResults === 'number' ? rawMaxResults
        : Number.parseInt(String(rawMaxResults).replace(/[,\s]/g, ''), 10);
    const maxResults = Number.isFinite(requestedMaxResults)
        ? Math.min(Math.max(Math.floor(requestedMaxResults), 1), MAX_RESULTS)
        : 1;
    const monitorStoreName = input?.monitorStoreName?.trim() || null;
    if (monitorStoreName && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(monitorStoreName)) {
        invalidInput('monitorStoreName must be 1-63 letters, numbers, underscores or hyphens.');
    }
    const priceChangeThresholdPercent = input?.priceChangeThresholdPercent ?? 5;
    if (typeof priceChangeThresholdPercent !== 'number' || !Number.isFinite(priceChangeThresholdPercent)
        || priceChangeThresholdPercent < 0 || priceChangeThresholdPercent > 100) {
        invalidInput('priceChangeThresholdPercent must be a number between 0 and 100.');
    }

    return {
        searchUrls,
        source,
        transactionType,
        cities: normalizedCities,
        minPrice,
        maxPrice,
        maxResults,
        proxyConfiguration: normalizeProxyConfiguration(input?.proxyConfiguration),
        monitorStoreName,
        priceChangeThresholdPercent,
        inputNotes: notes,
    };
}
