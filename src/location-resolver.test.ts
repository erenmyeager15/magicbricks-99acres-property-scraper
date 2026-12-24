import assert from 'node:assert/strict';
import test from 'node:test';
import { Response, type fetch } from 'undici';
import { parseCityInput } from './city-aliases.js';
import { chooseMagicLocation, parseMagicSuggestions, parsePincodeLookup, resolveLocationInput, type LocationLookup } from './location-resolver.js';
import { buildJobs, fetchHtml, fetchLocationSuggestions, fetchPincodeLookup, scrapeProperties, type PropertyScrapeRuntime } from './routes.js';
import { normalizeInput } from './input.js';
import { PropertyFailureError } from './failures.js';
import type { PropertyRecord } from './types.js';

// Shapes copied from live /mbutility/homepageAutoSuggest responses (10 Dec 2026).
const loc = (suggestType: string, result: string, rfnum: string, psmName: string) => ({
    result, state: '520', stateName: '', city: '4442', rfnum, suggestType, latitude: '19.25', longitude: '72.97', devName: '', psmName, localityId: '',
});
const prj = (result: string, rfnum: string) => ({ result, suggestType: 'prj', city: '4442', rfnum });
const suggest = (location: object[], project: object[] = []) => ({ locationMap: { LOCATION: location, PROJECT: project }, landmarkMap: {} });

const FIXTURES: Record<string, unknown> = {
    'ghodbunder road': suggest([
        loc('lt', 'Ghodbunder Road, Mumbai', '161479', 'Ghodbunder Road'),
        loc('lt', 'Ghodbunder Road, Thane', '84287', 'Ghodbunder Road'),
        loc('lt_al', 'Ghodbunder Road, Thane', '84287', 'Ghodbunder Road'),
    ], [prj('nova d1, Ghodbunder Road, Thane', '5420391'), prj('db parkwoods tower d5, Ghodbunder Road, Thane', '5250979')]),
    kokapet: suggest([
        loc('lt', 'Kokapet, Hyderabad', '87659', 'Kokapet'),
        loc('lt_pg', 'Kokapet One, Hyderabad', '165013-Kokapet One', 'Kokapet One, Hyderabad'),
    ]),
    'hinjewadi phase 1': suggest([
        loc('lt_al', 'Hinjewadi Rajiv Gandhi Infotech Park Phase 1, Pune', '108434', 'Hinjewadi Rajiv Gandhi Infotech Park Phase 1'),
        loc('lt', 'Phase 1 Hinjewadi Rajiv Gandhi Infotech Park, Pune', '108434', 'Phase 1 Hinjewadi Rajiv Gandhi Infotech Park'),
    ]),
    'greater noida west': suggest([
        loc('lt_al', 'Greater Noida West, Greater Noida', '93788', 'Greater Noida West'),
        loc('lt_al', 'Greater Noida West, Noida', '88450', 'Greater Noida West'),
        loc('lt', 'Greater Noida West Link Road, Greater Noida', '170528', 'Greater Noida West Link Road'),
    ]),
    'electronic city phase 1': suggest([loc('lt', 'Phase 1 Electronics City, Bangalore', '102724', 'Phase 1 Electronics City')]),
    'sector 62 noida': suggest([
        loc('lt_pg', 'Sector 62 Noida, Noida', '80120-Sector 62 Noida', 'Sector 62 Noida, Noida'),
        loc('lt', 'Sector 62, Noida', '70297', 'Sector 62'),
        loc('lt', 'Sector 62A, Noida', '101041', 'Sector 62A'),
    ]),
    'lodha amara': suggest([], [prj('lodha amara tower 24 and 25, Thane West, Thane', '5442291'), prj('lodha amara, Kolshet Road, Thane', '5091523')]),
    banglore: suggest([loc('lt_pg', 'The Banglore Hospital, Bangalore', '154887-The Banglore Hospital', 'The Banglore Hospital, Bangalore')]),
    whitefield: suggest([
        loc('lt', 'Whitefield, Bangalore', '88527', 'Whitefield'),
        loc('lt', 'Whitefield Hoskote Road, Bangalore', '107244', 'Whitefield Hoskote Road'),
    ]),
    'andheri west': suggest([loc('lt', 'Andheri West, Mumbai', '60018', 'Andheri West')]),
    'noida sector 19': { locationMap: {}, landmarkMap: {} },
    'xyz nagar': { locationMap: {}, landmarkMap: {} },
    'nowhere town': { locationMap: {}, landmarkMap: {} },
    maharashtra: suggest([loc('lt', 'Maharashtra State Highway 111, Pune', '169320', 'Maharashtra State Highway 111')]),
};

const POST: Record<string, unknown> = {
    400601: [{ Status: 'Success', PostOffice: [{ Name: 'Thane', District: 'Thane', State: 'Maharashtra' }, { Name: 'Thane Bazar', District: 'Thane', State: 'Maharashtra' }] }],
    560066: [{ Status: 'Success', PostOffice: [{ Name: 'Whitefield', District: 'Bangalore', State: 'Karnataka' }, { Name: 'Kadugodi S.O', District: 'Bangalore', State: 'Karnataka' }] }],
    201301: [{ Status: 'Success', PostOffice: [{ Name: 'Noida Sector 19', District: 'Gautam Buddha Nagar', State: 'Uttar Pradesh' }] }],
    999999: [{ Status: 'Error', PostOffice: null }],
};

function fakeLookup() {
    const calls: string[] = [];
    const lookup: LocationLookup = {
        suggest: async text => {
            calls.push(text);
            const fixture = FIXTURES[text.toLowerCase()];
            if (!fixture) throw new Error(`unexpected lookup for ${text}`);
            return fixture;
        },
        pincode: async pin => { calls.push(`pin:${pin}`); return POST[pin]; },
    };
    return { lookup, calls };
}

const searched = async (text: string) => (await resolveLocationInput(text, fakeLookup().lookup)).searchText;

test('autosuggest JSON keeps cities, localities and projects but drops landmarks and regions', () => {
    const rows = parseMagicSuggestions(suggest([
        { result: 'Mumbai', suggestType: 'city_name', rfnum: '4320', psmName: 'Mumbai' },
        { result: 'Mumbai Metropolitan Region', suggestType: 'state_name', rfnum: '25201', psmName: 'Mumbai Metropolitan Region' },
        { result: 'Mumbai-Western Mumbai', suggestType: 'sub', rfnum: '1001043', psmName: 'Western Mumbai' },
        loc('lt', 'Ghodbunder Road, Thane', '84287', 'Ghodbunder Road'),
        loc('lt_pg', 'Thane Railway Station, Thane', '140374-Thane Railway Station', 'Thane Railway Station, Thane'),
        { result: '<script>, Pune', suggestType: 'lt', rfnum: '1', psmName: '<script>' },
    ], [prj('nova d1, Ghodbunder Road, Thane', '5420391')]));
    assert.deepEqual(rows.map(row => `${row.kind}:${row.name}:${row.locality}:${row.city}`), [
        'city:Mumbai:null:Mumbai', 'locality:Ghodbunder Road:Ghodbunder Road:Thane', 'project:nova d1:Ghodbunder Road:Thane',
    ]);
    assert.deepEqual(parseMagicSuggestions('<html>Access Denied</html>'), []);
    assert.deepEqual(parseMagicSuggestions({ locationMap: {}, landmarkMap: {} }), []);
});

test('bare localities, unlisted cities and project names resolve to a searchable place', async () => {
    assert.equal(await searched('Kokapet'), 'Kokapet, Hyderabad');
    // Thane is listed with more localities and projects than the Mumbai namesake.
    assert.equal(await searched('Ghodbunder Road'), 'Ghodbunder Road, Thane');
    assert.equal(await searched('Ghodbunder Road, Mumbai'), 'Ghodbunder Road, Mumbai');
    assert.equal(await searched('Greater Noida West'), 'Greater Noida West, Greater Noida');
    assert.equal(await searched('Electronic City Phase 1'), 'Phase 1 Electronics City, Bangalore');
    assert.equal(await searched('Sector 62 Noida'), 'Sector 62, Noida');
    assert.equal(await searched('Lodha Amara'), 'Kolshet Road, Thane');
});

test('a "Locality, City" entry takes the portal spelling of the locality', async () => {
    // MagicBricks silently ignores an unknown Locality and returns the whole city (live, 10 Dec 2026).
    assert.equal(await searched('Hinjewadi Phase 1, Pune'), 'Phase 1 Hinjewadi Rajiv Gandhi Infotech Park, Pune');
    assert.equal(await searched('Andheri West, Mumbai'), 'Andheri West, Mumbai');
    const unknown = await resolveLocationInput('Xyz Nagar, Pune', fakeLookup().lookup);
    assert.equal(unknown.searchText, 'Xyz Nagar, Pune');
    assert.match(unknown.note ?? '', /does not list the locality "Xyz Nagar" in Pune/);
});

test('known cities, verified bare localities and states need no lookup', async () => {
    const { lookup, calls } = fakeLookup();
    for (const text of ['Mumbai', 'bengaluru', 'Bokaro Steel City', 'Mira Road', 'Delhi', 'Beyond Thane']) {
        assert.equal((await resolveLocationInput(text, lookup)).method, 'static', text);
    }
    const state = await resolveLocationInput('Maharashtra', lookup);
    assert.deepEqual([state.searchText, state.method], ['Mumbai', 'state']);
    assert.match(state.note ?? '', /state or region; searched its main property market, Mumbai/);
    assert.equal((await resolveLocationInput('NCR', lookup)).searchText, 'New Delhi');
    const noCity = await resolveLocationInput('Sikkim', lookup);
    assert.deepEqual([noCity.searchText, noCity.method], [null, 'unresolved']);
    assert.equal((await resolveLocationInput('India', lookup)).searchText, null);
    assert.deepEqual(calls, []);
});

test('"City" is dropped only when the rest is a known city', () => {
    assert.equal(parseCityInput('magicbricks', 'Bokaro Steel City').city, 'Bokaro Steel City');
    assert.equal(parseCityInput('magicbricks', 'Mumbai City').city, 'Mumbai');
    assert.equal(parseCityInput('magicbricks', 'Pune City').city, 'Pune');
    assert.equal(parseCityInput('magicbricks', 'Bangalore Urban').city, 'Bangalore');
    assert.equal(parseCityInput('magicbricks', 'Nashik District').city, 'Nashik');
});

test('a misspelt city is corrected only after the portal has no match for it', async () => {
    const typo = await resolveLocationInput('Banglore', fakeLookup().lookup);
    assert.deepEqual([typo.searchText, typo.method], ['Bangalore', 'typo']);
    const nothing = await resolveLocationInput('Nowhere Town', fakeLookup().lookup);
    assert.deepEqual([nothing.searchText, nothing.method], ['Nowhere Town', 'unresolved']);
    // A failed lookup proves nothing: search the text as entered and let the portal decide.
    const offline = await resolveLocationInput('Banglore', { suggest: async () => { throw new Error('HTTP 403'); } });
    assert.deepEqual([offline.searchText, offline.method], ['Banglore', 'static']);
    assert.equal(await resolveLocationInput('Kokapet', null).then(item => item.searchText), 'Kokapet');
});

test('PIN codes resolve through India Post and the portal', async () => {
    const { lookup, calls } = fakeLookup();
    const thane = await resolveLocationInput('400601', lookup);
    assert.deepEqual([thane.searchText, thane.method], ['Thane', 'pincode']);
    assert.deepEqual(calls, ['pin:400601'], 'a post office named after its city needs no portal lookup');
    assert.equal((await resolveLocationInput('560066', lookup)).searchText, 'Whitefield, Bangalore');
    assert.equal((await resolveLocationInput('201301', lookup)).searchText, 'Noida');
    const unknown = await resolveLocationInput('999999', lookup);
    assert.equal(unknown.searchText, null);
    assert.match(unknown.note ?? '', /PIN code 999999: India Post does not list this PIN code/);
    const offline = await resolveLocationInput('560066', { suggest: lookup.suggest });
    assert.equal(offline.searchText, null);
    assert.deepEqual(parsePincodeLookup([{ Status: 'Success', PostOffice: [{ Name: 'Kadugodi S.O', District: 'Bangalore' }] }])?.offices, ['Kadugodi']);
});

test('ties prefer exact names, then the most-listed pair, then portal order', () => {
    const rows = parseMagicSuggestions(FIXTURES['greater noida west']);
    assert.deepEqual(chooseMagicLocation('Greater Noida West', 'Noida', rows), { city: 'Noida', locality: 'Greater Noida West' });
    assert.deepEqual(chooseMagicLocation('Greater Noida West', null, rows), { city: 'Greater Noida', locality: 'Greater Noida West' });
    assert.equal(chooseMagicLocation('Kokapet', 'Pune', parseMagicSuggestions(FIXTURES.kokapet)), null);
});

test('resolved entries build portal URLs and keep the original text as cityQuery', () => {
    const input = normalizeInput({ source: 'both', cities: ['Kokapet', 'India', 'Kokapet, Hyderabad'], maxResults: 2 });
    const resolutions = new Map([
        ['Kokapet', { searchText: 'Kokapet, Hyderabad' }],
        ['India', { searchText: null }],
        ['Kokapet, Hyderabad', { searchText: 'Kokapet, Hyderabad' }],
    ]);
    const jobs = buildJobs(input, ['magicbricks', '99acres'], resolutions).filter(job => job.page === 1);
    assert.equal(jobs.length, 2, 'unresolved entries get no jobs; one place is searched once');
    assert.match(jobs.find(job => job.source === 'magicbricks')!.url, /cityName=Hyderabad&Locality=Kokapet(?:&|$)/);
    assert.match(jobs.find(job => job.source === '99acres')!.url, /\/property-in-hyderabad-ffid$/);
    assert.ok(jobs.every(job => job.cityQuery === 'Kokapet' && job.city === 'Kokapet, Hyderabad'));
});

function card(locality: string, city: string, id: number): string {
    const url = `https://www.magicbricks.com/propertyDetails/2-BHK-1200-Sq-ft-Multistorey-Apartment-FOR-Sale-${locality.replace(/ /g, '-')}-in-${city}&amp;id=${id}`;
    return `<div class="mb-srp__card"><a href="${url}"><h2>2 BHK Flat for Sale in ${locality}, ${city}</h2></a>`
        + '<div>₹ 85 Lac ₹ 7,083 per sqft</div><div>Carpet Area 1200 sqft</div></div>';
}

function harness(options: { direct?: boolean; failDirectLookup?: boolean } = {}) {
    const rows: PropertyRecord[] = [];
    const urls: string[] = [];
    const proxies: unknown[] = [];
    const lookups: Array<{ text: string; proxied: boolean }> = [];
    const values = new Map<string, unknown>();
    const statuses: string[] = [];
    const runtime: PropertyScrapeRuntime = {
        createProxy: async configuration => { proxies.push(configuration); return { newUrl: async () => 'http://127.0.0.1:9999' }; },
        remainingChargeCount: () => Infinity,
        fetchPage: async (url, proxy, fetchOptions) => fetchHtml(url, proxy, fetchOptions, {
            fetch: (async () => {
                urls.push(url);
                const locality = new URL(url).searchParams.get('Locality')?.replace(/-/g, ' ') ?? 'Baner';
                const city = new URL(url).searchParams.get('cityName') ?? 'Pune';
                return new Response(card(locality, city, 101) + card(locality, city, 102));
            }) as typeof fetch,
            delay: async () => {},
        }),
        pushRecord: async row => { rows.push(row); return { chargedCount: 1, eventChargeLimitReached: false }; },
        setValue: async (key, value) => { values.set(key, structuredClone(value)); },
        setStatus: async message => { statuses.push(message); },
        saveMonitor: async () => {},
        wait: async () => {},
        fetchLocationSuggestions: async (text, proxy) => {
            lookups.push({ text, proxied: Boolean(proxy) });
            if (options.failDirectLookup && !proxy) throw new Error('HTTP 403');
            const fixture = FIXTURES[text.toLowerCase()];
            if (!fixture) throw new Error(`unexpected lookup for ${text}`);
            return fixture;
        },
    };
    const input = (cities: string[]) => ({ source: 'magicbricks' as const, cities, maxResults: 2,
        ...(options.direct ? { proxyConfiguration: { useApifyProxy: false } } : {}) });
    return { runtime, rows, urls, proxies, lookups, statuses, input, summary: () => values.get('RUN_SUMMARY') as Record<string, unknown> };
}

test('a bare locality typed as the city is searched in its portal city instead of failing with HTTP 500', async () => {
    const check = harness();
    await scrapeProperties(check.input(['Kokapet']), check.runtime);
    assert.equal(check.urls.length, 1);
    assert.match(check.urls[0], /cityName=Hyderabad&Locality=Kokapet(?:&|$)/);
    assert.equal(check.rows.length, 2);
    assert.ok(check.rows.every(row => row.cityQuery === 'Kokapet' && row.city === 'Hyderabad'));
    assert.deepEqual(check.summary().locationResolutions,
        [{ input: 'Kokapet', searched: 'Kokapet, Hyderabad', method: 'autosuggest', note: null }]);
});

test('an unsearchable entry is skipped and named while the other cities still run', async () => {
    const check = harness();
    await scrapeProperties(check.input(['India', 'Pune']), check.runtime);
    assert.equal(check.rows.length, 2);
    assert.ok(check.urls.every(url => /cityName=Pune(?:&|$)/.test(url)));
    assert.match(check.statuses.at(-1) ?? '', /^Saved 2 property listings\. "India" is a country/);

    const only = harness();
    await assert.rejects(scrapeProperties(only.input(['India']), only.runtime), (error: unknown) => error instanceof PropertyFailureError
        && error.info.category === 'INPUT_INVALID' && /"India" is a country.*No listings were saved and none were charged/.test(error.message));
    assert.deepEqual(only.urls, [], 'no portal page is requested for an input that cannot be searched');
    assert.equal(only.summary().stopReason, 'INPUT_INVALID');
});

test('a failed direct location lookup never initializes a paid route', async () => {
    const check = harness({ direct: true, failDirectLookup: true });
    await scrapeProperties(check.input(['Kokapet']), check.runtime);
    assert.deepEqual(check.lookups, [{ text: 'Kokapet', proxied: false }]);
    assert.deepEqual(check.proxies, []);
    assert.equal((check.summary().connection as { effective: string }).effective, 'direct');
});

test('known cities make no lookup request', async () => {
    const check = harness();
    await scrapeProperties(check.input(['Pune', 'Mumbai, Maharashtra']), check.runtime);
    assert.deepEqual(check.lookups, []);
    assert.deepEqual(check.summary().locationResolutions, []);
});

for (const unset of [undefined, '', '   '] as const) {
    test(`a configured location proxy returning ${JSON.stringify(unset)} must not send direct traffic`, async () => {
        let requests = 0;
        let selections = 0;
        const fakeFetch = (async () => {
            requests += 1;
            return new Response('{}');
        }) as typeof fetch;
        // Test the actual lookup path without portal access or real credentials.
        await assert.rejects(fetchLocationSuggestions('Kokapet', { newUrl: async () => {
            selections += 1;
            return unset as string;
        } }, fakeFetch), error => error instanceof PropertyFailureError
            && error.info.category === 'PROXY_CONFIGURATION');
        assert.equal(selections, 1);
        assert.equal(requests, 0);
    });
}

test('the caller can explicitly use a direct location lookup', async () => {
    let requests = 0;
    const fakeFetch = (async (_url, options: { dispatcher?: unknown }) => {
        assert.equal(options.dispatcher, undefined);
        requests += 1;
        return new Response('{}');
    }) as typeof fetch;
    assert.deepEqual(await fetchLocationSuggestions('Kokapet', undefined, fakeFetch), {});
    assert.equal(requests, 1);
});

test('postcode lookup uses the chosen proxy, including the blank-proxy fail-closed check', async () => {
    let requests = 0;
    const fakeFetch = (async (_url, options: { dispatcher?: unknown }) => {
        assert.ok(options.dispatcher);
        requests += 1;
        return new Response('{}');
    }) as typeof fetch;
    assert.deepEqual(await fetchPincodeLookup('560001', { newUrl: async () => 'http://127.0.0.1:9999' }, fakeFetch), {});
    await assert.rejects(fetchPincodeLookup('560001', { newUrl: async () => '' }, fakeFetch),
        error => error instanceof PropertyFailureError && error.info.category === 'PROXY_CONFIGURATION');
    assert.equal(requests, 1);
});

test('location lookup rejects proxy auth once, without replacing the selected route', async () => {
    let requests = 0;
    const fakeFetch = (async () => { requests += 1; return new Response('Forbidden', { status: 407 }); }) as typeof fetch;
    await assert.rejects(fetchLocationSuggestions('Kokapet', { newUrl: async () => 'http://127.0.0.1:9999' }, fakeFetch),
        error => error instanceof PropertyFailureError && error.stopRun && error.info.category === 'PROXY_AUTHENTICATION');
    assert.equal(requests, 1);
});

test('location verification pages are terminal and never retried', async () => {
    let requests = 0;
    const fakeFetch = (async () => { requests += 1; return new Response('<html>Access denied captcha</html>'); }) as typeof fetch;
    await assert.rejects(fetchLocationSuggestions('Kokapet', { newUrl: async () => 'http://127.0.0.1:9999' }, fakeFetch),
        error => error instanceof PropertyFailureError && error.stopRun && error.info.category === 'SOURCE_BLOCKED');
    assert.equal(requests, 1);
});

test('postcode and subsequent suggestion lookup both keep the explicitly selected route', async () => {
    const check = harness();
    let selected: unknown;
    const proxy = { newUrl: async () => 'http://127.0.0.1:9999' };
    check.runtime.createProxy = async configuration => { selected=configuration; return proxy; };
    check.runtime.fetchPincode = async (_pin, used) => {
        assert.equal(used, proxy);
        return [{ Status: 'Success', PostOffice: [{ Name: 'Thane', District: 'Thane' }] }];
    };
    const choice = { useApifyProxy: true, apifyProxyGroups: [] };
    await scrapeProperties({ ...check.input(['400601']), proxyConfiguration: choice }, check.runtime);
    assert.deepEqual(selected, choice);
    assert.equal(check.rows.length, 2);
});

for (const status of [403, 429, 407]) for (const kind of ['suggest', 'pin']) {
    test('cancel failure must not hide HTTP '+status+' during '+kind, async () => {
        let requests = 0;
        const fakeFetch = (async () => {
            requests += 1;
            return new Response(new ReadableStream<Uint8Array>({
                cancel: () => Promise.reject(new Error('synthetic body close failure')),
            }), { status });
        }) as typeof fetch;
        const proxy = { newUrl: async () => 'http://127.0.0.1:9999' };
        const result = kind === 'pin' ? fetchPincodeLookup('560001', proxy, fakeFetch)
            : fetchLocationSuggestions('Kokapet', proxy, fakeFetch);
        await assert.rejects(result, error => error instanceof PropertyFailureError
            && error.info.httpStatus === status && error.stopRun);
        assert.equal(requests, 1);
    });
}
