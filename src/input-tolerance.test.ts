import assert from 'node:assert/strict';
import test from 'node:test';
import { Response, type fetch } from 'undici';
import { parseCityInput, splitCityList } from './city-aliases.js';
import { normalizeInput } from './input.js';
import { resolveLocationInput } from './location-resolver.js';
import { buildJobs, fetchHtml, scrapeProperties, type PropertyScrapeRuntime } from './routes.js';

// Inputs a person, an API client or an AI agent sends that used to fail a run
// before any listing was requested.

test('blank list rows are ignored instead of failing the run', () => {
    const input = normalizeInput({ searchUrls: ['', '   '], cities: ['Pune'] });
    assert.equal(input.searchUrls.length, 0);
    assert.deepEqual(input.cities, ['Pune']);
    const mixed = normalizeInput({ searchUrls: ['', 'https://www.99acres.com/property-in-pune-ffid', null] as never });
    assert.deepEqual(mixed.searchUrls.map(search => search.url), ['https://www.99acres.com/property-in-pune-ffid']);
});

test('portal URLs copied without https:// are accepted', () => {
    for (const text of [
        'www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune',
        'magicbricks.com/flats-in-pune-for-sale-pppfs',
        '99acres.com/property-in-pune-ffid',
        '"https://www.99acres.com/property-in-pune-ffid"',
    ]) {
        const [search] = normalizeInput({ searchUrls: [text] }).searchUrls;
        assert.match(search.url, /^https:\/\/(?:www\.)?(?:magicbricks|99acres)\.com\//, text);
    }
});

test('one unusable search URL is skipped and named while the others run', () => {
    const input = normalizeInput({ searchUrls: [
        'https://housing.com/in/buy/mumbai',
        'https://user:private-password@www.magicbricks.com/property-for-sale-in-mumbai',
        'https://www.99acres.com/property-in-pune-ffid',
    ] });
    assert.deepEqual(input.searchUrls.map(search => search.url), ['https://www.99acres.com/property-in-pune-ffid']);
    const notes = input.inputNotes!.join(' ');
    assert.match(notes, /Skipped 2 search URLs: Search URL must use magicbricks\.com or 99acres\.com\./);
    assert.doesNotMatch(notes, /private-password|housing\.com/);
    // With nothing usable left, the run still fails before any request.
    assert.throws(() => normalizeInput({ searchUrls: ['https://housing.com/in/buy/mumbai'] }), /magicbricks\.com or 99acres\.com/);
    const many = normalizeInput({ searchUrls: Array.from({ length: 12 }, (_, index) => `https://www.99acres.com/property-in-pune-ffid?page=${index + 1}`) });
    assert.equal(many.searchUrls.length, 10);
    assert.match(many.inputNotes!.join(' '), /first 10 of 12 search URLs/);
});

test('a list of cities typed in one entry is searched as separate cities', () => {
    assert.deepEqual(splitCityList('Mumbai, Pune, Delhi'), ['Mumbai', 'Pune', 'Delhi']);
    assert.deepEqual(splitCityList('Bengaluru | Hyderabad'), ['Bengaluru', 'Hyderabad']);
    assert.deepEqual(splitCityList('Andheri West, Mumbai'), ['Andheri West, Mumbai']);
    assert.deepEqual(splitCityList('Mumbai, Maharashtra'), ['Mumbai, Maharashtra']);
    assert.deepEqual(splitCityList('New Delhi, Delhi'), ['New Delhi'], 'two names of one portal city are one search');
    const input = normalizeInput({ cities: 'Mumbai, Pune; Hyderabad\nChennai' });
    assert.deepEqual(input.cities, ['Mumbai', 'Pune', 'Hyderabad', 'Chennai']);
    assert.match(input.inputNotes!.join(' '), /Searched "Mumbai, Pune" as 2 separate cities/);
    assert.deepEqual(normalizeInput({ cities: [400601, 'Pune'] as never }).cities, ['400601', 'Pune'], 'a PIN code sent as a number');
    assert.throws(() => normalizeInput({ cities: [123, 'Pune'] as never }), /cities must contain/);
});

test('city names typed in Indian scripts search the Latin portal name', async () => {
    assert.deepEqual(parseCityInput('magicbricks', 'मुंबई'), { city: 'Mumbai', locality: null });
    assert.deepEqual(parseCityInput('magicbricks', 'मुंबई, महाराष्ट्र'), { city: 'Mumbai', locality: null });
    assert.equal(parseCityInput('magicbricks', 'दिल्ली').city, 'New Delhi');
    assert.equal(parseCityInput('99acres', 'दिल्ली').city, 'Delhi');
    assert.equal(parseCityInput('magicbricks', 'ಬೆಂಗಳೂರು').city, 'Bangalore');
    assert.equal(parseCityInput('magicbricks', 'गुड़गांव').city, 'Gurgaon');
    const mumbai = await resolveLocationInput('मुंबई', null);
    assert.deepEqual([mumbai.searchText, mumbai.method], ['Mumbai', 'static']);

    const input = normalizeInput({ source: 'both', cities: ['मुंबई', 'पुणे'] });
    const resolutions = new Map(await Promise.all(input.cities.map(async city => [city, await resolveLocationInput(city, null)] as const)));
    const jobs = buildJobs(input, ['magicbricks', '99acres'], resolutions).filter(job => job.page === 1);
    assert.deepEqual(jobs.map(job => job.url), [
        'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Mumbai',
        'https://www.99acres.com/property-in-mumbai-ffid',
        'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune',
        'https://www.99acres.com/property-in-pune-ffid',
    ]);
    assert.deepEqual(jobs.map(job => job.cityQuery), ['मुंबई', 'मुंबई', 'पुणे', 'पुणे']);
    // Two names without a Latin match stay two searches; they used to share an empty slug.
    const unmapped = buildJobs(normalizeInput({ cities: ['अंधेरी', 'बोरीवली'] }), ['magicbricks']);
    assert.equal(new Set(unmapped.map(job => job.searchKey)).size, 2);
});

test('portal and transaction names are read case-insensitively', () => {
    assert.equal(normalizeInput({ source: 'MagicBricks' as never }).source, 'magicbricks');
    assert.equal(normalizeInput({ source: '99Acres' as never }).source, '99acres');
    assert.equal(normalizeInput({ source: 'Both portals' as never }).source, 'both');
    assert.equal(normalizeInput({ source: 'nobroker' as never }).source, 'magicbricks');
    assert.equal(normalizeInput({ transactionType: 'Rent' as never }).transactionType, 'rent');
    assert.equal(normalizeInput({ transactionType: 'lease' as never }).transactionType, 'rent');
    assert.equal(normalizeInput({ transactionType: 'buy' as never }).transactionType, 'sale');
});

test('price filters and limits accept the text API clients send', () => {
    const input = normalizeInput({ minPrice: '50 lakh' as never, maxPrice: '1.5 Cr' as never });
    assert.deepEqual([input.minPrice, input.maxPrice], [5_000_000, 15_000_000]);
    assert.equal(normalizeInput({ maxPrice: '₹25,000' as never }).maxPrice, 25_000);
    assert.equal(normalizeInput({ maxPrice: 'Rs. 25k' as never }).maxPrice, 25_000);
    assert.equal(normalizeInput({ maxPrice: '1,50,00,000' as never }).maxPrice, 15_000_000);
    assert.throws(() => normalizeInput({ minPrice: 'fifty lakh' as never }), /non-negative INR amount/);
    assert.equal(normalizeInput({ maxResults: '1,000' as never }).maxResults, 500);
    assert.equal(normalizeInput({ maxResults: '10' as never }).maxResults, 10);
});

const MB_CARD = '<div class="mb-srp__card"><a href="https://www.magicbricks.com/propertyDetails/2-BHK-1200-Sq-ft-Multistorey-Apartment-FOR-Sale-Baner-in-Pune&amp;id=4d423737393337383930">'
    + '<h2>2 BHK Flat for Sale in Baner, Pune</h2></a><div>₹ 85 Lac ₹ 7,083 per sqft</div><div>Carpet Area 1200 sqft</div></div>';

test('input notes reach RUN_SUMMARY and the final status message', async () => {
    const values = new Map<string, unknown>();
    const statuses: string[] = [];
    const urls: string[] = [];
    const runtime: PropertyScrapeRuntime = {
        createProxy: async () => ({ newUrl: async () => 'http://127.0.0.1:9999' }), remainingChargeCount: () => Infinity,
        fetchPage: (url, proxy, options) => fetchHtml(url, proxy, options, {
            fetch: (async () => { urls.push(url); return new Response(MB_CARD); }) as typeof fetch, delay: async () => {},
        }),
        pushRecord: async () => ({ chargedCount: 1, eventChargeLimitReached: false }),
        setValue: async (key, value) => { values.set(key, value); }, setStatus: async message => { statuses.push(message); },
        saveMonitor: async () => {}, wait: async () => {},
    };
    await scrapeProperties({ maxResults: 1, searchUrls: [
        'https://housing.com/in/buy/pune', 'www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune',
    ] }, runtime);
    assert.deepEqual(urls, ['https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune']);
    assert.match(JSON.stringify((values.get('RUN_SUMMARY') as Record<string, unknown>).inputNotes), /Skipped 1 search URL/);
    assert.match(statuses.at(-1)!, /^Saved 1 property listing\. Skipped 1 search URL/);
});
