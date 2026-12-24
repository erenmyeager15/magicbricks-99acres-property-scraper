import {
    districtCity, isIndianStateName, isKnownBareLocality, isKnownPortalCity, parseCityInput, stateMainCity, suggestMagicBricksCity,
} from './city-aliases.js';
import { PropertyFailureError } from './failures.js';

function rethrowTerminal(error: unknown): void {
    if (error instanceof PropertyFailureError && error.stopRun) throw error;
}

/** MagicBricks' own search box calls GET /mbutility/homepageAutoSuggest?searchtxt=<text>
 * (mb-home-web.js, verified live 10 Dec 2026). It knows every city, locality and
 * project the portal can search, so it replaces guessing from static tables. */
export const MAGICBRICKS_AUTOSUGGEST_URL = 'https://www.magicbricks.com/mbutility/homepageAutoSuggest?searchtxt=';
/** India Post's public PIN-code directory (verified 10 Dec 2026). */
export const INDIA_POST_PINCODE_URL = 'https://api.postalpincode.in/pincode/';

export interface LocationSuggestion {
    kind: 'city' | 'locality' | 'project';
    /** City, locality or project name. */
    name: string;
    city: string;
    locality: string | null;
    id: string;
    alias: boolean;
}

export interface ChosenLocation {
    city: string;
    locality: string | null;
}

export interface LocationLookup {
    suggest(text: string): Promise<unknown>;
    pincode?(pin: string): Promise<unknown>;
}

export type ResolutionMethod = 'static' | 'autosuggest' | 'state' | 'pincode' | 'typo' | 'unresolved';

export interface LocationResolution {
    input: string;
    /** Text to search ("Locality, City" or "City"); null when nothing can be searched. */
    searchText: string | null;
    method: ResolutionMethod;
    note: string | null;
}

const MAX_TEXT = 120;
const clean = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const norm = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
const tokens = (value: string) => norm(value).split(' ').filter(Boolean);
const usable = (value: string) => value.length > 0 && value.length <= MAX_TEXT && !/[<>{}\u0000-\u001f]/.test(value);

/** Parse the autosuggest JSON into cities, localities and projects. Landmarks,
 * sub-regions and state regions are dropped: they are not searchable cities. */
export function parseMagicSuggestions(value: unknown): LocationSuggestion[] {
    const map = (value as { locationMap?: Record<string, unknown> } | null)?.locationMap;
    if (!map || typeof map !== 'object') return [];
    const output: LocationSuggestion[] = [];
    const list = (entries: unknown) => Array.isArray(entries) ? entries as Array<Record<string, unknown>> : [];
    for (const item of list(map.LOCATION)) {
        const type = clean(item.suggestType);
        const result = clean(item.result);
        const id = clean(item.rfnum);
        if (type === 'city_name') {
            const name = clean(item.psmName) || result;
            if (usable(name)) output.push({ kind: 'city', name, city: name, locality: null, id, alias: false });
        } else if (type === 'lt' || type === 'lt_al') {
            const split = result.lastIndexOf(', ');
            if (split <= 0) continue;
            const name = clean(item.psmName) || result.slice(0, split);
            const city = clean(result.slice(split + 2));
            if (usable(name) && usable(city)) output.push({ kind: 'locality', name, city, locality: name, id, alias: type === 'lt_al' });
        }
    }
    for (const item of list(map.PROJECT)) {
        if (clean(item.suggestType) !== 'prj') continue;
        const parts = clean(item.result).split(', ').map(clean).filter(Boolean);
        if (parts.length < 2 || !parts.every(usable)) continue;
        output.push({ kind: 'project', name: parts[0], city: parts.at(-1)!, locality: parts.length > 2 ? parts.slice(1, -1).join(', ') : null,
            id: clean(item.rfnum), alias: false });
    }
    return output;
}

function tokenMatches(query: string, candidate: string): boolean {
    return query === candidate || (query.length >= 4 && candidate.startsWith(query)) || (candidate.length >= 4 && query.startsWith(candidate));
}

/** Every query word appears in the candidate ("Hinjewadi Phase 1" in
 * "Hinjewadi Rajiv Gandhi Infotech Park Phase 1"; "Electronic" in "Electronics"). */
function covers(candidate: string, query: string): boolean {
    const have = tokens(candidate);
    const want = tokens(query);
    return want.length > 0 && want.every(word => have.some(item => tokenMatches(word, item)));
}

/** 0: the hint names this city; 1: the portal city contains it ("Beyond Thane"
 * for "Thane"); 2: a different city. */
function cityRank(candidate: string, hint: string): number {
    const portalHint = parseCityInput('magicbricks', hint).city;
    if (norm(candidate) === norm(hint) || norm(candidate) === norm(portalHint)) return 0;
    return covers(candidate, portalHint) ? 1 : 2;
}

function inCity(items: LocationSuggestion[], hint: string | null): LocationSuggestion[] {
    if (!hint) return items;
    return [0, 1].flatMap(rank => items.filter(item => cityRank(item.city, hint) === rank));
}

/** Pick the single location the portal itself means by this text. Exact names
 * beat partial matches; for one name in several cities, the pair the portal
 * lists most often (localities plus projects) wins; ties keep portal order. */
export function chooseMagicLocation(text: string, hintCity: string | null, suggestions: LocationSuggestion[]): ChosenLocation | null {
    const query = norm(text);
    if (!query) return null;
    const localities = inCity(suggestions.filter(item => item.kind === 'locality'), hintCity);
    const projects = inCity(suggestions.filter(item => item.kind === 'project'), hintCity);
    const canonical = (item: LocationSuggestion): ChosenLocation => {
        // An alias (lt_al) shares its id with the portal's own locality name.
        const own = item.alias ? suggestions.find(other => other.kind === 'locality' && !other.alias && other.id && other.id === item.id) : undefined;
        return { city: item.city, locality: (own ?? item).name };
    };
    const support = (item: LocationSuggestion) => suggestions.filter(other => other.kind !== 'city'
        && other.locality !== null && norm(other.locality) === norm(item.name) && norm(other.city) === norm(item.city)).length;
    const best = (items: LocationSuggestion[]) => items.reduce<LocationSuggestion | null>(
        (top, item) => (top === null || support(item) > support(top) ? item : top), null);

    if (!hintCity) {
        const city = suggestions.find(item => item.kind === 'city' && norm(item.name) === query);
        if (city) return { city: city.name, locality: null };
    }
    const exactMatches = localities.filter(item => norm(item.name) === query);
    const topRank = hintCity && exactMatches.length ? Math.min(...exactMatches.map(item => cityRank(item.city, hintCity))) : null;
    const exact = best(topRank === null ? exactMatches : exactMatches.filter(item => cityRank(item.city, hintCity!) === topRank));
    if (exact) return canonical(exact);
    // "Ghodbunder Road Thane" or "Sector 62 Noida" typed without a comma.
    const withCity = localities.find(item => norm(`${item.name} ${item.city}`) === query);
    if (withCity) return canonical(withCity);
    const partial = localities.find(item => covers(item.name, text));
    if (partial) return canonical(partial);
    const project = projects.find(item => norm(item.name) === query);
    if (project) return project.locality ? { city: project.city, locality: project.locality } : { city: project.city, locality: null };
    if (!hintCity) {
        const cities = suggestions.filter(item => item.kind === 'city' && covers(item.name, text));
        if (cities.length === 1) return { city: cities[0].name, locality: null };
    }
    return null;
}

const searchTextFor = (location: ChosenLocation) => location.locality ? `${location.locality}, ${location.city}` : location.city;

interface PostOfficeLookup {
    offices: string[];
    district: string | null;
    state: string | null;
}

export function parsePincodeLookup(value: unknown): PostOfficeLookup | null {
    const first = Array.isArray(value) ? value[0] as Record<string, unknown> : null;
    if (!first || first.Status !== 'Success' || !Array.isArray(first.PostOffice)) return null;
    const offices = first.PostOffice as Array<Record<string, unknown>>;
    const names = [...new Set(offices.map(office => clean(office.Name)
        .replace(/\s+(?:S\.?O|B\.?O|H\.?O|G\.?P\.?O)\.?$/i, '').replace(/\s*\([^)]*\)\s*$/, '').trim())
        .filter(usable))];
    return { offices: names, district: clean(offices[0]?.District) || null, state: clean(offices[0]?.State) || null };
}

async function suggestionsFor(lookup: LocationLookup, text: string, cache: Map<string, Promise<LocationSuggestion[]>>) {
    const cacheKey = norm(text);
    if (!cache.has(cacheKey)) cache.set(cacheKey, lookup.suggest(text).then(parseMagicSuggestions));
    return cache.get(cacheKey)!;
}

/** Resolve what a user typed in the City field into text the portals can search.
 * Lookups only happen when static tables cannot answer; a failed lookup keeps the
 * original text, so the portal's own response still decides. */
export async function resolveLocationInput(raw: string, lookup: LocationLookup | null,
    cache = new Map<string, Promise<LocationSuggestion[]>>()): Promise<LocationResolution> {
    const input = clean(raw);
    const unchanged = (method: ResolutionMethod, note: string | null = null): LocationResolution => ({ input, searchText: input, method, note });
    const pin = input.replace(/\s+/g, '');

    if (/^\d{6}$/.test(pin)) return resolvePincode(input, pin, lookup, cache);
    if (norm(input) === 'india') {
        return { input, searchText: null, method: 'unresolved', note: '"India" is a country. Enter a city, such as "Mumbai", or a locality as "Locality, City".' };
    }

    const parsed = parseCityInput('magicbricks', input);
    const knownCity = isKnownPortalCity(parsed.city);
    // "मुंबई" is searched as "Mumbai"; Latin text keeps its own spelling.
    if (!parsed.locality && knownCity) {
        return /[^\x00-\x7F]/.test(input) ? { input, searchText: parsed.city, method: 'static', note: null } : unchanged('static');
    }
    if (parsed.locality && isKnownBareLocality(input)) return unchanged('static');
    const stateCity = parsed.locality ? null : stateMainCity(parsed.city);
    if (stateCity) {
        return { input, searchText: stateCity, method: 'state', note: `"${input}" is a state or region; searched its main property market, ${stateCity}.` };
    }
    if (!parsed.locality && isIndianStateName(parsed.city)) {
        return { input, searchText: null, method: 'unresolved', note: `"${input}" is a state, not a city. Enter a city in it instead.` };
    }
    if (!lookup) return unchanged('static');

    let suggestions: LocationSuggestion[];
    try {
        suggestions = await suggestionsFor(lookup, parsed.locality ?? parsed.city, cache);
    } catch (error) {
        rethrowTerminal(error);
        return unchanged('static', 'The location lookup was unavailable; searched the text as entered.');
    }
    if (parsed.locality) {
        // "Locality, City": keep the city and take the portal's spelling of the locality.
        const chosen = chooseMagicLocation(parsed.locality, parsed.city, suggestions);
        if (chosen) return { input, searchText: searchTextFor(chosen), method: 'autosuggest', note: null };
        if (knownCity) return unchanged('static', `MagicBricks does not list the locality "${parsed.locality}" in ${parsed.city}; it returns results for the whole city.`);
    }
    const chosen = chooseMagicLocation(parsed.locality ? `${parsed.locality} ${parsed.city}` : parsed.city, null, suggestions)
        ?? (parsed.locality ? chooseMagicLocation(parsed.locality, null, suggestions) : null);
    if (chosen) return { input, searchText: searchTextFor(chosen), method: 'autosuggest', note: null };
    const typo = suggestMagicBricksCity(parsed.city);
    if (typo) {
        return { input, searchText: parsed.locality ? `${parsed.locality}, ${typo}` : typo, method: 'typo',
            note: `"${parsed.city}" is not a MagicBricks city; searched the closest city, ${typo}.` };
    }
    return unchanged('unresolved', `MagicBricks did not recognise "${input}".`);
}

async function resolvePincode(input: string, pin: string, lookup: LocationLookup | null,
    cache: Map<string, Promise<LocationSuggestion[]>>): Promise<LocationResolution> {
    const failed = (detail: string): LocationResolution => ({ input, searchText: null, method: 'unresolved',
        note: `PIN code ${pin}: ${detail} Enter the city or "Locality, City" instead, or paste a portal results URL.` });
    if (!lookup?.pincode) return failed('the PIN-code lookup is not available.');
    let post: PostOfficeLookup | null;
    try { post = parsePincodeLookup(await lookup.pincode(pin)); }
    catch (error) { rethrowTerminal(error); return failed('the India Post PIN-code lookup did not answer.'); }
    if (!post) return failed('India Post does not list this PIN code.');
    const city = post.district ? districtCity(post.district) : null;
    for (const office of post.offices.slice(0, 3)) {
        if (city && norm(office) === norm(city)) break;
        try {
            const chosen = chooseMagicLocation(office, city ?? post.district, await suggestionsFor(lookup, office, cache));
            if (chosen?.locality) {
                return { input, searchText: searchTextFor(chosen), method: 'pincode', note: `PIN code ${pin} is ${chosen.locality}, ${chosen.city}.` };
            }
        } catch (error) { rethrowTerminal(error); break; }
    }
    if (city) return { input, searchText: city, method: 'pincode', note: `PIN code ${pin} is in ${post.district}; searched ${city}.` };
    if (post.district) {
        try {
            const chosen = chooseMagicLocation(post.district, null, await suggestionsFor(lookup, post.district, cache));
            if (chosen) return { input, searchText: searchTextFor(chosen), method: 'pincode', note: `PIN code ${pin} is in ${post.district}.` };
        } catch (error) { rethrowTerminal(error); /* fall through */ }
    }
    return failed(`its district${post.district ? ` (${post.district})` : ''} is not a MagicBricks city.`);
}
