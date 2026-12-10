import assert from 'node:assert/strict';
import test from 'node:test';
import { Response, type fetch } from 'undici';
import { normalizeInput } from './input.js';
import { buildJobs, completeSinglePage, fetchHtml, parseKindPage, scrapeProperties, type PropertyScrapeRuntime } from './routes.js';
import type { PropertyRecord, ScrapeJob } from './types.js';

// JSON-LD and page-state shapes copied from live pages on 10 Dec 2026 (values trimmed).
const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const filler = (bytes: number) => `<div>${'x'.repeat(bytes)}</div>`;

const MB_LISTING_URL = 'https://www.magicbricks.com/propertyDetails/3-BHK-1690-Sq-ft-Multistorey-Apartment-FOR-Sale-C-V-Raman-Nagar-in-Bangalore&id=4d423836343532333037';
const MB_LISTING = ld({ '@context': 'https://schema.org/', type: 'Apartment', name: '3 BHK Multistorey Apartment 1690', url: MB_LISTING_URL,
    numberOfRooms: 3, address: { '@type': 'PostalAddress', addressLocality: 'C V Raman Nagar', addressRegion: 'Bangalore' },
    geo: { '@type': 'GeoCoordinates', longitude: 77.667531, latitude: 12.980716 }, floorSize: { '@type': 'QuantitativeValue', name: '1690 FTK' } })
    + ld({ '@type': ['Product', 'RealEstateListing'], name: '3 BHK 1690 Sqft Flat For Sale in Vivek Paradise, C V Raman Nagar, Bangalore',
        description: 'Ready to Move ✓ Semi-Furnished ✓ 3(Out of 4) floor ✓ 3 Beds ✓ 2 Baths. Call 9876543210',
        url: MB_LISTING_URL.replace('https:', 'http:'), image: ['https://img.staticmb.com/a.jpg'],
        offers: { '@type': 'Offer', priceCurrency: 'INR', price: 11000000 },
        mainEntity: { amenityFeature: [{ name: 'Parking', value: '1 Covered' }, { name: 'Furnishing', value: 'Semi-Furnished' }] } });

const MB_PROJECT_URL = 'https://www.magicbricks.com/sobha-dream-acres-panathur-bangalore-pdpid-4d4235303832373635';
const MB_PROJECT = ld({ '@type': ['ApartmentComplex', 'Residence', 'Product'], name: 'Sobha Dream Acres', url: MB_PROJECT_URL,
    offers: [{ '@type': 'AggregateOffer', priceCurrency: 'INR', lowPrice: '14000000', highPrice: '14070000' }],
    address: { addressLocality: 'Panathur', addressRegion: 'Bangalore', streetAddress: 'Balagere Panathur Road' },
    geo: { latitude: 12.56, longitude: 77.43 }, description: 'Sobha Dream Acres reshapes urban living.' });

const ACRES_LISTING_URL = 'https://www.99acres.com/3-bhk-bedroom-apartment-flat-for-sale-in-shivaji-park-south-mumbai-1200-sqft-r1-spid-G94259874';
const ACRES_LISTING = '<meta data-react-helmet="true" property="og:title" content="3 BHK in Shivaji Park at ₹6 Cr"/>'
    + ld({ '@context': 'https://schema.org', '@type': 'Apartment', name: '3BHK 3Baths Flat for Sale in Indravadan, Shivaji Park, Dadar',
        description: 'Constructed on a super built up area of 1200 sq.Ft., the flat comprises 3 bedroom(s).', numberOfRooms: '3',
        numberOfBathroomsTotal: '3', floorLevel: '11', floorSize: '1200.0 sqft', url: ACRES_LISTING_URL,
        address: { '@type': 'PostalAddress', name: 'Indravadan', streetAddress: 'Shivaji Park', addressLocality: 'Mumbai South' },
        geo: { latitude: '19.0257', longitude: '72.8408' } });

const ACRES_PROJECT_URL = 'https://www.99acres.com/amrapali-verona-heights-techzone-4-greater-noida-west-greater-noida-npxid-r4720';
const ACRES_PROJECT = ld({ '@type': 'Product', name: 'Amrapali Verona Heights', description: 'Under Construction project.',
    offers: { '@type': 'AggregateOffer', priceCurrency: 'INR', lowPrice: 7605000, highPrice: 16653000 } })
    + ld({ '@type': 'Residence', address: { addressLocality: 'Techzone 4 Greater Noida West', addressRegion: 'Greater Noida' } })
    + ld({ '@type': 'Place', geo: { latitude: '28.5856', longitude: '77.43155' } });

const job = (url: string): ScrapeJob => buildJobs(normalizeInput({ searchUrls: [url] }), ['magicbricks', '99acres'])[0];
const only = (rows: PropertyRecord[]) => { assert.equal(rows.length, 1); return rows[0]; };

test('a MagicBricks listing page becomes one complete record', () => {
    const row = only(parseKindPage(MB_LISTING, job(MB_LISTING_URL)));
    assert.deepEqual([row.propertyId, row.price, row.priceDisplay, row.area, row.areaUnit, row.pricePerSqft],
        ['4d423836343532333037', 11_000_000, 'INR 1.1 Cr', 1690, 'sqft', 6509]);
    assert.deepEqual([row.bhk, row.bathrooms, row.locality, row.city, row.projectName, row.furnishing, row.parking, row.status],
        [3, 2, 'C V Raman Nagar', 'Bangalore', 'Vivek Paradise', 'Semi-Furnished', '1 Covered', 'Ready to move']);
    assert.equal(row.propertyUrl, MB_LISTING_URL);
    assert.equal(row.cityQuery, 'Bangalore');
    assert.doesNotMatch(row.description ?? '', /9876543210/);
});

test('project pages become one project record with the price range', () => {
    const mb = only(parseKindPage(MB_PROJECT, job(MB_PROJECT_URL)));
    assert.deepEqual([mb.propertyId, mb.propertyType, mb.price, mb.priceDisplay, mb.locality, mb.city, mb.projectName],
        ['4d4235303832373635', 'Project', 14_000_000, 'INR 1.4 Cr - 1.41 Cr', 'Panathur', 'Bangalore', 'Sobha Dream Acres']);
    const acres = only(parseKindPage(ACRES_PROJECT, job(ACRES_PROJECT_URL)));
    assert.deepEqual([acres.propertyId, acres.price, acres.priceDisplay, acres.locality, acres.city, acres.latitude, acres.status],
        ['r4720', 7_605_000, 'INR 76.05 Lac - 1.67 Cr', 'Techzone 4 Greater Noida West', 'Greater Noida', 28.5856, 'Under construction']);
});

test('a 99acres listing page takes its asking price from its own og:title', () => {
    const row = only(parseKindPage(ACRES_LISTING, job(ACRES_LISTING_URL)));
    assert.deepEqual([row.propertyId, row.price, row.area, row.bhk, row.locality, row.pricePerSqft], ['G94259874', 60_000_000, 1200, 3, 'Shivaji Park', 50_000]);
});

test('a single page stops reading once its own record is complete', () => {
    const page = MB_LISTING + filler(200_000);
    const prefix = completeSinglePage(page.slice(0, MB_LISTING.length + 10), job(MB_LISTING_URL));
    assert.ok(prefix, 'the record is complete before the page body');
    assert.equal(completeSinglePage(MB_LISTING.slice(0, MB_LISTING.length - 40), job(MB_LISTING_URL)), null, 'a cut JSON-LD block is not complete');
});

test('project directories list each project once with locality and price', () => {
    const mbUrl = 'https://www.magicbricks.com/new-projects-Bangalore';
    const projectUrl = 'https://www.magicbricks.com/mohan-altura-varthur-bangalore-pdpid-4d4235333332303333';
    const mbHtml = ld({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Mohan Altura', url: projectUrl }] })
        + `<div class="projdis__prjcard"><a href="${projectUrl}"><img alt=""/></a><h2>Mohan Altura</h2><div>Varthur, Bangalore</div>`
        + '<div class="mghome__prjblk__price">₹ 1.24 Cr - ₹ 1.82 Cr</div><div>2 ,3 BHK | Ready To Move</div></div>';
    const mb = only(parseKindPage(mbHtml, job(mbUrl)));
    assert.deepEqual([mb.propertyId, mb.propertyType, mb.price, mb.bhk, mb.locality, mb.city, mb.status],
        ['4d4235333332303333', 'Project', 12_400_000, 2, 'Varthur', 'Bangalore', 'Ready to move']);

    const acresUrl = 'https://www.99acres.com/new-projects-in-mumbai-ffid';
    const summary = JSON.stringify(JSON.stringify([{ MIN_PRICE: '117300000', MAX_PRICE: '158320000' }, { MIN_PRICE: '200000000', MAX_PRICE: '380000000' }]));
    const state = { npsrpState: { searchResultsData: { data: { newProjects: [
        { NAME: 'Runwal Raaya', PROJECT_LANDING_URL: '/runwal-raaya-worli-south-mumbai-npxid-r444343', displayPrice: '₹ 12.51 - 38 Cr',
            LOCALITY_LABEL: 'Worli', CITY_LABEL: 'Mumbai South', LOCALITYCITY: 'Worli, Mumbai South', LATITUDE: 18.99, LONGITUDE: 72.82,
            BUILDERNAME: 'Runwal Realty', POSSESSION_STATUS: 'New Launch', propTypeStr: '3, 4, 5 BHK Apartment', PROJECT_SUMMARY_JSON: summary,
            RERA_DETAILS: JSON.stringify({ REGISTRATION_NUMBER: 'P51900080252' }), IMAGE: '"https://newprojects.99acres.com/a.jpg"' },
        { NAME: 'Off-site', PROJECT_LANDING_URL: 'https://example.com/x-npxid-r1' },
    ] } } } };
    const acresHtml = `<script>window.__initialData__ = ${JSON.stringify(state)};</script>`;
    const acres = only(parseKindPage(acresHtml, job(acresUrl)));
    assert.deepEqual([acres.propertyId, acres.price, acres.priceDisplay, acres.bhk, acres.locality, acres.city, acres.listedBy, acres.reraId, acres.imagesCount],
        ['r444343', 117_300_000, 'INR 12.51 - 38 Cr', 3, 'Worli', 'Mumbai South', 'Runwal Realty', 'P51900080252', 1]);
    assert.equal(acres.propertyUrl, 'https://www.99acres.com/runwal-raaya-worli-south-mumbai-npxid-r444343');
});

test('a pasted listing URL is fetched once, read as a prefix and saved', async () => {
    const rows: PropertyRecord[] = [];
    let requests = 0;
    let earlyStops = 0;
    const runtime: PropertyScrapeRuntime = {
        createProxy: async () => ({ newUrl: async () => 'http://127.0.0.1:9999' }), remainingChargeCount: () => Infinity,
        fetchPage: (url, proxy, options) => fetchHtml(url, proxy, { ...options, onEarlyStop: () => { earlyStops += 1; options.onEarlyStop?.(); } }, {
            fetch: (async () => { requests += 1; return new Response(MB_LISTING + filler(300_000)); }) as typeof fetch,
            delay: async () => {},
        }),
        pushRecord: async row => { rows.push(row); return { chargedCount: 1, eventChargeLimitReached: false }; },
        setValue: async () => {}, setStatus: async () => {}, saveMonitor: async () => {}, wait: async () => {},
    };
    await scrapeProperties({ searchUrls: [MB_LISTING_URL], maxResults: 50 }, runtime);
    assert.equal(requests, 1);
    assert.equal(earlyStops, 1);
    assert.deepEqual(rows.map(row => [row.propertyId, row.price]), [['4d423836343532333037', 11_000_000]]);
});

test('a city landing URL searches that city results page instead', () => {
    const [search] = normalizeInput({ searchUrls: ['https://www.magicbricks.com/property-for-sale-rent-in-Navi-Mumbai/residential-real-estate-Navi-Mumbai'],
        transactionType: 'rent' }).searchUrls;
    assert.equal(search.url, 'https://www.magicbricks.com/property-for-rent/residential-real-estate?cityName=Navi%20Mumbai');
    assert.deepEqual([search.transactionType, search.city, search.pageKind], ['rent', 'Navi Mumbai', undefined]);
    const [premium] = normalizeInput({ searchUrls: ['https://www.magicbricks.com/property-for-sale-rent-in-Bangalore/premium-residential-real-estate-Bangalore?category=S'],
        transactionType: 'rent' }).searchUrls;
    assert.equal(premium.url, 'https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=Bangalore');
});
