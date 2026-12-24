import assert from 'node:assert/strict';
import test from 'node:test';
import { Response, type fetch } from 'undici';
import { fetchHtml, scrapeProperties, type PropertyScrapeRuntime } from './routes.js';
import { commitPropertyMonitor, lockMonitorWriter, PropertyMonitorError } from './property-monitor.js';
import { PropertyFailureError } from './failures.js';
import type { PropertyRecord } from './types.js';

function listings(ids: number[], price = '85 Lakh'): string {
    const url = (id: number) => `https://www.magicbricks.com/propertyDetails/2-BHK-flat-for-Sale-in-Mumbai&id=${id}.htm`;
    const title = (id: number) => `2 BHK Flat in Project ${id}, Andheri, Mumbai`;
    return `<script type="application/ld+json">${JSON.stringify({ '@type': 'ItemList',
        itemListElement: ids.map(id => ({ '@type': 'ListItem', item: { name: title(id), url: url(id) } })),
    })}</script>` + ids.map(id => `<div class="mb-srp__card"><a href="${url(id).replace('&', '&amp;')}">${title(id)}</a>`
        + `<div>INR ${price} Carpet Area 1000 sqft Bathroom 2 Furnished Posted by Owner</div></div>`).join('');
}

function acresListings(ids: number[]): string {
    return `<script type="application/ld+json">${JSON.stringify(ids.map(id => ({
        '@type': 'Apartment', name: `2 BHK Flat ${id} Pune`,
        url: `https://www.99acres.com/2-bhk-flat-in-pune-1000-sq-ft-spid-${id}`,
        offers: { price: 8500000, priceCurrency: 'INR' }, floorSize: { value: 1000, unitText: 'sqft' },
    })))}</script>`;
}

function harness(pages: Array<string | Error>, budget = Infinity) {
    let remaining = budget;
    const rows: PropertyRecord[] = [];
    const urls: string[] = [];
    const values = new Map<string, unknown>();
    const statuses: string[] = [];
    const prefixRowCounts: number[] = [];
    let proxyCalls = 0;
    let waits = 0;
    let recoveries = 0;
    let monitorCalls = 0;
    const runtime: PropertyScrapeRuntime = {
        createProxy: async configuration => {
            proxyCalls += 1;
            return configuration?.useApifyProxy === false && !Array.isArray(configuration.proxyUrls)
                ? undefined : { newUrl: async () => 'http://127.0.0.1:9999' };
        },
        remainingChargeCount: () => remaining,
        fetchPage: async (url, proxy, options) => {
            if (options.completePrefix) {
                const html = listings([1001, 1002, 1003]);
                const prefix = options.completePrefix(html);
                if (prefix) prefixRowCounts.push((prefix.match(/class="mb-srp__card"/g) ?? []).length);
            }
            return fetchHtml(url, proxy, options, {
                fetch: (async () => {
                    urls.push(url);
                    assert.ok(pages.length > 0, 'unexpected extra source request');
                    const page = pages.shift()!;
                    if (page instanceof Error) throw page;
                    return new Response(page);
                }) as typeof fetch,
                delay: async () => { recoveries += 1; },
            });
        },
        pushRecord: async row => {
            assert.ok(remaining > 0, 'must not push or overcharge with no remaining budget');
            rows.push(row);
            remaining -= 1;
            // The collector must recheck limits even when a push has not reported the stop flag.
            return { chargedCount: 1, eventChargeLimitReached: false };
        },
        setValue: async (key, value) => { values.set(key, structuredClone(value)); },
        setStatus: async message => { statuses.push(message); },
        saveMonitor: async () => { monitorCalls += 1; },
        wait: async () => { waits += 1; },
    };
    return { runtime, rows, urls, values, statuses, prefixRowCounts,
        summary: () => values.get('RUN_SUMMARY') as Record<string, unknown>,
        counts: () => ({ proxyCalls, waits, recoveries, monitorCalls }) };
}

test('MagicBricks saves neighboring listings when a tracking query or listing slug has a broken escape', async () => {
    const html = listings([1001, 1002, 1003])
        .replaceAll('id=1001.htm', 'id=1001.htm?tracking=%')
        .replaceAll('Mumbai&id=1002.htm', 'Mumbai%&id=1002.htm')
        .replaceAll('Mumbai&amp;id=1002.htm', 'Mumbai%&amp;id=1002.htm');
    const check = harness([html], 3);
    await scrapeProperties({ maxResults: 3 }, check.runtime);
    assert.deepEqual(check.rows.map(row => row.propertyId), ['1001.htm', '1002.htm', '1003.htm']);
    assert(check.rows.every(row => row.price === 8_500_000));
    assert.equal(check.summary().requestAttempts, 1);
    assert.equal(check.summary().failedPages, 0);
});

test('MagicBricks does not save off-site or credential-bearing listings from structured data', async () => {
    const html = listings([1001, 1002, 1003])
        .replace(/https:\/\/www\.magicbricks\.com(\/propertyDetails\/[^"]*?id=1002\.htm)/g, 'https://unrelated.example$1')
        .replace(/https:\/\/www\.magicbricks\.com(\/propertyDetails\/[^"]*?id=1003\.htm)/g, 'https://fixture@www.magicbricks.com$1');
    const check = harness([html], 3);
    await scrapeProperties({ maxResults: 3 }, check.runtime);
    assert.deepEqual(check.rows.map(row => row.propertyId), ['1001.htm']);
    assert.equal(check.summary().savedListings, 1);
    assert.equal(check.summary().failedPages, 0);
});

test('MagicBricks uses the rental card price, keeps evidenced periods, and filters on the asking rent', async () => {
    const card = (id: number, body: string) => `<div class="mb-srp__card">`
        + `<a href="https://www.magicbricks.com/propertyDetails/2-BHK-flat-for-Rent-in-Pune&amp;id=${id}.htm">2 BHK Flat in Pune</a>`
        + `<div>Carpet Area 850 sqft</div>${body}</div>`;
    const amount = (price: string) => `<div class="visible mb-srp__card__price--amount">`
        + `<span class="rupees">&#8377;</span>${price}<span class="mb-srp__card__price--ico-info"></span></div>`;
    const html = card(1001, `<div>Nearby monthly rates can reach INR 175,000</div>${amount('25,000')}`)
        + card(1002, '<div class="mb-srp__card__price--other-charges">Security Deposit: INR 150,000</div>')
        + card(1003, amount('32,000') + '<div>This flat is available at INR 32,000 /month.</div>');
    const input = { searchUrls: ['https://www.magicbricks.com/flats-for-rent-in-pune-pppfr'], maxResults: 3 };

    const all = harness([html]);
    await scrapeProperties(input, all.runtime);
    assert.deepEqual(all.rows.map(({ price, priceBasis }) => [price, priceBasis]), [
        [25_000, 'unknown'], [null, 'unknown'], [32_000, 'monthly_rent'],
    ]);
    assert.ok(all.rows.every(row => row.city === 'Pune' && row.transactionType === 'rent'));

    const filtered = harness([html]);
    await scrapeProperties({ ...input, minPrice: 20_000, maxPrice: 30_000 }, filtered.runtime);
    assert.deepEqual(filtered.rows.map(row => row.propertyId), ['1001.htm']);
    assert.equal(filtered.summary().failedPages, 0);
});

test('zero remaining budget stops before proxy setup or traffic and does not advance a watchlist', async () => {
    const check = harness([], 0);
    await scrapeProperties({ maxResults: 25, monitorStoreName: 'budget-watch' }, check.runtime);
    assert.equal(check.urls.length, 0);
    assert.equal(check.rows.length, 0);
    assert.deepEqual(check.counts(), { proxyCalls: 0, waits: 0, recoveries: 0, monitorCalls: 0 });
    assert.equal(check.summary().spendingLimitReached, true);
    assert.equal(check.summary().processedPages, 0);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.summary().stopReason, 'SPENDING_LIMIT');
    assert.match(check.statuses.at(-1)!, /spending limit.*0 property/);
    assert.ok(!check.statuses.some(message => /no listings matched/i.test(message)));
});

test('one-row budget bounds the downloaded prefix and stops before another push, page or wait', async () => {
    const check = harness([listings([1, 2])], 1);
    await scrapeProperties({ maxResults: 50 }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.urls.length, 1);
    assert.deepEqual(check.prefixRowCounts, [1]);
    assert.equal(check.counts().waits, 0);
    assert.equal(check.summary().spendingLimitReached, true);
    assert.equal(check.summary().savedListings, 1);
    assert.equal(check.summary().failedPages, 0);
});

test('the SDK stop flag saves only the delivered row and prevents additional work', async () => {
    const check = harness([listings([1, 2])]);
    check.runtime.pushRecord = async row => {
        check.rows.push(row);
        return { chargedCount: 1, eventChargeLimitReached: true };
    };
    await scrapeProperties({ maxResults: 50 }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.urls.length, 1);
    assert.equal(check.summary().savedListings, 1);
    assert.equal(check.summary().stopReason, 'SPENDING_LIMIT');
    assert.equal(check.counts().waits, 0);
});

test('a rejected dataset push never becomes a saved listing or an empty-search status', async () => {
    const check = harness([listings([1])]);
    check.runtime.pushRecord = async () => ({ chargedCount: 0, eventChargeLimitReached: true });
    await scrapeProperties({ maxResults: 1, monitorStoreName: 'depleted-watch' }, check.runtime);
    assert.equal(check.rows.length, 0);
    assert.equal(check.summary().savedListings, 0);
    assert.equal(check.summary().spendingLimitReached, true);
    assert.ok(!check.statuses.some(message => /no listings matched/.test(message)));
    assert.equal(check.counts().monitorCalls, 0);
});

test('invalid billing capacity fails before any proxy or source access', async () => {
    for (const capacity of [NaN, -1, -Infinity]) {
        const check = harness([]);
        check.runtime.remainingChargeCount = () => capacity;
        await assert.rejects(scrapeProperties({ maxResults: 1 }, check.runtime), /invalid remaining limit/);
        assert.equal(check.counts().proxyCalls, 0);
        assert.equal(check.urls.length, 0);
    }
});

test('unlimited or free collection preserves both pages, complete prices and unique identities', async () => {
    const check = harness([listings([1]), listings([2])]);
    check.runtime.pushRecord = async row => {
        check.rows.push(row);
        return { chargedCount: 0, eventChargeLimitReached: false };
    };
    await scrapeProperties({ maxResults: 50 }, check.runtime);
    assert.equal(check.rows.length, 2);
    assert.equal(check.urls.length, 2);
    assert.equal(check.rows[0].price, 8_500_000);
    assert.equal(check.rows[0].areaSqft, 1000);
    assert.notEqual(check.rows[0].propertyId, check.rows[1].propertyId);
    assert.equal(check.rows[1].searchPage, 2);
    assert.equal(check.summary().spendingLimitReached, false);
});

test('a complete custom search continues 5 to 6 and saves correct page provenance', async () => {
    const check = harness([listings([1]), listings([2])]);
    await scrapeProperties({ maxResults: 50, searchUrls: [
        'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Mumbai&page=5&bedroom=2',
    ] }, check.runtime);
    assert.deepEqual(check.rows.map(row => row.searchPage), [5, 6]);
    assert.deepEqual(check.urls.map(url => new URL(url).searchParams.get('page')), ['5', '6']);
    assert.ok(check.urls.every(url => new URL(url).searchParams.get('bedroom') === '2'));
});

test('a short custom 99acres page can reach 25 priced rows on its bounded continuation', async () => {
    const acresListings = (ids: number[]) => `<script type="application/ld+json">${JSON.stringify(ids.map(id => ({
        '@type': 'Apartment', name: `2 BHK Flat ${id} Mumbai`,
        url: `https://www.99acres.com/2-bhk-flat-in-mumbai-1000-sq-ft-spid-${id}`,
        offers: { price: 8500000, priceCurrency: 'INR' }, floorSize: { value: 1000, unitText: 'sqft' },
    })))}</script>`;
    const check = harness([acresListings(Array.from({ length: 24 }, (_, index) => index + 1)), acresListings([25])]);
    await scrapeProperties({ maxResults: 25, searchUrls: [
        'https://www.99acres.com/property-in-mumbai-ffid-page-5?property_type=1',
    ] }, check.runtime);
    assert.equal(check.rows.length, 25);
    assert.equal(check.urls.length, 2);
    assert.equal(new Set(check.rows.map(row => row.propertyId)).size, 25);
    assert.ok(check.rows.every(row => row.price === 8_500_000));
    assert.equal(check.rows[24].searchPage, 6);
    assert.equal(check.summary().resultLimitReached, true);
});

test('the unchanged one-result default saves exactly one priced row without another page or wait', async () => {
    const check = harness([listings([1, 2])]);
    await scrapeProperties({}, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.rows[0].source, 'magicbricks');
    assert.equal(check.rows[0].cityQuery, 'Mumbai');
    assert.equal(check.rows[0].price, 8_500_000);
    assert.equal(check.urls.length, 1);
    assert.equal(check.counts().waits, 0);
    assert.equal(check.summary().stopReason, 'RESULT_LIMIT');
});

test('duplicate pages stop the search without duplicate charges or an extra request', async () => {
    const check = harness([listings([1]), listings([1])]);
    await scrapeProperties({ maxResults: 75 }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.urls.length, 2);
    assert.equal(check.summary().repeatedSearchPages, 1);
    assert.equal(check.counts().waits, 1);
});

test('total maintenance failure remains a visible failure with a diagnostic summary', async () => {
    const maintenance = '<html><h1>We are down for maintenance</h1></html>';
    const check = harness([maintenance, maintenance, maintenance]);
    await assert.rejects(scrapeProperties({ maxResults: 1 }, check.runtime), /All property pages failed/);
    assert.equal(check.rows.length, 0);
    assert.equal(check.urls.length, 3);
    assert.equal(check.summary().failedPages, 1);
    assert.equal(check.summary().stopReason, 'SOURCE_FAILURE');
});

test('transient replacement page recovers complete output through the actual collection loop', async () => {
    const check = harness(['<html>Temporary replacement</html>', listings([1])]);
    await scrapeProperties({ maxResults: 1 }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.rows[0].price, 8_500_000);
    assert.equal(check.urls.length, 2);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.summary().stopReason, 'RESULT_LIMIT');
});

test('a failed city does not prevent another configured city from returning priced output', async () => {
    const maintenance = '<html><h1>We are down for maintenance</h1></html>';
    const check = harness([maintenance, maintenance, maintenance, listings([1])]);
    await scrapeProperties({ maxResults: 1, cities: ['Mumbai', 'Pune'] }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.summary().failedPages, 1);
    assert.equal(check.summary().processedPages, 1);
    assert.equal(check.summary().savedListings, 1);
    assert.equal(check.summary().failedSearches, 1);
    assert.equal(check.summary().stopReason, 'RESULT_LIMIT');
});

test('confirmed empty search remains a genuine empty result, not an outage or budget stop', async () => {
    const check = harness(['No matching properties found']);
    await scrapeProperties({ maxResults: 1 }, check.runtime);
    assert.equal(check.urls.length, 1);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.summary().stopReason, 'SEARCH_EXHAUSTED');
    assert.match(check.statuses.at(-1)!, /no listings matched/);
});

test('proxy setup failure retains safe diagnostics before any property request', async () => {
    const check = harness([]);
    check.runtime.createProxy = async () => { throw new Error('Proxy authentication failed: http://user:private-password@proxy.example'); };
    await assert.rejects(scrapeProperties({ cities: ['Mumbai', 'Pune'], maxResults: 50 }, check.runtime));
    assert.equal(check.urls.length, 0);
    assert.equal(check.summary().stopReason, 'PROXY_CONFIGURATION_FAILURE');
    assert.doesNotMatch(JSON.stringify(check.summary()), /private-password|proxy\.example|user:/);
});

test('a missing configured proxy fails preflight instead of falling back to direct traffic', async () => {
    const check = harness([]);
    check.runtime.createProxy = async () => undefined;
    await assert.rejects(scrapeProperties({ maxResults: 1 }, check.runtime), /configured proxy could not be initialized/);
    assert.equal(check.urls.length, 0);
    assert.equal(check.summary().stopReason, 'PROXY_CONFIGURATION_FAILURE');
    assert.equal(check.summary().requestAttempts, 0);
    assert.deepEqual(check.summary().connection, {
        requested: 'recommended-residential-in', effective: 'not-established',
        directFallbackUsed: false, directFallbackSucceeded: null, directFallbackReason: null,
    });
});

test('custom-proxy failure is diagnosed as custom even with useApifyProxy switched off', async () => {
    const check = harness([]);
    check.runtime.createProxy = async () => undefined;
    await assert.rejects(scrapeProperties({ proxyConfiguration: {
        useApifyProxy: false, proxyUrls: ['http://user:private-password@proxy.example:8000'],
    } }, check.runtime));
    assert.equal(check.urls.length, 0);
    assert.equal((check.summary().connection as { requested: string }).requested, 'custom-proxy');
    assert.doesNotMatch(JSON.stringify(check.summary()), /private-password|proxy\.example|user:/);
});

test('missing proxy URL retains zero-traffic diagnostics and never advances monitoring', async () => {
    const check = harness([]);
    check.runtime.createProxy = async () => ({ newUrl: async () => undefined });
    await assert.rejects(scrapeProperties({ source: 'both', maxResults: 100,
        cities: ['Mumbai', 'Pune'], monitorStoreName: 'missing-route',
    }, check.runtime), /configured proxy could not be initialized/);
    assert.equal(check.urls.length, 0);
    assert.equal(check.summary().requestAttempts, 0);
    assert.equal((check.summary().connection as { effective: string }).effective, 'not-established');
    assert.equal((check.summary().terminalFailure as { category: string }).category, 'PROXY_CONFIGURATION');
    assert.equal(check.counts().monitorCalls, 0);
});

test('an explicitly proxy-off run still uses direct access when the portal permits it', async () => {
    const check = harness([listings([1])]);
    await scrapeProperties({ proxyConfiguration: {
        useApifyProxy: false, proxyUrls: [], apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'IN',
    } }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.counts().proxyCalls, 0);
    assert.equal((check.summary().connection as { effective: string }).effective, 'direct');
});

for (const [status, body] of [
    [403, 'Forbidden'],
    [429, 'Too many requests'],
    [200, '<html>Access denied captcha</html>'],
    [200, '<html><body>We are under maintenance. Please check back soon.</body></html>'],
] as const) {
    test(`direct HTTP ${status} ${body.slice(0, 24)} rejection preserves the caller-selected direct connection`, async () => {
        const check = harness([]);
        const routes: string[] = [];
        check.runtime.fetchPage = (url, proxy, options) => {
            routes.push(proxy ? 'proxy' : 'direct');
            return fetchHtml(url, proxy, options, {
                fetch: (async () => (proxy ? new Response(listings([1, 2])) : new Response(body, { status }))) as typeof fetch,
                // A maintenance page is retried on the same route first; a block is not.
                delay: async () => { if (!body.includes('maintenance')) assert.fail('unexpected retry on the blocked direct route'); },
            });
        };
        await assert.rejects(scrapeProperties({ maxResults: 2, proxyConfiguration: { useApifyProxy: false } }, check.runtime),
            error => error instanceof PropertyFailureError && error.info.httpStatus === status);
        assert.deepEqual(routes, ['direct']);
        assert.equal(check.counts().proxyCalls, 0);
        assert.equal(check.rows.length, 0);
        assert.equal(check.summary().failedPages, 1);
        const connection = check.summary().connection as Record<string, unknown>;
        assert.deepEqual([connection.effective, connection.residentialFallbackUsed, connection.residentialFallbackReason],
            ['direct', false, null]);
    });
}

test('a datacenter rejection cannot change the requested connection or produce a charge', async () => {
    const check = harness([]);
    const configurations: unknown[] = [];
    const created: Array<{ newUrl: () => Promise<string> }> = [];
    check.runtime.createProxy = async configuration => {
        configurations.push(configuration);
        const proxy = { newUrl: async () => 'http://127.0.0.1:9999' };
        created.push(proxy);
        return proxy;
    };
    const routes: string[] = [];
    let retries = 0;
    check.runtime.fetchPage = (url, proxy, options) => {
        const route = proxy === created[0] ? 'datacenter' : 'residential';
        routes.push(route);
        return fetchHtml(url, proxy, options, {
            // Live 11 Dec 2026: both portals answer Apify datacenter IPs with a short HTTP 403.
            fetch: (async () => (route === 'datacenter' ? new Response('<html>Access Denied</html>', { status: 403 })
                : new Response(listings([1, 2])))) as typeof fetch,
            delay: async () => { retries += 1; },
        });
    };
    await assert.rejects(scrapeProperties({ maxResults: 2, proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] } }, check.runtime),
        error => error instanceof PropertyFailureError && error.info.httpStatus === 403);
    assert.deepEqual(configurations, [{ useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] }]);
    assert.deepEqual(routes, ['datacenter']);
    assert.equal(check.rows.length, 0);
    assert.equal(retries, 0);
    assert.equal(check.summary().failedPages, 1);
    const connection = check.summary().connection as Record<string, unknown>;
    assert.deepEqual([connection.effective, connection.residentialFallbackUsed, connection.residentialFallbackReason],
        [connection.requested, false, null]);
});

test('partial success preserves the selected route and records the other portal failure', async () => {
    // Live 11 Dec 2026: MagicBricks accepted a datacenter IP that 99acres answered with HTTP 403.
    const check = harness([]);
    const created: Array<{ newUrl: () => Promise<string> }> = [];
    check.runtime.createProxy = async () => { const proxy = { newUrl: async () => 'http://127.0.0.1:9999' }; created.push(proxy); return proxy; };
    const routes: string[] = [];
    check.runtime.fetchPage = (url, proxy, options) => {
        const route = `${url.includes('99acres') ? '99acres' : 'magicbricks'}:${proxy === created[0] ? 'datacenter' : 'residential'}`;
        routes.push(route);
        return fetchHtml(url, proxy, options, {
            fetch: (async () => (route === '99acres:datacenter' ? new Response('Forbidden', { status: 403 })
                : new Response(url.includes('99acres') ? acresListings([7]) : listings([1])))) as typeof fetch,
            delay: async () => {},
        });
    };
    await scrapeProperties({ source: 'both', cities: ['Pune'], maxResults: 2,
        proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] } }, check.runtime);
    assert.deepEqual(routes, ['magicbricks:datacenter', '99acres:datacenter']);
    assert.equal(created.length, 1);
    assert.deepEqual(check.rows.map(row => row.source), ['magicbricks']);
    assert.equal(check.summary().failedPages, 1);
});

test('a datacenter proxy the portal accepts is kept', async () => {
    const check = harness([listings([1])]);
    await scrapeProperties({ maxResults: 1, proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['BUYPROXIES94952'] } }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.counts().proxyCalls, 1);
    assert.equal((check.summary().connection as Record<string, unknown>).residentialFallbackUsed, false);
});

test('a blocked direct route retains the original portal rejection', async () => {
    const check = harness([]);
    check.runtime.fetchPage = (url, proxy, options) => fetchHtml(url, proxy, options, {
        fetch: (async () => new Response('Forbidden', { status: 403 })) as typeof fetch,
        delay: async () => {},
    });
    await assert.rejects(scrapeProperties({ maxResults: 5, proxyConfiguration: { useApifyProxy: false } }, check.runtime),
        error => error instanceof PropertyFailureError && error.info.httpStatus === 403);
    assert.equal(check.rows.length, 0);
    assert.equal((check.summary().connection as Record<string, unknown>).residentialFallbackUsed, false);
    assert.equal(check.counts().proxyCalls, 0);
});
for (const [status, searchUrl] of [
    [404, 'https://www.magicbricks.com/commercial-real-estate-for-sale-in-test-city-pppfs'],
    [410, 'https://www.99acres.com/office-space-for-rent-in-test-city-ffid'],
] as const) {
    test(`custom search HTTP ${status} asks for a fresh results URL and skips its later pages`, async () => {
        const check = harness([]);
        check.runtime.fetchPage = (url, proxy, options) => fetchHtml(url, proxy, options, {
            fetch: (async () => {
                check.urls.push(url);
                return new Response('Unavailable', { status });
            }) as typeof fetch,
            delay: async () => { assert.fail('unexpected retry'); },
        });
        await assert.rejects(scrapeProperties({ maxResults: 50, searchUrls: [searchUrl] }, check.runtime),
            /supplied search URL is unavailable.*paste the results URL/);
        assert.deepEqual(check.urls, [searchUrl]);
        assert.equal(check.rows.length, 0);
        assert.equal(check.summary().requestAttempts, 1);
    });
}

test('legacy SDK proxy groups and country overrides are not labelled Residential India', async () => {
    const check = harness([listings([1])]);
    await scrapeProperties({ proxyConfiguration: { groups: ['DATACENTER'], countryCode: 'US' } }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.deepEqual(check.summary().connection, {
        requested: 'custom-proxy', effective: 'custom-proxy',
        directFallbackUsed: false, directFallbackSucceeded: null, directFallbackReason: null,
        residentialFallbackUsed: false, residentialFallbackReason: null,
    });
});

test('mixed failures beyond the diagnostic cap are not misreported as one HTTP cause', async () => {
    const check = harness([]);
    let pages = 0;
    check.runtime.fetchPage = async () => {
        pages += 1;
        throw new PropertyFailureError(pages <= 20
            ? { category: 'SOURCE_HTTP', message: 'HTTP 503', httpStatus: 503, attempts: 3 }
            : { category: 'REQUEST_TIMEOUT', message: 'The property request timed out.', attempts: 3 });
    };
    await assert.rejects(scrapeProperties({ source: 'both', maxResults: 100,
        cities: Array.from({ length: 11 }, (_, i) => `City ${i}`),
    }, check.runtime), error => {
        assert.ok(error instanceof PropertyFailureError);
        assert.equal(error.info.category, 'UNKNOWN');
        assert.equal(error.info.httpStatus, undefined);
        assert.equal(error.info.attempts, undefined);
        return true;
    });
    assert.equal(pages, 44);
    assert.equal((check.summary().failedPageDiagnostics as unknown[]).length, 20);
    assert.deepEqual(check.summary().failureCategories, { SOURCE_HTTP: 20, REQUEST_TIMEOUT: 24 });
});

test('permanent proxy authentication failure stops all remaining cities and portals', async () => {
    const check = harness([new TypeError('fetch failed private-secret', {
        cause: new Error('Proxy response (407) !== 200 when HTTP Tunneling'),
    })]);
    await assert.rejects(scrapeProperties({ source: 'both', cities: ['Mumbai', 'Pune'], maxResults: 100 }, check.runtime),
        /Proxy authorization failed/);
    assert.equal(check.urls.length, 1);
    assert.equal(check.counts().recoveries, 0);
    assert.equal(check.counts().waits, 0);
    assert.equal(check.summary().requestAttempts, 1);
    assert.equal(check.summary().failedPages, 1);
    assert.equal(check.summary().stopReason, 'PROXY_CONFIGURATION_FAILURE');
    assert.deepEqual(check.summary().failureCategories, { PROXY_AUTHENTICATION: 1 });
    assert.doesNotMatch(JSON.stringify(check.summary()), /private-secret/);
});

test('invalid input retains a safe summary and never initializes a proxy or requests listings', async () => {
    const check = harness([]);
    await assert.rejects(scrapeProperties({ cities: [123, 'private-secret'] } as never, check.runtime), /cities must contain/);
    assert.equal(check.counts().proxyCalls, 0);
    assert.equal(check.urls.length, 0);
    assert.equal(check.summary().stopReason, 'INPUT_INVALID');
    assert.doesNotMatch(JSON.stringify(check.summary()), /private-secret/);
});

test('output billing errors keep their failure category and save safe truthful diagnostics', async () => {
    const check = harness([listings([1])]);
    check.runtime.pushRecord = async () => { throw new Error('Billing service unavailable'); };
    await assert.rejects(scrapeProperties({ maxResults: 50, monitorStoreName: 'billing-watch' }, check.runtime),
        /Saving or charging for property output failed/);
    assert.equal(check.rows.length, 0);
    assert.equal(check.urls.length, 1);
    assert.equal(check.summary().stopReason, 'OUTPUT_BILLING_FAILURE');
    assert.equal(check.summary().spendingLimitReached, false);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.counts().monitorCalls, 0);
});

test('a plot name containing an encoded quote survives the complete collection path', async () => {
    const path = '/residential-land-in-hyderabad-spid-P12345';
    const html = '<script type="application/ld+json">' + JSON.stringify({
        '@type': 'ItemList', itemListElement: [[{ name: 'Plot &quot;North&quot;', url: path }]],
    }) + '</script><script>window.__initialData__ = ' + JSON.stringify({ search: { properties: [{
        PD_URL: path, PREFERENCE: 'S', MIN_PRICE: 2_400_000, PROPERTY_TYPE: 'Residential Land',
        SUPER_AREA: 200, SUPERAREA_UNIT: 'sq.yards',
    }] } }) + ';</script>';
    const check = harness([html]);
    await scrapeProperties({ maxResults: 1, searchUrls: [
        'https://www.99acres.com/residential-land-plots-for-sale-in-hyderabad-ffid',
    ] }, check.runtime);
    assert.equal(check.rows.length, 1);
    assert.equal(check.rows[0].title, 'Plot "North"');
    assert.equal(check.rows[0].price, 2_400_000);
    assert.equal(check.rows[0].propertyUrl, 'https://www.99acres.com' + path);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.summary().requestAttempts, 1);
    assert.equal(check.counts().recoveries, 0);
});

for (const phase of ['input', 'proxy', 'source', 'billing'] as const) {
    test(`a summary write outage preserves the original ${phase} failure`, async () => {
        const check = harness(phase === 'billing' ? [listings([1])] : []);
        const expected = phase === 'input' ? 'INPUT_INVALID'
            : phase === 'proxy' ? 'PROXY_CONFIGURATION'
                : phase === 'source' ? 'SOURCE_HTTP' : 'OUTPUT_BILLING_FAILURE';
        const writeAttempts: string[] = [];
        check.runtime.setValue = async key => { writeAttempts.push(key); throw new Error('private summary storage error'); };
        if (phase === 'proxy') {
            check.runtime.createProxy = async () => { throw new Error('private proxy failure'); };
            check.runtime.setStatus = async () => { throw new Error('private status update error'); };
        }
        if (phase === 'source') check.runtime.fetchPage = async () => {
            throw new PropertyFailureError({ category: 'SOURCE_HTTP', message: 'HTTP 403', httpStatus: 403, attempts: 1 });
        };
        if (phase === 'billing') check.runtime.pushRecord = async () => { throw new Error('private billing error'); };
        const input = phase === 'input' ? { cities: [123] } as never : {};
        await assert.rejects(scrapeProperties(input, check.runtime), error => {
            assert.ok(error instanceof PropertyFailureError);
            assert.equal(error.info.category, expected);
            if (phase === 'source') assert.equal(error.info.httpStatus, 403);
            assert.doesNotMatch(error.message, /private/);
            return true;
        });
        assert.deepEqual(writeAttempts, ['RUN_SUMMARY']);
        assert.equal(check.rows.length, 0);
        assert.equal(check.counts().monitorCalls, 0);
    });
}

test('monitor failure preserves delivered rows but is never reported as a successful baseline', async () => {
    const check = harness([listings([1])]);
    check.runtime.saveMonitor = async () => { throw new PropertyMonitorError('CSV export unavailable', false); };
    await assert.rejects(scrapeProperties({ maxResults: 1, monitorStoreName: 'broken-watch' }, check.runtime),
        /requested monitor update failed/);
    assert.equal(check.rows.length, 1);
    assert.equal((check.values.get('PROPERTY_REPORT') as { historyCommitted: boolean }).historyCommitted, false);
    assert.equal(check.summary().stopReason, 'MONITOR_UPDATE_FAILURE');
    assert.equal((check.summary().terminalFailure as { category: string }).category, 'MONITOR_UPDATE_FAILURE');
});

for (const historyCommitted of [false, true, 'unknown'] as const) {
    for (const failedWrite of ['RUN_SUMMARY', 'PROPERTY_REPORT', 'both'] as const) {
        test(`monitor failure keeps its cause and independently attempts diagnostics (${historyCommitted}, ${failedWrite})`, async () => {
            const check = harness([listings([1])]);
            const originalError = new PropertyMonitorError('Simulated private storage failure', historyCommitted);
            check.runtime.saveMonitor = async () => { throw originalError; };
            let summaryWrites = 0;
            const diagnosticWrites: string[] = [];
            check.runtime.setValue = async (key, value) => {
                if (key === 'RUN_SUMMARY') summaryWrites += 1;
                if (key === 'PROPERTY_REPORT' || summaryWrites > 1) {
                    diagnosticWrites.push(key);
                    if (key === failedWrite || failedWrite === 'both') throw new Error('private diagnostic storage error');
                }
                check.values.set(key, structuredClone(value));
            };
            await assert.rejects(scrapeProperties({ maxResults: 1, monitorStoreName: 'diagnostic-watch' }, check.runtime), error => {
                assert.ok(error instanceof PropertyFailureError);
                assert.equal(error.info.category, 'MONITOR_UPDATE_FAILURE');
                assert.equal(error.cause, originalError);
                return true;
            });
            assert.deepEqual(diagnosticWrites, ['RUN_SUMMARY', 'PROPERTY_REPORT']);
            assert.equal(check.rows.length, 1);
            if (failedWrite === 'RUN_SUMMARY') {
                const report = check.values.get('PROPERTY_REPORT') as { historyCommitted: boolean | 'unknown'; coverage: { stopReason: string } };
                assert.equal(report.historyCommitted, historyCommitted);
                assert.equal(report.coverage.stopReason, 'MONITOR_UPDATE_FAILURE');
            }
            if (failedWrite === 'PROPERTY_REPORT') assert.equal(check.summary().stopReason, 'MONITOR_UPDATE_FAILURE');
            assert.doesNotMatch(JSON.stringify([...check.values.values()]), /private storage failure|private diagnostic/);
        });
    }
}

test('an empty portal plus a failed portal is incomplete, not a successful empty watchlist', async () => {
    const check = harness(['No matching properties found']);
    const fetchPage = check.runtime.fetchPage;
    check.runtime.fetchPage = async (url, proxy, options) => {
        if (new URL(url).hostname.endsWith('99acres.com')) {
            throw new PropertyFailureError({ category: 'SOURCE_HTTP', message: 'HTTP 403', httpStatus: 403, attempts: 3 });
        }
        return fetchPage(url, proxy, options);
    };
    await assert.rejects(scrapeProperties({ source: 'both', maxResults: 25, monitorStoreName: 'incomplete-empty' }, check.runtime), error => {
        assert.ok(error instanceof PropertyFailureError);
        assert.equal(error.info.category, 'SOURCE_HTTP');
        assert.equal(error.info.httpStatus, 403);
        assert.match(error.message, /incomplete/i);
        assert.doesNotMatch(error.message, /All property pages failed/);
        return true;
    });
    assert.equal(check.rows.length, 0);
    assert.equal(check.summary().processedPages, 1);
    assert.equal(check.summary().failedPages, 1);
    assert.equal(check.summary().stopReason, 'SOURCE_FAILURE');
    assert.equal((check.summary().terminalFailure as { httpStatus: number }).httpStatus, 403);
    assert.equal(check.counts().monitorCalls, 0);
    assert.ok(!check.statuses.some(message => /no listings matched/i.test(message)));
});

test('fully confirmed-empty portals may save an honest empty watchlist', async () => {
    const check = harness(['No matching properties found', 'No matching properties found']);
    await scrapeProperties({ source: 'both', maxResults: 25, monitorStoreName: 'confirmed-empty' }, check.runtime);
    assert.equal(check.rows.length, 0);
    assert.equal(check.summary().processedPages, 2);
    assert.equal(check.summary().failedPages, 0);
    assert.equal(check.summary().terminalFailure, null);
    assert.equal(check.counts().monitorCalls, 1);
    assert.match(check.statuses.at(-1)!, /no listings matched/i);
});

test('two full watchlist runs commit baseline then repeat history and CSV without platform writes', async () => {
    let state: unknown = null;
    let releases = 0;
    const reports: Array<Record<string, unknown>> = [];
    const csvs: string[] = [];
    const baseline = harness([listings([1])]);
    const repeat = harness([listings([1])]);
    const saveMonitor: PropertyScrapeRuntime['saveMonitor'] = async (_name, rows, scope, _observedAt, threshold, coverage) => {
        await commitPropertyMonitor({
            loadState: async () => state,
            prolongLock: async () => {},
            saveCsv: async csv => { csvs.push(csv); },
            commitState: async next => { state = structuredClone(next); },
            saveReport: async report => { reports.push(report as unknown as Record<string, unknown>); },
            releaseLock: async () => { releases += 1; },
        }, rows, scope, `2026-10-${reports.length + 10}T10:00:00.000Z`, threshold, coverage);
    };
    baseline.runtime.saveMonitor = saveMonitor;
    repeat.runtime.saveMonitor = saveMonitor;
    const input = { maxResults: 1, monitorStoreName: 'clean-repeat' };
    await scrapeProperties(input, baseline.runtime);
    await scrapeProperties(input, repeat.runtime);
    assert.equal(releases, 2);
    assert.equal(reports[0].baseline, true);
    assert.equal(reports[1].baseline, false);
    assert.equal((reports[0].changes as Array<{ change: string }>)[0].change, 'FIRST_SEEN');
    assert.equal((reports[1].changes as Array<{ change: string }>)[0].change, 'UNCHANGED');
    assert.match(csvs[0], /FIRST_SEEN/);
    assert.match(csvs[1], /UNCHANGED/);
});

test('a new watchlist waits briefly for its lock request to reach the queue head', async () => {
    const heads = [[], [], [{ id: 'writer' }]];
    const waits: number[] = [];
    assert.equal(await lockMonitorWriter(async () => ({ items: heads.shift() ?? [] }), 'writer', 4, async ms => { waits.push(ms); }), 'writer');
    assert.deepEqual(waits, [1500, 3000]);
    // A lock held by a concurrent run is still reported, after a bounded wait.
    let calls = 0;
    assert.equal(await lockMonitorWriter(async () => { calls += 1; return { items: [{ id: 'other' }] }; }, 'writer', 3, async () => {}), null);
    assert.equal(calls, 3);
});

test('zero charge budget defers a well-formed PIN without lookup, request or watchlist update', async () => {
    const check = harness([], 0);
    check.runtime.fetchPincode = async () => { throw new Error('unexpected postal lookup'); };
    check.runtime.fetchLocationSuggestions = async () => { throw new Error('unexpected location lookup'); };
    await scrapeProperties({ cities: ['560001'], monitorStoreName: 'budget-watch' }, check.runtime);
    assert.equal(check.summary().stopReason, 'SPENDING_LIMIT');
    assert.equal(check.summary().terminalFailure, null);
    assert.equal(check.summary().savedListings, 0);
    assert.equal(check.urls.length, 0);
    assert.deepEqual(check.counts(), { proxyCalls: 0, waits: 0, recoveries: 0, monitorCalls: 0 });
});

test('zero charge budget still rejects a structurally invalid city input', async () => {
    const check = harness([], 0);
    await assert.rejects(scrapeProperties({ cities: ['India'] }, check.runtime),
        error => error instanceof PropertyFailureError && error.info.category === 'INPUT_INVALID');
    assert.equal(check.urls.length, 0);
    assert.equal(check.summary().stopReason, 'INPUT_INVALID');
});

for (const path of ['suggest', 'pin'] as const) {
    test('terminal proxy failure during '+path+' preflight cannot become a property request or empty success', async () => {
        const check = harness([]);
        const fatal = new PropertyFailureError({ category: 'PROXY_AUTHENTICATION', message: 'Safe proxy failure', httpStatus: 407 }, false, true);
        check.runtime.fetchLocationSuggestions = async () => { if (path === 'suggest') throw fatal; return {}; };
        check.runtime.fetchPincode = async () => { throw fatal; };
        await assert.rejects(scrapeProperties({ cities: [path === 'pin' ? '560001' : 'Kokapet'], monitorStoreName: 'budget-watch' }, check.runtime),
            error => error === fatal);
        assert.equal(check.summary().stopReason, 'PROXY_CONFIGURATION_FAILURE');
        assert.equal(check.summary().requestAttempts, 0);
        assert.equal(check.rows.length, 0);
        assert.equal(check.urls.length, 0);
        assert.equal(check.counts().monitorCalls, 0);
    });
}

test('automatic proxy input reaches SDK unchanged and source refusal is not retried', async () => {
    for (const choice of [{ useApifyProxy: true }, { useApifyProxy: true, apifyProxyGroups: [] },
        { useApifyProxy: true, apifyProxyCountry: 'US' }]) {
        const check = harness([]);
        const configurations: unknown[] = [];
        let requests = 0;
        check.runtime.createProxy = async cfg => {
            configurations.push(cfg); return { newUrl: async () => 'http://127.0.0.1:9999' };
        };
        check.runtime.fetchPage = (url, proxy, options) => fetchHtml(url, proxy, options, {
            fetch: (async () => { requests += 1; return new Response('Forbidden', { status: 403 }); }) as typeof fetch,
            delay: async () => {}
        });
        await assert.rejects(scrapeProperties({ maxResults: 2, proxyConfiguration: choice }, check.runtime),
            error => error instanceof PropertyFailureError && error.info.httpStatus === 403);
        assert.deepEqual(configurations, [choice]);
        assert.equal(requests, 1);
        assert.equal(check.rows.length, 0);
    }
});

for (const [status, body] of [[403, 'Forbidden'], [429, 'Rate limited'], [200, '<html>Access denied captcha</html>']] as const) {
    test('source refusal '+status+' stops all its remaining cities but preserves the other portal', async () => {
        const check = harness([]);
        const requests: string[] = [];
        check.runtime.fetchPage = (url, proxy, options) => fetchHtml(url, proxy, options, {
            fetch: (async () => {
                const source = url.includes('99acres') ? '99acres' : 'magicbricks';
                requests.push(source);
                return source === '99acres' ? new Response(acresListings([42])) : new Response(body, { status });
            }) as typeof fetch,
            delay: async () => {},
        });
        await scrapeProperties({ source: 'both', cities: ['Mumbai', 'Pune'], maxResults: 8 }, check.runtime);
        assert.equal(requests.filter(source => source === 'magicbricks').length, 1);
        assert.ok(requests.some(source => source === '99acres'));
        assert.ok(check.rows.length > 0 && check.rows.every(row => row.source === '99acres'));
        assert.deepEqual(check.summary().sourcesStoppedOnAccessRefusal, ['magicbricks']);
        assert.ok(Number(check.summary().skippedJobsAfterSourceRefusal) > 0);
        assert.equal(check.summary().failedPages, 1);
    });
}
