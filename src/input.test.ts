import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ProxyConfiguration } from 'apify';
import { normalizeInput } from './input.js';
import { buildJobs } from './routes.js';

test('uses a one-result Mumbai MagicBricks Residential India default', () => {
    const input = normalizeInput(null);

    assert.equal(input.source, 'magicbricks');
    assert.equal(input.transactionType, 'sale');
    assert.deepEqual(input.cities, ['Mumbai']);
    assert.equal(input.maxResults, 1);
    assert.deepEqual(input.searchUrls, []);
    assert.deepEqual(input.proxyConfiguration, {
        useApifyProxy: true,
        apifyProxyGroups: ['RESIDENTIAL'],
        apifyProxyCountry: 'IN',
    });
});

test('accepts full portal search URLs and preserves their filters', () => {
    const input = normalizeInput({
        searchUrls: [
            'https://www.magicbricks.com/property-for-rent/residential-real-estate?cityName=Pune&bedroom=3&budgetMax=50000',
            'https://www.99acres.com/property-in-bengaluru-ffid?property_type=1&budget_min=5000000',
        ],
    });

    assert.equal(input.searchUrls.length, 2);
    assert.equal(input.searchUrls[0].source, 'magicbricks');
    assert.equal(input.searchUrls[0].transactionType, 'rent');
    assert.equal(input.searchUrls[0].city, 'Pune');
    assert.match(input.searchUrls[0].url, /bedroom=3&budgetMax=50000/);
    assert.equal(input.searchUrls[1].source, '99acres');
    assert.equal(input.searchUrls[1].transactionType, 'sale');
    assert.equal(input.searchUrls[1].city, 'Bengaluru');
});

test('MagicBricks public city pages use the city in the path and preserve an explicit city filter', () => {
    const input = normalizeInput({ searchUrls: [
        'https://www.magicbricks.com/flats-in-pune-for-sale-pppfs',
        'https://www.magicbricks.com/flats-for-rent-in-pune-pppfr',
        'https://www.magicbricks.com/property-for-sale-in-navi-mumbai-pppfs/',
        'https://www.magicbricks.com/flats-in-pune-for-sale-pppfs?cityName=Nashik',
    ] });
    assert.deepEqual(input.searchUrls.map(({ city, transactionType }) => [city, transactionType]), [
        ['Pune', 'sale'], ['Pune', 'rent'], ['Navi Mumbai', 'sale'], ['Nashik', 'sale'],
    ]);
});

test('transaction routes take precedence over query text and UTM tags cannot turn sales into rentals', () => {
    const searchUrls = [
        'https://www.99acres.com/residential-land-plots-for-sale-in-hyderabad-ffid?utm_campaign=rent',
        'https://www.99acres.com/commercial-property-in-pune-ffid?UTM_campaign=rent',
        'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune&source=rent',
        'https://www.99acres.com/property-for-rent-in-pune-ffid?utm_campaign=sale',
        'https://www.magicbricks.com/search?searchType=rent',
    ];
    const input = normalizeInput({ searchUrls });
    assert.deepEqual(input.searchUrls.map(({ transactionType }) => transactionType), ['sale', 'sale', 'sale', 'rent', 'rent']);
    assert.deepEqual(input.searchUrls.map(({ url }) => url), searchUrls);
});

test('99acres commercial and plot search URLs retain their city, transaction and page', () => {
    const input = normalizeInput({ cities: ['Mumbai'], searchUrls: [
        'https://www.99acres.com/commercial-property-for-rent-in-new-delhi-ffid-page-2',
        'https://www.99acres.com/residential-land-plots-for-sale-in-hyderabad-ffid',
    ] });
    assert.deepEqual(input.searchUrls.map(({ city, transactionType }) => [city, transactionType]), [
        ['New Delhi', 'rent'], ['Hyderabad', 'sale'],
    ]);
    assert.match(input.searchUrls[0].url, /-ffid-page-2$/);
});

test('standalone PIN codes reach the per-entry resolver; project directories are read as project lists', () => {
    // A PIN code is resolved per entry (location-resolver.ts), so it cannot fail the other cities.
    assert.deepEqual(normalizeInput({ cities: ['560001', 'Pune'] }).cities, ['560001', 'Pune']);
    const [mb] = normalizeInput({ searchUrls: ['https://www.magicbricks.com/new-projects-mumbai'] }).searchUrls;
    assert.deepEqual([mb.pageKind, mb.city, mb.transactionType], ['projects', 'Mumbai', 'sale']);
    const [residential] = normalizeInput({ searchUrls: ['https://www.magicbricks.com/new-projects/Bangalore-Residential-projects'] }).searchUrls;
    assert.deepEqual([residential.url, residential.pageKind, residential.city], ['https://www.magicbricks.com/new-projects-Bangalore', 'projects', 'Bangalore']);
    const [acres] = normalizeInput({ searchUrls: ['https://www.99acres.com/new-launch-projects-in-pune-ffid'] }).searchUrls;
    assert.deepEqual([acres.pageKind, acres.city], ['projects', 'Pune']);
    assert.equal(normalizeInput({ searchUrls: ['https://www.99acres.com/property-in-pune-ffid'] }).searchUrls[0].pageKind, undefined);
    assert.doesNotThrow(() => normalizeInput({ cities: ['Sector 62, Noida'] }));
    assert.doesNotThrow(() => normalizeInput({ cities: ['560001'],
        searchUrls: ['https://www.99acres.com/property-in-bangalore-ffid'],
    }));
});

test('rejects lookalike and credential-bearing search URLs', () => {
    assert.throws(
        () => normalizeInput({ searchUrls: ['https://magicbricks.com.evil.example/search'] }),
        /magicbricks\.com or 99acres\.com/,
    );
    assert.throws(
        () => normalizeInput({ searchUrls: ['https://user:pass@www.99acres.com/property-in-pune-ffid'] }),
        /standard public HTTPS URL/,
    );
});

test('rejected search URLs never echo credentials or query secrets', () => {
    for (const url of [
        'https://user:private-password@www.99acres.com/property-in-pune-ffid',
        'https://magicbricks.com.evil.example/search?token=private-password',
        'not a url private-password',
    ]) {
        assert.throws(() => normalizeInput({ searchUrls: [url] }), error => {
            assert.ok(error instanceof Error);
            assert.doesNotMatch(error.message, /private-password|user:/);
            return true;
        });
    }
});

test('rejects invalid or conflicting starting pages before requesting the source', () => {
    for (const url of [
        'https://www.magicbricks.com/search?page=0',
        'https://www.magicbricks.com/search?page=2.5',
        'https://www.magicbricks.com/search?page=2&page=3',
        'https://www.99acres.com/property-in-mumbai-ffid-page-5?page=2',
        'https://www.99acres.com/property-in-mumbai-ffid-page-invalid',
    ]) {
        assert.throws(() => normalizeInput({ searchUrls: [url] }), /starting page/i);
    }
});

test('cleans cities, clamps limits, and preserves country-only proxy input', () => {
    const input = normalizeInput({
        source: 'both',
        transactionType: 'rent',
        cities: [' Pune ', '', 'Pune', ' Mumbai  South '],
        minPrice: 25_000,
        maxPrice: 90_000,
        maxResults: 900,
        proxyConfiguration: { apifyProxyCountry: 'IN' },
    });

    assert.deepEqual(input.cities, ['Pune', 'Mumbai South']);
    assert.equal(input.maxResults, 500);
    assert.equal(input.minPrice, 25_000);
    assert.equal(input.maxPrice, 90_000);
    assert.deepEqual(input.proxyConfiguration, {
        useApifyProxy: true,
        apifyProxyCountry: 'IN',
    });
});

test('an inverted price range is swapped and noted instead of failing the run', () => {
    const input = normalizeInput({ minPrice: 5_000_000, maxPrice: 1_000_000 });
    assert.deepEqual([input.minPrice, input.maxPrice], [1_000_000, 5_000_000]);
    assert.match(input.inputNotes!.join(' '), /minPrice was greater than maxPrice, so the two were swapped/);
});

test('preserves explicit proxy-off input', () => {
    const input = normalizeInput({ proxyConfiguration: { useApifyProxy: false } });
    assert.deepEqual(input.proxyConfiguration, { useApifyProxy: false });
});

test('an empty custom-proxy editor list preserves the selected automatic Apify route', async () => {
    for (const configuration of [{ useApifyProxy: true, proxyUrls: [] }]) {
        const normalized = normalizeInput({ proxyConfiguration: configuration }).proxyConfiguration!;
        assert.deepEqual(normalized, { useApifyProxy: true });
        // Construction/URL generation only; no initialization or proxy traffic.
        const proxy = new ProxyConfiguration({ ...normalized, password: 'offline-test' });
        const username = new URL((await proxy.newUrl())!).username;
        assert.doesNotMatch(username, /groups-RESIDENTIAL|country-IN/);
    }
    assert.deepEqual(normalizeInput({ proxyConfiguration: {
        useApifyProxy: false, proxyUrls: [],
    } }).proxyConfiguration, { useApifyProxy: false });
    assert.throws(() => normalizeInput({ proxyConfiguration: { proxyUrls: [] } }), /explicit useApifyProxy choice/);
});

test('a datacenter proxy choice keeps its own country instead of India, which has no datacenter IPs', async () => {
    // Live 11 Dec 2026: groups-BUYPROXIES94952,country-IN is cancelled by Apify Proxy on every request.
    const datacenter = normalizeInput({ proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] } }).proxyConfiguration!;
    assert.deepEqual(datacenter, { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] });
    const username = new URL((await new ProxyConfiguration({ ...datacenter, password: 'offline-test' }).newUrl())!).username;
    assert.match(username, /groups-BUYPROXIES94952/);
    assert.doesNotMatch(username, /country-/);
    assert.deepEqual(normalizeInput({ proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'], apifyProxyCountry: 'US' } })
        .proxyConfiguration, { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'], apifyProxyCountry: 'US' });
    // Explicit automatic and global Residential are not silently changed to India.
    for (const configuration of [{ useApifyProxy: true }, { useApifyProxy: true, apifyProxyGroups: [] }, { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
        { useApifyProxy: true, apifyProxyCountry: 'US' }]) {
        const normalized = normalizeInput({ proxyConfiguration: configuration }).proxyConfiguration!;
        assert.deepEqual(normalized, configuration, JSON.stringify(configuration));
        const username = new URL((await new ProxyConfiguration({ ...normalized, password: 'offline-test' }).newUrl())!).username;
        if (!('apifyProxyGroups' in configuration) || !configuration.apifyProxyGroups?.length) assert.doesNotMatch(username, /groups-RESIDENTIAL/);
        assert.doesNotMatch(username, /country-IN/);
    }
    assert.deepEqual(normalizeInput({ proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'US' } })
        .proxyConfiguration, { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'US' });
});

test('a real custom proxy is preserved without adding incompatible Apify defaults', () => {
    const configuration = { useApifyProxy: false, proxyUrls: ['http://user:password@proxy.example:8000'] };
    assert.deepEqual(normalizeInput({ proxyConfiguration: configuration }).proxyConfiguration, configuration);
});

test('invalid custom proxy entries fail safely instead of requesting a direct page', () => {
    for (const proxyUrls of [[null], [''], ['private-password'], ['socks5://user:private-password@proxy.example:8000']]) {
        assert.throws(() => normalizeInput({ proxyConfiguration: { proxyUrls } }), error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /proxyUrls.*HTTP.*proxy/i);
            assert.doesNotMatch(error.message, /private-password|proxy\.example|user:/);
            return true;
        });
    }
});

test('accepts common API aliases without weakening bounded normalization', () => {
    const input = normalizeInput({
        cities: [],
        city: 'Pune',
        maxItems: 25,
        searchUrls: [],
        startUrls: [{ url: 'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Pune' }],
    });
    assert.deepEqual(input.cities, ['Pune']);
    assert.equal(input.maxResults, 25);
    assert.equal(input.searchUrls.length, 1);
    assert.equal(input.searchUrls[0].city, 'Pune');
});

test('keeps UI prefills without schema-injecting primary fields over API aliases', () => {
    const schema = JSON.parse(readFileSync('INPUT_SCHEMA.json', 'utf8')) as {
        properties: Record<string, { default?: unknown; prefill?: unknown }>;
    };

    assert.equal(schema.properties.cities.default, undefined);
    assert.deepEqual(schema.properties.cities.prefill, ['Mumbai']);
    assert.equal(schema.properties.maxResults.default, undefined);
    assert.equal(schema.properties.maxResults.prefill, 1);

    const input = normalizeInput({ city: 'Pune', maxItems: 5 });
    assert.deepEqual(input.cities, ['Pune']);
    assert.equal(input.maxResults, 5);
});

test('accepts one city string and one search URL string from API clients', () => {
    const input = normalizeInput({
        cities: 'Bengaluru',
        searchUrls: 'https://www.99acres.com/property-in-bangalore-ffid',
    });
    assert.deepEqual(input.cities, ['Bengaluru']);
    assert.equal(input.searchUrls[0].source, '99acres');
});

test('malformed city and monitor inputs fail with actionable validation instead of TypeError', () => {
    assert.throws(() => normalizeInput({ cities: [123] } as never), /cities must contain/i);
    assert.throws(() => normalizeInput({ monitorStoreName: 123 } as never), /monitorStoreName must be/i);
});

test('malformed encoded search paths and non-object proxy input fail safely before access', () => {
    assert.throws(() => normalizeInput({ searchUrls: ['https://www.99acres.com/property-in-%E0%A4-ffid'] }), /valid URL-encoded/);
    assert.throws(() => normalizeInput({ proxyConfiguration: 'private-secret' } as never), /proxy configuration object/);
    assert.throws(() => normalizeInput(['private-secret'] as never), /JSON object/);
});

test('single listing and project pages are read as one page each instead of rejected', () => {
    for (const [url, kind] of [
        ['https://www.magicbricks.com/propertyDetails/2-BHK-1000-Sq-ft-Multistorey-Apartment-FOR-Sale-Andheri-West-in-Mumbai&id=4d423737393337383930', 'listing'],
        ['https://www.magicbricks.com/lodha-amara-thane-pdpid-4d4235303033313533', 'project'],
        ['https://www.99acres.com/2-bhk-flat-in-mumbai-1000-sq-ft-spid-R911000001', 'listing'],
        ['https://www.99acres.com/lodha-amara-thane-npxid-r12345', 'project'],
    ]) {
        const input = normalizeInput({ searchUrls: [url], maxResults: 100 });
        assert.equal(input.searchUrls[0].pageKind, kind, url);
        assert.equal(buildJobs(input, ['magicbricks', '99acres']).length, 1, `${url} is never paginated`);
    }
    assert.equal(normalizeInput({ searchUrls: ['https://www.magicbricks.com/propertyDetails/2-BHK-1000-Sq-ft-Multistorey-Apartment-FOR-Sale-Andheri-West-in-Mumbai&id=4d423737393337383930'] })
        .searchUrls[0].city, 'Mumbai');
    for (const url of [
        'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Thane',
        'https://www.99acres.com/2-bhk-flats-for-sale-in-pune-ffid',
        'https://www.99acres.com/property-for-rent-in-mumbai-ffid',
    ]) {
        assert.doesNotThrow(() => normalizeInput({ searchUrls: [url] }), url);
    }
});
