import { Actor, log } from 'apify';
import { fetch, ProxyAgent, type Dispatcher } from 'undici';
import { createHash } from 'node:crypto';
import { wasPushedRecordSaved, type PushDataChargeResult } from './billing.js';
import { normalizeInput, requestedApifyGroups, searchUrlStartPage } from './input.js';
import { PropertyFailureError, propertyFailure, type PropertyFailureInfo } from './failures.js';
import { addPropertyIntelligence, monitorScope, propertyKey, squareFeet } from './property-intelligence.js';
import { PropertyMonitorError, savePropertyMonitor } from './property-monitor.js';
import { readCanonical99State, type Canonical99State } from './99acres-state.js';
import { readInitial99State } from './99acres-initial-state.js';
import { isIndianStateName, parseCityInput, suggestMagicBricksCity } from './city-aliases.js';
import {
    INDIA_POST_PINCODE_URL, MAGICBRICKS_AUTOSUGGEST_URL, resolveLocationInput, type LocationLookup, type LocationResolution, type LocationSuggestion,
} from './location-resolver.js';
import type { ActorInput, NormalizedInput, PropertyRecord, PropertySource, ScrapeJob } from './types.js';

const CHARGE_EVENT_NAME = 'property-scraped';
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_HTML_BYTES = 12 * 1024 * 1024;
// A third connection is cheap compared with a failed paid run and gives
// residential rotation one more chance to recover from transient challenges.
// Permanent HTTP failures and confirmed-empty searches still stop immediately.
const MAX_REQUEST_ATTEMPTS = 3;
const REQUEST_HEADERS = {
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-IN,en;q=0.9',
    'cache-control': 'no-cache',
    'pragma': 'no-cache',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
};

type ProxyConfiguration = Awaited<ReturnType<typeof Actor.createProxyConfiguration>>;
type PageProxy = Pick<NonNullable<ProxyConfiguration>, 'newUrl'> | undefined;
type ConnectionPath = 'recommended-residential-in' | 'direct' | 'custom-proxy';
type ObservedConnection = ConnectionPath | 'not-established';
const RESIDENTIAL_INDIA_PROXY = { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'IN' } as const;
type AnyObject = Record<string, unknown>;
type StateListing = Omit<Partial<PropertyRecord>, 'area'> & {
    area?: { value: number | null; unit: string | null };
};

// Exercise the whole collection/billing/reporting path offline, not only its helpers.
export interface PropertyScrapeRuntime {
    createProxy(configuration: Record<string, unknown> | undefined): Promise<PageProxy>;
    remainingChargeCount(): number;
    fetchPage(url: string, proxy: PageProxy, options: FetchHtmlOptions): Promise<string>;
    pushRecord(record: PropertyRecord): Promise<PushDataChargeResult>;
    setValue(key: string, value: unknown): Promise<void>;
    setStatus(message: string): Promise<void>;
    saveMonitor: typeof savePropertyMonitor;
    wait(ms: number): Promise<void>;
    /** MagicBricks autosuggest JSON for City-field text. Absent: static tables only. */
    fetchLocationSuggestions?(text: string, proxy: PageProxy): Promise<unknown>;
    /** India Post JSON for a 6-digit PIN code. Absent: PIN codes cannot be resolved. */
    fetchPincode?(pin: string): Promise<unknown>;
}

const LOOKUP_TIMEOUT_MS = 15_000;
const LOOKUP_MAX_BYTES = 1024 * 1024;

async function fetchLookupJson(url: string, proxy: PageProxy, headers: Record<string, string>): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        let dispatcher: Dispatcher | undefined;
        try {
            const proxyUrl = proxy ? await proxy.newUrl() : undefined;
            dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
            const response = await fetch(url, { headers, dispatcher, signal: createRequestSignal(LOOKUP_TIMEOUT_MS) });
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error(`Location lookup returned HTTP ${response.status}`);
            }
            return JSON.parse(await readBoundedResponseText(response, LOOKUP_MAX_BYTES));
        } catch (error) {
            lastError = error;
        } finally {
            try { await dispatcher?.destroy(); } catch { /* cleanup only */ }
        }
    }
    throw lastError;
}

const actorRuntime: PropertyScrapeRuntime = {
    createProxy: configuration => Actor.createProxyConfiguration(configuration),
    remainingChargeCount: () => {
        const charging = Actor.getChargingManager();
        return charging.getPricingInfo().isPayPerEvent
            ? charging.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME) : Infinity;
    },
    fetchPage: fetchHtml,
    pushRecord: record => Actor.pushData(record, CHARGE_EVENT_NAME),
    setValue: (key, value) => Actor.setValue(key, value),
    setStatus: async message => { await Actor.setStatusMessage(message); },
    saveMonitor: savePropertyMonitor,
    wait: delay,
    fetchLocationSuggestions,
    fetchPincode: fetchPincodeLookup,
};

export function fetchLocationSuggestions(text: string, proxy: PageProxy): Promise<unknown> {
    return fetchLookupJson(`${MAGICBRICKS_AUTOSUGGEST_URL}${encodeURIComponent(text)}`, proxy, {
        ...REQUEST_HEADERS, accept: 'application/json, text/javascript, */*; q=0.01',
        'x-requested-with': 'XMLHttpRequest', referer: 'https://www.magicbricks.com/',
    });
}

export function fetchPincodeLookup(pin: string): Promise<unknown> {
    return fetchLookupJson(`${INDIA_POST_PINCODE_URL}${encodeURIComponent(pin)}`, undefined, {
        accept: 'application/json', 'user-agent': REQUEST_HEADERS['user-agent'],
    });
}

/** Resolve every City-field entry once. Lookups follow the run's connection;
 * a lookup rejected on the no-proxy or datacenter route is retried once through
 * Residential India, the same rule page requests follow. */
async function resolveCityInputs(input: NormalizedInput, runtime: PropertyScrapeRuntime, proxy: PageProxy,
    direct: boolean, allowLookups: boolean): Promise<Map<string, LocationResolution>> {
    const resolutions = new Map<string, LocationResolution>();
    if (input.searchUrls.length > 0) return resolutions;
    let fallbackProxy: PageProxy;
    const suggest = runtime.fetchLocationSuggestions;
    const lookup: LocationLookup | null = allowLookups && suggest ? {
        suggest: async text => {
            try { return await suggest(text, proxy); }
            catch (error) {
                if (!direct) throw error;
                fallbackProxy ??= await runtime.createProxy({ ...RESIDENTIAL_INDIA_PROXY });
                if (!fallbackProxy) throw error;
                return suggest(text, fallbackProxy);
            }
        },
        ...(runtime.fetchPincode ? { pincode: (pin: string) => runtime.fetchPincode!(pin) } : {}),
    } : null;
    const cache = new Map<string, Promise<LocationSuggestion[]>>();
    for (const city of input.cities) {
        const resolution = await resolveLocationInput(city, lookup, cache);
        resolutions.set(city, resolution);
        if (resolution.method !== 'static' || resolution.note) {
            log.info('Resolved City-field entry', { input: resolution.input, searched: resolution.searchText, method: resolution.method });
        }
    }
    return resolutions;
}

async function saveRunSummary(runtime: PropertyScrapeRuntime, value: unknown, failure?: PropertyFailureError): Promise<void> {
    try { await runtime.setValue('RUN_SUMMARY', value); }
    catch (error) {
        if (!failure) throw error;
        log.warning('Run summary could not be saved. Original failure retained.', {
            category: failure.info.category, httpStatus: failure.info.httpStatus,
        });
    }
}

export async function scrapeProperties(rawInput: ActorInput, runtime: PropertyScrapeRuntime = actorRuntime): Promise<void> {
    let input: NormalizedInput;
    try { input = normalizeInput(rawInput); }
    catch (error) {
        const failure = propertyFailure(error, 'INPUT_INVALID');
        await saveRunSummary(runtime, preflightFailureSummary('INPUT_INVALID', failure.info), failure);
        throw failure;
    }
    const configuredSources = resolveSources(input.source);
    const observedAt = new Date().toISOString();
    const savedRecords: PropertyRecord[] = [];
    const searchFailures = new Map<string, number>();
    const repeatedPages = new Set<string>();
    const sources: Array<Exclude<PropertySource, 'both'>> = input.searchUrls.length > 0
        ? [...new Set(input.searchUrls.map(search => search.source))] : configuredSources;
    const seen = new Set<string>();
    const sourceCounts = new Map<string, number>();
    const attemptedSources = new Set<string>();
    const exhaustedSearches = new Set<string>();
    let pushed = 0;
    let processedPages = 0;
    let failedPages = 0;
    // An exhausted limit is a requested stop, not a failed or empty source search.
    let spendingLimitReached = remainingPropertyCount(runtime) === 0;
    let proxyConfiguration: PageProxy;
    const requestedConnection = connectionPath(input.proxyConfiguration);
    const datacenterRoute = isApifyDatacenterRoute(input.proxyConfiguration);
    let effectiveConnection: ObservedConnection = 'not-established';
    // Live 6 Dec 2026: with the proxy switched off MagicBricks answers HTTP 403.
    // Switch once to the recommended Residential India route instead of failing.
    let activeConnection: ConnectionPath = requestedConnection;
    let residentialFallback: { used: boolean; reason: string | null } = { used: false, reason: null };
    if (!spendingLimitReached && requestedConnection !== 'direct') {
        try {
            proxyConfiguration = await runtime.createProxy(input.proxyConfiguration);
            if (!proxyConfiguration) {
                throw propertyFailure(new Error('Configured proxy was not created'), 'PROXY_CONFIGURATION');
            }
        }
        catch (error) {
            const failure = propertyFailure(error, 'PROXY_CONFIGURATION');
            await saveRunSummary(runtime, {
                ...preflightFailureSummary('PROXY_CONFIGURATION_FAILURE', failure.info, sources),
                connection: {
                    requested: requestedConnection, effective: 'not-established',
                    directFallbackUsed: false, directFallbackSucceeded: null, directFallbackReason: null,
                },
            }, failure);
            try { await runtime.setStatus(failure.message); }
            catch { log.warning('Proxy failure status could not be updated.', { category: failure.info.category }); }
            throw failure;
        }
    }
    const resolutions = await resolveCityInputs(input, runtime, proxyConfiguration,
        requestedConnection === 'direct' || datacenterRoute, !spendingLimitReached);
    const inputNotes = input.inputNotes ?? [];
    const locationResolutions = [...resolutions.values()].filter(item => item.method !== 'static' || item.note)
        .map(item => ({ input: item.input, searched: item.searchText, method: item.method, note: item.note }));
    const unresolvedInputs = [...resolutions.values()].filter(item => item.searchText === null);
    const jobs = buildJobs(input, configuredSources, resolutions);
    if (jobs.length === 0) {
        const failure = new PropertyFailureError({ category: 'INPUT_INVALID',
            message: `${unresolvedInputs.map(item => item.note).filter(Boolean).join(' ') || 'No searchable city was supplied.'} No listings were saved and none were charged.` });
        await saveRunSummary(runtime, { ...preflightFailureSummary('INPUT_INVALID', failure.info, sources), locationResolutions, inputNotes }, failure);
        throw failure;
    }
    // The route the user chose is known to be rejected until the Residential fallback takes over.
    const rejectedRoute = () => activeConnection === 'direct' || (datacenterRoute && !residentialFallback.used);
    const runNotes = () => [...inputNotes, ...locationResolutions.map(item => item.note),
        ...(residentialFallback.used && activeConnection === 'recommended-residential-in'
            ? ['The portal rejected the selected proxy setting, so this run used the recommended Residential India proxy.'] : [])]
        .filter((note): note is string => Boolean(note));
    let fatalBillingError: Error | null = null;
    let fatalProxyError: PropertyFailureError | null = null;
    const failureCategories: Record<string, number> = {};
    const failedPageDiagnostics: Array<PropertyFailureInfo & { source: string; page: number; city?: string }> = [];
    let requestAttempts = 0;
    let earlyStoppedPages = 0;
    let primary99StatePages = 0;
    const earlyStoppedSourcePages = { magicbricks: 0, '99acres': 0 };
    let decodedHtmlBytesRead = 0;

    log.info('Starting property scrape', {
        source: input.source,
        transactionType: input.transactionType,
        cities: input.cities,
        maxResults: input.maxResults,
        customSearchUrls: input.searchUrls.length,
    });

    for (const [jobIndex, job] of jobs.entries()) {
        if (pushed >= input.maxResults || spendingLimitReached || fatalBillingError || fatalProxyError) break;

        const searchKey = job.searchKey;
        if (exhaustedSearches.has(searchKey)) continue;
        const chargeableCount = remainingPropertyCount(runtime);
        if (chargeableCount === 0) {
            spendingLimitReached = true;
            break;
        }

        log.info(`Fetching ${job.source} ${job.transactionType} listings`, {
            city: job.city,
            page: job.page,
        });

        try {
            const softCap = Math.ceil(input.maxResults / sources.length);
            const balanceFirstPass = sources.length > 1 && attemptedSources.size < sources.length;
            const rowsNeeded = Math.min(input.maxResults - pushed, chargeableCount,
                balanceFirstPass ? softCap - (sourceCounts.get(job.source) ?? 0) : input.maxResults - pushed);
            let parsedRecords: PropertyRecord[] = [];
            let canonical99: Canonical99State | null = null;
            const current99State = (html: string) => {
                if (!canonical99 || canonical99.complete === false) {
                    const alreadyRecognized = Boolean(canonical99);
                    const nextState = readCanonical99State(html);
                    const nativeState = rowsNeeded === 1 ? readInitial99State(html) : null;
                    // If both schema-identified formats exist, the first primary
                    // source frame wins regardless of network chunk boundaries.
                    canonical99 = nativeState && (!nextState || nativeState.sourceStart! < nextState.sourceStart!)
                        ? nativeState : nextState;
                    if (canonical99 && !alreadyRecognized) primary99StatePages += 1;
                }
                return canonical99;
            };
            const fetchOptions: FetchHtmlOptions = {
                failFastOnRejection: rejectedRoute(),
                validate: html => {
                    parsedRecords = job.pageKind ? parseKindPage(html, job)
                        : job.source === 'magicbricks' ? parseMagicBricks(html, job) : parse99Acres(html, job, current99State(html));
                    return classifyPropertyPage(html, parsedRecords.length);
                },
                completePrefix: job.pageKind ? (job.pageKind === 'projects' ? undefined : text => completeSinglePage(text, job))
                    : job.source === 'magicbricks'
                    ? text => completeMagicPrefix(text, job, input, rowsNeeded, seen)
                    // Keep the already tested batch transport unchanged. Cost work here
                    // targets one requested row or a one-row remaining billing capacity.
                    : rowsNeeded === 1 ? text => complete99Prefix(text, job, input, rowsNeeded, seen, current99State(text)) : undefined,
                onChunk: bytes => { decodedHtmlBytesRead += bytes; },
                onEarlyStop: () => { earlyStoppedPages += 1; earlyStoppedSourcePages[job.source] += 1; },
                onRequestAttempt: () => {
                    requestAttempts += 1;
                    // A retry is a fresh response, not a continuation of prior state.
                    canonical99 = null;
                    effectiveConnection = activeConnection;
                },
            };
            await runtime.fetchPage(job.url, proxyConfiguration, fetchOptions);
            processedPages += 1;

            if (parsedRecords.length === 0) {
                log.warning('No records parsed from page', { source: job.source, city: job.city, page: job.page });
                exhaustedSearches.add(searchKey);
            }
            if (parsedRecords.length > 0 && parsedRecords.every(record => seen.has(propertyKey(record)))) {
                repeatedPages.add(searchKey);
                exhaustedSearches.add(searchKey);
                log.warning('Repeated pagination page detected; stopping this search rather than paying for more duplicates.');
            }

            let pushedFromThisJob = 0;

            for (const parsedRecord of parsedRecords) {
                const record = addPropertyIntelligence(parsedRecord);
                if (pushed >= input.maxResults || spendingLimitReached || fatalBillingError) break;
                if (balanceFirstPass && (sourceCounts.get(job.source) ?? 0) >= softCap) break;

                const dedupeKey = propertyKey(record);
                if (seen.has(dedupeKey)) continue;
                if (!passesPriceFilter(record, input)) continue;

                try {
                    if (remainingPropertyCount(runtime) === 0) {
                        spendingLimitReached = true;
                        break;
                    }
                    const chargeResult = await runtime.pushRecord(record);
                    const recordWasSaved = wasPushedRecordSaved(chargeResult);

                    if (recordWasSaved) {
                        seen.add(dedupeKey);
                        pushed += 1;
                        pushedFromThisJob += 1;
                        sourceCounts.set(job.source, (sourceCounts.get(job.source) ?? 0) + 1);
                        savedRecords.push(record);
                    }

                    if (chargeResult.eventChargeLimitReached || remainingPropertyCount(runtime) === 0) {
                        spendingLimitReached = true;
                        log.info('User spending limit reached; stopping before more property pages are requested.');
                        break;
                    }
                } catch (error) {
                    fatalBillingError = propertyFailure(error, 'OUTPUT_BILLING_FAILURE');
                    await runtime.setStatus('Stopped because property output billing failed.');
                    log.error('Stopping property scrape because dataset push with property-scraped charge failed.', {
                        category: 'OUTPUT_BILLING_FAILURE',
                    });
                    throw fatalBillingError;
                }
            }

            attemptedSources.add(job.source);
            log.info('Parsed page complete', {
                source: job.source,
                city: job.city,
                page: job.page,
                parsed: parsedRecords.length,
                pushedFromThisJob,
                totalPushed: pushed,
            });
        } catch (error) {
            // Billing/output failures are not portal failures and must not trigger source recovery.
            if (fatalBillingError) break;
            attemptedSources.add(job.source);
            failedPages += 1;
            const failure = propertyFailure(error);
            failureCategories[failure.info.category] = (failureCategories[failure.info.category] ?? 0) + 1;
            const diagnosticRecorded = failedPageDiagnostics.length < 20;
            if (diagnosticRecorded) failedPageDiagnostics.push({ ...failure.info, source: job.source, page: job.page,
                ...(job.isCustomUrl ? {} : { city: job.city }) });
            if (failure.stopRun) fatalProxyError = failure;
            searchFailures.set(searchKey, (searchFailures.get(searchKey) ?? 0) + 1);
            if (shouldStopFailedSearch(searchFailures.get(searchKey)!)
                || (rejectedRoute() && isSourceAccessRejection(failure.info))
                || (job.isCustomUrl && isMissingSearchPage(failure.info.httpStatus))
                // Page 1 of a city search answered "unknown city" (99acres 404, MagicBricks 500
                // after retries): later pages of the same search cannot exist either.
                || (!job.isCustomUrl && job.page === 1 && (isMissingSearchPage(failure.info.httpStatus)
                    || (job.source === 'magicbricks' && failure.info.httpStatus === 500)))) {
                exhaustedSearches.add(searchKey);
            }
            log.warning('Property page failed', {
                source: job.source,
                city: job.city,
                page: job.page,
                ...failure.info,
            });
            // Live 6 Dec 2026: without a proxy MagicBricks also serves a fake maintenance page.
            // Live 11 Dec 2026: both portals answer Apify datacenter IPs with HTTP 403, but not
            // always together (MagicBricks accepted a datacenter IP that 99acres rejected), so
            // the first rejection on any page switches the rest of the run.
            if (rejectedRoute() && !residentialFallback.used
                && (isSourceAccessRejection(failure.info) || failure.info.category === 'SOURCE_MAINTENANCE')) {
                residentialFallback = { used: true, reason: `${activeConnection === 'direct' ? 'no-proxy access' : 'datacenter proxy'} rejected (HTTP ${failure.info.httpStatus ?? failure.info.category})` };
                try {
                    const fallbackProxy = await runtime.createProxy({ ...RESIDENTIAL_INDIA_PROXY });
                    if (fallbackProxy) {
                        proxyConfiguration = fallbackProxy;
                        activeConnection = 'recommended-residential-in';
                        failedPages -= 1;
                        failureCategories[failure.info.category] -= 1;
                        if (failureCategories[failure.info.category] === 0) delete failureCategories[failure.info.category];
                        if (diagnosticRecorded) failedPageDiagnostics.pop();
                        // Only this search was stopped by the rejection; searches that
                        // ended for other reasons (empty, unknown city) stay ended.
                        searchFailures.delete(searchKey);
                        exhaustedSearches.delete(searchKey);
                        jobs.splice(jobIndex + 1, 0, job);
                        log.warning(`The portal rejected the ${residentialFallback.reason?.startsWith('datacenter') ? 'datacenter proxy' : 'no-proxy access'}; retrying through the recommended Residential India proxy.`);
                        continue;
                    }
                } catch (proxyError) {
                    log.warning('Residential India fallback could not be configured.', { error: propertyFailure(proxyError, 'PROXY_CONFIGURATION').message });
                }
            }
            // A misspelt city ("Banglore") gets MagicBricks HTTP 500 / 99acres 404.
            // Only then, retry this search once under the closest known city.
            const corrected = correctedCityJobs(jobs, jobIndex, failure.info.httpStatus);
            if (corrected) {
                failedPages -= 1;
                failureCategories[failure.info.category] -= 1;
                if (failureCategories[failure.info.category] === 0) delete failureCategories[failure.info.category];
                const last = failedPageDiagnostics.at(-1);
                if (last && last.source === job.source && last.page === job.page && last.city === job.city) failedPageDiagnostics.pop();
                exhaustedSearches.add(searchKey);
                log.info('The portal did not recognise the city; retrying with the closest known city', {
                    source: job.source, city: job.city, correctedCity: corrected,
                });
            }
        }

        // A bad proxy credential/configuration affects every city and portal.
        // Do not multiply the same permanent failure across subsequent jobs.
        if (fatalProxyError) break;

        if (shouldDelayBeforeNextJob(
            pushed,
            input.maxResults,
            spendingLimitReached,
            fatalBillingError,
            jobs.slice(jobIndex + 1).some(next => !exhaustedSearches.has(next.searchKey)),
        )) {
            await runtime.wait(randomInt(400, 900));
        }
    }

    const terminalFailure = fatalBillingError ? propertyFailure(fatalBillingError, 'OUTPUT_BILLING_FAILURE')
        : fatalProxyError ?? (!spendingLimitReached && pushed === 0 && (shouldFailEmptyRun(processedPages) || failedPages > 0)
            ? zeroOutputFailure(failureCategories, failedPageDiagnostics, effectiveConnection, failedPages, requestAttempts, processedPages) : null);
    const coverage = {
        savedListings: pushed, processedPages, failedPages, spendingLimitReached,
        resultLimitReached: pushed >= input.maxResults,
        requestedSources: sources, sourcesWithSavedListings: [...sourceCounts.keys()],
        failedSearches: searchFailures.size, repeatedSearchPages: repeatedPages.size,
        earlyStoppedPages, earlyStoppedSourcePages, primary99StatePages,
        decodedHtmlBytesRead, requestAttempts, failureCategories, failedPageDiagnostics,
        connection: {
            requested: requestedConnection,
            effective: effectiveConnection,
            directFallbackUsed: false,
            directFallbackSucceeded: null,
            directFallbackReason: null,
            residentialFallbackUsed: residentialFallback.used,
            residentialFallbackReason: residentialFallback.reason,
        },
        terminalFailure: terminalFailure?.info ?? null,
        locationResolutions,
        inputNotes,
        stopReason: fatalBillingError ? 'OUTPUT_BILLING_FAILURE'
            : fatalProxyError ? 'PROXY_CONFIGURATION_FAILURE'
            : spendingLimitReached ? 'SPENDING_LIMIT'
                : pushed >= input.maxResults ? 'RESULT_LIMIT'
                    : terminalFailure ? 'SOURCE_FAILURE'
                        : exhaustedSearches.size === new Set(jobs.map(job => job.searchKey)).size
                            ? 'SEARCH_EXHAUSTED' : 'PAGE_LIMIT',
        boundedSample: true,
    };
    await saveRunSummary(runtime, coverage, terminalFailure ?? undefined);
    if (fatalBillingError) throw fatalBillingError;
    if (fatalProxyError) throw fatalProxyError;
    // An empty successful search cannot prove that another failed search was
    // empty. Do not commit an incomplete zero-output run as a watchlist baseline.
    if (terminalFailure) throw terminalFailure;
    if (spendingLimitReached) {
        await runtime.setStatus(`Stopped at the user's spending limit after ${pushed} property listings`);
    }
    if (input.monitorStoreName && processedPages > 0 && !(spendingLimitReached && pushed === 0)) {
        try {
            await runtime.saveMonitor(input.monitorStoreName, savedRecords,
                monitorScope(input, jobs.map(job => job.searchKey)), observedAt,
                input.priceChangeThresholdPercent, coverage);
        } catch (error) {
            // Keep core results, but never label a failed persistent comparison as a successful baseline.
            const failure = propertyFailure(error, 'MONITOR_UPDATE_FAILURE');
            const failedCoverage = {
                ...coverage, stopReason: 'MONITOR_UPDATE_FAILURE', terminalFailure: failure.info,
            };
            const historyCommitted = error instanceof PropertyMonitorError ? error.historyCommitted : false;
            // Independent best-effort diagnostics must never replace the original
            // monitor failure or hide its known/uncertain history commit state.
            for (const [key, value] of [
                ['RUN_SUMMARY', failedCoverage],
                ['PROPERTY_REPORT', { historyCommitted, coverage: failedCoverage, error: failure.message, failure: failure.info }],
            ] as const) {
                try { await runtime.setValue(key, value); }
                catch {
                    log.warning('Monitor failure diagnostic could not be saved.', {
                        key, category: failure.info.category, historyCommitted,
                    });
                }
            }
            throw failure;
        }
    }

    if (pushed === 0) {
        if (spendingLimitReached) {
            log.info('Property scrape stopped without requesting or saving more listings because the spending limit was reached.');
            return;
        }
        await runtime.setStatus(withNotes('Search completed successfully, but no listings matched the supplied filters.', runNotes()));
        log.info('Property scrape finished with no matching listings', { processedPages, failedPages });
        return;
    }

    log.info('Property scrape finished', {
        pushed,
        processedPages,
        failedPages,
        sourceCounts: Object.fromEntries(sourceCounts),
    });
    if (!spendingLimitReached && runNotes().length > 0) {
        await runtime.setStatus(withNotes(`Saved ${pushed} property listing${pushed === 1 ? '' : 's'}.`, runNotes()));
    }
}

/** Status text that says how the input was read: City-field entries searched
 * differently, skipped URLs, swapped prices, a proxy fallback. Bounded so a
 * 20-city input stays readable. */
function withNotes(message: string, notes: Array<string | null>): string {
    const unique = [...new Set(notes.filter((note): note is string => Boolean(note)))];
    if (unique.length === 0) return message;
    const text = `${message} ${unique.join(' ')}`;
    return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

/** After MagicBricks rejected page 1 of a city search with HTTP 500, re-point
 * that search at the closest known city: the current page is re-queued right
 * after this job and later pages of the search are rewritten. Each search is
 * corrected at most once. Returns the corrected city, or null. */
export function correctedCityJobs(jobs: ScrapeJob[], jobIndex: number, httpStatus: number | undefined): string | null {
    const job = jobs[jobIndex];
    const unknownCityStatus = job.source === 'magicbricks' ? 500 : 404;
    if (job.isCustomUrl || httpStatus !== unknownCityStatus || job.page !== 1 || job.cityQuery) return null;
    const search = parseCityInput(job.source, job.city);
    const suggestion = suggestMagicBricksCity(search.city);
    if (!suggestion) return null;
    const correctedText = search.locality ? `${search.locality}, ${suggestion}` : suggestion;
    const searchKey = `${job.source}:${job.transactionType}:${slugCity(correctedText)}`;
    const rewrite = (original: ScrapeJob): ScrapeJob => ({ ...original, city: correctedText, citySlug: slugCity(correctedText),
        url: buildSourceUrl(original.source, original.transactionType, correctedText, slugCity(correctedText), original.page),
        searchKey, cityQuery: original.city });
    for (let index = jobIndex + 1; index < jobs.length; index++) {
        if (jobs[index].searchKey === job.searchKey) jobs[index] = rewrite(jobs[index]);
    }
    jobs.splice(jobIndex + 1, 0, rewrite(job));
    return suggestion;
}

/** MagicBricks answers an unknown cityName with HTTP 500 and 99acres an unknown
 * city slug with 404 (verified 7 Nov 2026). When every failed page is that,
 * the input is the problem, not the portal; say which city and what to type. */
export function unknownCityFailure(diagnostics: Array<PropertyFailureInfo & { source?: string; city?: string }>,
    failedPages: number): PropertyFailureError | null {
    if (diagnostics.length === 0 || diagnostics.length !== failedPages) return null;
    const unknown = diagnostics.every(item => item.city && item.category === 'SOURCE_HTTP'
        && ((item.source === 'magicbricks' && item.httpStatus === 500) || (item.source === '99acres' && item.httpStatus === 404)));
    if (!unknown) return null;
    const cities = [...new Set(diagnostics.map(item => item.city!))];
    const states = cities.filter(isIndianStateName);
    const stateHint = states.length ? `${states.map(city => `"${city}"`).join(', ')} ${states.length === 1 ? 'is a state' : 'are states'}, not a city; enter a city in it instead. ` : '';
    // Kept as SOURCE_HTTP: the same status can also mean a real portal outage.
    return new PropertyFailureError({ category: 'SOURCE_HTTP',
        message: `The portal returned HTTP ${diagnostics[0].httpStatus} for ${cities.map(city => `"${city}"`).join(', ')}. ${stateHint}`
            + 'It does this for city names it does not recognise. Use the city name only, such as "Mumbai", "Pune" or "Hyderabad"; for a locality, write "Locality, City", for example "Andheri West, Mumbai". No listings were saved and none were charged.',
        httpStatus: diagnostics[0].httpStatus, attempts: diagnostics.reduce((n, item) => n + (item.attempts ?? 0), 0) || undefined });
}

function zeroOutputFailure(categories: Record<string, number>, diagnostics: Array<PropertyFailureInfo & { source?: string; city?: string }>,
    connection: ObservedConnection, failedPages: number, requestAttempts: number, processedPages: number): PropertyFailureError {
    const unknownCity = processedPages === 0 ? unknownCityFailure(diagnostics, failedPages) : null;
    if (unknownCity) return unknownCity;
    const category = Object.keys(categories).length === 1 && diagnostics.length > 0
        ? diagnostics[0].category : 'UNKNOWN';
    const statuses = new Set(diagnostics.map(item => item.httpStatus));
    // Page diagnostics are capped. Never infer a uniform HTTP status or total
    // attempts from only the first 20 failures of a larger customer run.
    const completeDiagnostics = diagnostics.length === failedPages;
    const httpStatus = completeDiagnostics && statuses.size === 1 ? diagnostics[0]?.httpStatus : undefined;
    const attempts = requestAttempts || (completeDiagnostics
        ? diagnostics.reduce((total, item) => total + (item.attempts ?? 0), 0) : 0);
    const blocked = isSourceAccessRejection({ category, httpStatus });
    const unavailableUrls = completeDiagnostics && diagnostics.length > 0
        && diagnostics.every(item => item.city === undefined && isMissingSearchPage(item.httpStatus));
    let advice = 'Check the per-page failure diagnostics before another run.';
    if (unavailableUrls) {
        advice = 'The supplied search URL is unavailable. Open a fresh search on the portal, apply your filters, and paste the results URL.';
    } else if (httpStatus === 429) {
        advice = 'The portal rate-limited this request. Wait before starting another run.';
    } else if (blocked) {
        advice = connection === 'direct'
            ? 'The portal rejected no-proxy access. Select Residential India or your permitted Indian proxy if you want to run with a proxy.'
            : 'The portal rejected the configured route. Check proxy access and wait before another run.';
    } else if (category === 'SOURCE_MAINTENANCE') {
        advice = 'The portal returned maintenance pages. Wait until source access recovers.';
    } else if (category === 'SOURCE_UNRECOGNIZED') {
        advice = 'The response was not recognized as listings or a confirmed empty search. Share this failed run for diagnosis.';
    }
    const outcome = processedPages > 0 ? 'Property collection was incomplete; some searches failed' : 'All property pages failed';
    return new PropertyFailureError({ category,
        message: `${outcome} (${category}${httpStatus === undefined ? '' : `, HTTP ${httpStatus}`}; connection: ${connection}). No listings were saved. ${advice} See RUN_SUMMARY.`,
        ...(httpStatus === undefined ? {} : { httpStatus }), ...(attempts ? { attempts } : {}),
    });
}

function preflightFailureSummary(stopReason: string, failure: PropertyFailureInfo, sources: string[] = []) {
    return { savedListings: 0, processedPages: 0, failedPages: 0, spendingLimitReached: false,
        resultLimitReached: false, requestedSources: sources, sourcesWithSavedListings: [],
        failedSearches: 0, repeatedSearchPages: 0, earlyStoppedPages: 0, decodedHtmlBytesRead: 0,
        requestAttempts: 0, failureCategories: { [failure.category]: 1 }, failedPageDiagnostics: [],
        preflightFailure: failure, terminalFailure: failure, stopReason, boundedSample: true };
}

function remainingPropertyCount(runtime: PropertyScrapeRuntime): number {
    const count = runtime.remainingChargeCount();
    if (count !== Infinity && (!Number.isFinite(count) || count < 0)) {
        throw new Error('Property billing returned an invalid remaining limit; stopping instead of requesting unbillable output.');
    }
    return Math.floor(count);
}

export function shouldFailEmptyRun(processedPages: number): boolean {
    return processedPages === 0;
}

export function shouldStopFailedSearch(failedPages: number): boolean {
    return failedPages >= 2;
}

function isSourceAccessRejection(failure: Pick<PropertyFailureInfo, 'category' | 'httpStatus'>): boolean {
    return failure.category === 'SOURCE_BLOCKED' || failure.httpStatus === 403 || failure.httpStatus === 429;
}

function isMissingSearchPage(status: number | undefined): boolean {
    return status === 404 || status === 410;
}

/** Apify Proxy without the Residential group: the automatic datacenter pool or a
 * chosen datacenter group. Both portals answer it with HTTP 403 (live, 11 Dec 2026). */
export function isApifyDatacenterRoute(proxyConfiguration: Record<string, unknown> | undefined): boolean {
    if (!proxyConfiguration || proxyConfiguration.useApifyProxy === false || Array.isArray(proxyConfiguration.proxyUrls)) return false;
    const groups = requestedApifyGroups(proxyConfiguration);
    return groups.length > 0 && !groups.some(group => group.toUpperCase() === 'RESIDENTIAL');
}

function connectionPath(proxyConfiguration: Record<string, unknown> | undefined): ConnectionPath {
    if (Array.isArray(proxyConfiguration?.proxyUrls)) return 'custom-proxy';
    if (proxyConfiguration?.useApifyProxy === false) return 'direct';
    // The installed SDK gives non-empty legacy groups/countryCode precedence.
    const groups = Array.isArray(proxyConfiguration?.groups) && proxyConfiguration.groups.length > 0
        ? proxyConfiguration.groups.map(String) : Array.isArray(proxyConfiguration?.apifyProxyGroups)
        ? proxyConfiguration.apifyProxyGroups.map(String) : [];
    return groups.length === 1 && groups[0].toUpperCase() === 'RESIDENTIAL'
        && String(proxyConfiguration?.countryCode || proxyConfiguration?.apifyProxyCountry || '').toUpperCase() === 'IN'
        ? 'recommended-residential-in' : 'custom-proxy';
}

export function classifyPropertyPage(html: string, parsedCount: number): 'listings' | 'empty' | 'blocked' | 'maintenance' | 'unrecognized' {
    if (parsedCount > 0) return 'listings';
    if (looksBlocked(html)) return 'blocked';
    const text = stripHtml(html);
    if (/(?:we['’]?re|we are|site is|website is)\s+(?:down\s+)?(?:for|under)\s+maintenance/i.test(text)) return 'maintenance';
    if (/no (?:matching )?(?:properties|listings|results) (?:were )?(?:found|available)|couldn['’]?t find any propert|0 properties found/i.test(text)) return 'empty';
    return 'unrecognized';
}

function resolveSources(source: PropertySource): Array<Exclude<PropertySource, 'both'>> {
    if (source === 'magicbricks') return ['magicbricks'];
    if (source === '99acres') return ['99acres'];
    return ['magicbricks', '99acres'];
}

export function buildJobs(input: NormalizedInput, sources: Array<Exclude<PropertySource, 'both'>>,
    resolutions?: Map<string, Pick<LocationResolution, 'searchText'>>): ScrapeJob[] {
    const requestedPages = calculatePageLimit(input.maxResults);

    if (input.searchUrls.length > 0) {
        const customJobs: ScrapeJob[] = [];
        const searches = input.searchUrls.map(search => ({
            search, startPage: searchUrlStartPage(new URL(search.url), search.source),
            // One listing, one project, or a directory whose ?page=2 repeats page 1 (MagicBricks, live 10 Dec 2026).
            pageLimit: search.pageKind ? 1 : search.source === '99acres' ? calculate99AcresPageLimit(input.maxResults) : requestedPages,
        }));
        const maxPages = Math.max(...searches.map(search => search.pageLimit));

        for (let offset = 0; offset < maxPages; offset += 1) {
            for (const { search: searchUrl, startPage, pageLimit } of searches) {
                if (offset >= pageLimit) continue;
                const page = startPage + offset;
                const searchKey = `${searchUrl.source}:${searchUrl.url}`;
                customJobs.push({
                    ...searchUrl,
                    page,
                    url: offset === 0 ? searchUrl.url : paginateSearchUrl(searchUrl.url, searchUrl.source, page),
                    searchKey,
                    isCustomUrl: true,
                });
            }
        }

        return customJobs;
    }

    const jobs: ScrapeJob[] = [];
    const maxPages = Math.max(
        ...sources.map((source) => (
            source === '99acres' ? calculate99AcresPageLimit(input.maxResults) : requestedPages
        )),
    );

    // Entries the resolver could not turn into a searchable place get no jobs;
    // two entries naming the same place share one search.
    const searches: Array<{ query: string; text: string }> = [];
    for (const query of input.cities) {
        const resolved = resolutions?.get(query);
        if (resolved && resolved.searchText === null) continue;
        const text = resolved?.searchText ?? query;
        if (!searches.some(search => searchSlug(search.text) === searchSlug(text))) searches.push({ query, text });
    }

    for (let page = 1; page <= maxPages; page += 1) {
        for (const { query, text } of searches) {
            const citySlug = searchSlug(text);

            for (const source of sources) {
                const sourcePageLimit = source === '99acres'
                    ? calculate99AcresPageLimit(input.maxResults)
                    : requestedPages;
                if (page > sourcePageLimit) continue;

                jobs.push({
                    source,
                    transactionType: input.transactionType,
                    city: text,
                    citySlug,
                    page,
                    url: buildSourceUrl(source, input.transactionType, text, citySlug, page),
                    searchKey: `${source}:${input.transactionType}:${citySlug}`,
                    isCustomUrl: false,
                    ...(text === query ? {} : { cityQuery: query }),
                });
            }
        }
    }

    return jobs;
}

export function calculatePageLimit(maxResults: number): number {
    return Math.min(Math.max(Math.ceil(maxResults / 25), 1), 20);
}

export function calculate99AcresPageLimit(maxResults: number): number {
    return Math.min(calculatePageLimit(maxResults) + 1, 20);
}

export function paginateSearchUrl(
    rawUrl: string,
    source: Exclude<PropertySource, 'both'>,
    page: number,
): string {
    if (page <= 1) return rawUrl;

    const url = new URL(rawUrl);
    if (source === 'magicbricks') {
        url.searchParams.set('page', String(page));
        return url.toString();
    }

    if (/-ffid(?:-page-\d+)?\/?$/i.test(url.pathname)) {
        url.pathname = url.pathname.replace(/-ffid(?:-page-\d+)?\/?$/i, `-ffid-page-${page}`);
        if (url.searchParams.has('page')) url.searchParams.set('page', String(page));
    } else {
        url.searchParams.set('page', String(page));
    }
    return url.toString();
}

function buildSourceUrl(
    source: Exclude<PropertySource, 'both'>,
    transactionType: 'sale' | 'rent',
    city: string,
    citySlug: string,
    page: number,
): string {
    if (source === 'magicbricks') {
        const path = transactionType === 'rent' ? 'property-for-rent' : 'property-for-sale';
        const search = parseCityInput(source, city);
        // Verified 7 Nov 2026: cityName=Mumbai&Locality=Andheri-West returns Andheri West listings.
        const locality = search.locality ? `&Locality=${encodeURIComponent(search.locality.replace(/\s+/g, '-'))}` : '';
        const url = `https://www.magicbricks.com/${path}/residential-real-estate?cityName=${encodeURIComponent(search.city)}${locality}`;
        return paginateSearchUrl(url, source, page);
    }

    // 99acres city pages only; a locality narrows MagicBricks but not 99acres.
    const portalSlug = slugCity(parseCityInput(source, city).city) || citySlug;
    const prefix = transactionType === 'rent' ? `property-for-rent-in-${portalSlug}` : `property-in-${portalSlug}`;
    return page === 1
        ? `https://www.99acres.com/${prefix}-ffid`
        : `https://www.99acres.com/${prefix}-ffid-page-${page}`;
}

class NonRetryableRequestError extends Error {
    override name = 'NonRetryableRequestError';
}

export function isRetryableHttpStatus(status: number): boolean {
    return status === 403 || status === 408 || status === 429 || (status >= 500 && status !== 597);
}

export function createRequestSignal(timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
    return AbortSignal.timeout(timeoutMs);
}

export function shouldDelayBeforeNextJob(
    pushed: number,
    maxResults: number,
    spendingLimitReached: boolean,
    fatalBillingError: Error | null,
    hasMoreJobs: boolean,
): boolean {
    return hasMoreJobs && pushed < maxResults && !spendingLimitReached && !fatalBillingError;
}

type BoundedResponse = {
    headers: { get(name: string): string | null };
    body: {
        cancel(reason?: unknown): Promise<void>;
        getReader(): {
            read(): Promise<{ done: boolean; value?: Uint8Array }>;
            cancel(reason?: unknown): Promise<void>;
            releaseLock(): void;
        };
    } | null;
};

type ResponseReadOptions = {
    completePrefix?: (html: string) => string | null;
    onChunk?: (bytes: number) => void;
    onEarlyStop?: () => void;
};

export async function readBoundedResponseText(
    response: BoundedResponse,
    maxBytes = MAX_HTML_BYTES,
    options: ResponseReadOptions = {},
): Promise<string> {
    const contentLengthHeader = response.headers.get('content-length');
    const contentLength = contentLengthHeader === null ? null : Number(contentLengthHeader);

    if (contentLength !== null && Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel();
        throw new NonRetryableRequestError(`HTML response exceeds ${maxBytes} byte limit`);
    }

    if (!response.body) return '';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytesRead = 0;
    let text = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            bytesRead += value.byteLength;
            options.onChunk?.(value.byteLength);
            if (bytesRead > maxBytes) {
                await reader.cancel();
                throw new NonRetryableRequestError(`HTML response exceeds ${maxBytes} byte limit`);
            }

            text += decoder.decode(value, { stream: true });
            const completePrefix = options.completePrefix?.(text);
            if (completePrefix) {
                await reader.cancel('Requested complete property cards have been captured');
                options.onEarlyStop?.();
                return completePrefix;
            }
        }

        return text + decoder.decode();
    } finally {
        reader.releaseLock();
    }
}

type FetchHtmlOptions = ResponseReadOptions & {
    validate?: (html: string) => ReturnType<typeof classifyPropertyPage>;
    onRequestAttempt?: () => void;
    /** A route known to be rejected (no proxy, Apify datacenter): a block or rate
     * limit ends the page at once so the Residential fallback can take over. */
    failFastOnRejection?: boolean;
};

// Injectable transport keeps recovery tests offline and exercises the production retry loop.
export async function fetchHtml(url: string, proxyConfiguration: Pick<NonNullable<ProxyConfiguration>, 'newUrl'> | undefined,
    options: FetchHtmlOptions = {}, transport = { fetch, delay }): Promise<string> {
    let lastError: PropertyFailureError | null = null;
    // A rotating proxy may get a clean IP on the next attempt; a known-rejected route will not.
    const rotatesOnRejection = Boolean(proxyConfiguration) && !options.failFastOnRejection;

    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt += 1) {
        let dispatcher: Dispatcher | undefined;
        let requestFailed = false;
        let earlyStopped = false;

        try {
            try {
                const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;
                if (proxyConfiguration && (typeof proxyUrl !== 'string' || !proxyUrl.trim())) {
                    throw new Error('Configured proxy returned no URL');
                }
                dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
            } catch (error) { throw propertyFailure(error, 'PROXY_CONFIGURATION', attempt); }
            options.onRequestAttempt?.();
            const response = await transport.fetch(url, {
                headers: REQUEST_HEADERS,
                dispatcher,
                signal: createRequestSignal(),
            });

            if (!response.ok) {
                try { await response.body?.cancel(); }
                catch { log.warning('Could not cancel the rejected property response body.'); }
                const proxyAuth = [407, 597].includes(response.status);
                const retryable = isRetryableHttpStatus(response.status)
                    && (rotatesOnRejection || (response.status !== 403 && response.status !== 429));
                throw new PropertyFailureError({ category: proxyAuth ? 'PROXY_AUTHENTICATION' : 'SOURCE_HTTP',
                    message: proxyAuth ? `Proxy authorization failed (HTTP ${response.status}); check configured proxy access.` : `HTTP ${response.status}`,
                    httpStatus: response.status, attempts: attempt }, retryable, proxyAuth);
            }

            const html = await readBoundedResponseText(response, MAX_HTML_BYTES, {
                ...options,
                onEarlyStop: () => { earlyStopped = true; options.onEarlyStop?.(); },
            });
            const state = options.validate?.(html) ?? (looksBlocked(html) ? 'blocked' : 'listings');
            if (state === 'blocked' || state === 'unrecognized' || state === 'maintenance') {
                // Do not retain source HTML, query strings, cookies or proxy credentials.
                log.warning('Property response rejected', {
                    attempt, maxAttempts: MAX_REQUEST_ATTEMPTS, status: response.status,
                    decodedBytes: Buffer.byteLength(html), classification: state,
                    redirected: response.redirected,
                    ...propertyResponseEvidence(html),
                });
                throw new PropertyFailureError({ category: state === 'maintenance' ? 'SOURCE_MAINTENANCE'
                    : state === 'blocked' ? 'SOURCE_BLOCKED' : 'SOURCE_UNRECOGNIZED',
                    message: `${state === 'maintenance' ? 'Source returned a maintenance page instead of property listings' : `Property response ${state}`} (HTTP ${response.status}, ${Buffer.byteLength(html)} decoded bytes, attempt ${attempt}/${MAX_REQUEST_ATTEMPTS})`,
                    httpStatus: response.status, attempts: attempt }, state !== 'blocked' || rotatesOnRejection);
            }

            return html;
        } catch (error) {
            requestFailed = true;
            lastError = error instanceof NonRetryableRequestError
                ? new PropertyFailureError({ category: 'RESPONSE_TOO_LARGE', message: error.message, attempts: attempt })
                : propertyFailure(error, 'NETWORK_ERROR', attempt);
            if (!lastError.retryable) break;
        } finally {
            // Destroy failed connections rather than waiting for a stalled tunnel
            // to drain. Cleanup errors must not hide the original safe category.
            try { if (requestFailed || earlyStopped) await dispatcher?.destroy(); else await dispatcher?.close(); }
            catch { log.warning('Property proxy connection cleanup failed.'); }
        }
        if (attempt < MAX_REQUEST_ATTEMPTS) await transport.delay(1000 * attempt + randomInt(250, 900));
    }

    throw lastError ?? new Error('Request failed');
}

function looksBlocked(html: string): boolean {
    const lower = html.toLowerCase();
    if (/mb-srp__card|property-card|-spid-\d+/.test(lower)) return false;
    return lower.includes('captcha')
        || lower.includes('access denied')
        || lower.includes('unusual traffic')
        || lower.includes('enable cookies')
        || lower.includes('cloudflare');
}

// Fixed labels and a digest identify replacement pages without retaining source text.
export function propertyResponseEvidence(html: string) {
    const signals = {
        maintenance: /(?:we['’]?re|we are|site is|website is)\s+(?:down\s+)?(?:for|under)\s+maintenance/i.test(stripHtml(html)),
        javascriptRequired: /enable javascript|javascript (?:is )?(?:required|disabled)|please turn javascript on/i.test(html),
        browserVerification: /verify (?:that )?you are human|checking your browser|browser verification|verifying your browser/i.test(html),
        accessDenied: /access denied|request rejected|request blocked|permission denied/i.test(html),
        rateLimited: /too many requests|rate limit/i.test(html),
        captcha: /captcha/i.test(html),
        incidentReference: /incident (?:id|number)|reference\s*#|support id/i.test(html),
    };
    return {
        responseSha256: createHash('sha256').update(html).digest('hex'),
        responseSignals: Object.entries(signals).filter(([, present]) => present).map(([name]) => name),
        scriptCount: (html.match(/<script\b/gi) ?? []).length,
        iframeCount: (html.match(/<iframe\b/gi) ?? []).length,
        hasHtmlDocument: /<!doctype html|<html\b/i.test(html),
    };
}

export function parseMagicBricks(html: string, job: ScrapeJob): PropertyRecord[] {
    const listItems = extractMagicListItems(html);
    const chunks = extractMagicCardChunks(html);
    const records: PropertyRecord[] = [];
    const usedListItems = new Set<number>();
    const pairs = chunks.map(chunk => {
        const cardUrl = extractMagicUrl(chunk);
        const titleMatches = cardUrl ? [] : listItems.map((item, index) => ({ item, index }))
            .filter(({ item }) => item.name && cleanText(stripHtml(chunk)).includes(item.name));
        const listIndex = cardUrl ? listItems.findIndex(item => magicUrlKey(item.url) === magicUrlKey(cardUrl))
            : titleMatches.length === 1 ? titleMatches[0].index : -1;
        if (listIndex >= 0) usedListItems.add(listIndex);
        return { chunk, listItem: listIndex >= 0 ? listItems[listIndex] : undefined, cardUrl };
    });
    for (const [index, listItem] of listItems.entries()) {
        if (!usedListItems.has(index)) pairs.push({ chunk: '', listItem, cardUrl: null });
    }

    for (const [index, pair] of pairs.entries()) {
        const { listItem, chunk, cardUrl } = pair;
        const text = cleanText(stripHtml(chunk));
        const propertyUrl = cardUrl ?? listItem?.url;

        if (!propertyUrl) continue;

        // The user may type "Whitefield, Bengaluru, Karnataka"; card titles contain the portal city.
        const portalCity = parseCityInput('magicbricks', job.city).city;
        const title = cleanText(listItem?.name) || extractMagicTitle(text, portalCity);
        const location = parseMagicLocation(title, portalCity);
        const textPrice = extractPriceDisplay(text);
        const cardRent = job.transactionType === 'rent' ? extractMagicCardRent(chunk) : null;
        // The price element is the asking rent. Keep text details only at the same amount.
        const priceDisplay = cardRent && parseIndianMoney(cardRent) !== parseIndianMoney(textPrice)
            ? cardRent : textPrice ?? cardRent;
        const price = parseIndianMoney(priceDisplay);
        const area = extractArea(text);
        const bhk = extractBhk(title) ?? extractBhk(text);
        const bathrooms = extractIntegerAfterLabel(text, 'Bathroom');
        const balconies = extractIntegerAfterLabel(text, 'Balcony');
        const projectName = location.projectName;
        const details = extractListingDetails(text);
        const imageUrls = extractMagicImages(chunk);

        records.push({
            source: 'magicbricks',
            transactionType: job.transactionType,
            cityQuery: job.cityQuery ?? job.city,
            propertyId: extractMagicId(propertyUrl) ?? stableId('magicbricks', propertyUrl),
            title: title || null,
            propertyType: extractPropertyType(`${title} ${text}`),
            bhk,
            price,
            priceDisplay,
            pricePerSqft: calculatePricePerSqft(price, area.value, area.unit),
            depositDisplay: extractDepositDisplay(text),
            area: area.value,
            areaUnit: area.unit,
            areaType: extractAreaType(text),
            bedrooms: bhk,
            bathrooms,
            balconies,
            furnishing: extractFurnishing(text),
            status: extractStatus(text, job.transactionType),
            floor: extractFloor(text),
            projectName,
            locality: location.locality,
            city: portalCity,
            address: location.address,
            latitude: null,
            longitude: null,
            listedBy: details.listedBy,
            verified: details.verified,
            featured: details.featured,
            postedAt: details.postedAt,
            propertyAge: details.propertyAge,
            facing: details.facing,
            ownership: details.ownership,
            parking: details.parking,
            reraId: details.reraId,
            maintenanceDisplay: details.maintenanceDisplay,
            amenities: details.amenities,
            imageUrl: imageUrls[0] ?? null,
            imageUrls,
            imagesCount: imageUrls.length,
            propertyUrl,
            searchUrl: job.url,
            searchPage: job.page,
            resultPosition: index + 1,
            description: text ? redactSensitiveText(truncate(text, 700)) : null,
            scrapedAt: new Date().toISOString(),
        });
    }

    return records;
}

// Commercial and plot result lists group their items in an extra array.
// A visible entry must match its own priced listing state by the exact path.
function item99ListObjects(ldObjects: AnyObject[], own: Canonical99State, transactionType: ScrapeJob['transactionType']): AnyObject[] {
    const items: AnyObject[] = [];
    for (const list of ldObjects) {
        if (list['@type'] !== 'ItemList' || !Array.isArray(list.itemListElement)) continue;
        for (const element of list.itemListElement.flat(1)) {
            const url = portalListingUrl(extractListItemUrl(element), '99acres.com');
            const name = extractListItemName(element);
            if (!url || !name) continue;
            if (url.protocol !== 'https:' || !['www.99acres.com', '99acres.com'].includes(url.hostname)
                || !/-spid-[a-z0-9]+$/i.test(url.pathname)) continue;
            const state = own.byPath.get(url.pathname.toLowerCase());
            if (!state) continue;
            const record = JSON.parse(state) as AnyObject;
            const price = finiteNumber(asString(record.MIN_PRICE));
            if (price === null || price <= 0) continue;
            const preference = record.PREFERENCE;
            if ((preference === 'S' && transactionType === 'rent') || (preference === 'R' && transactionType === 'sale')) continue;
            url.search = '';
            url.hash = '';
            items.push({ url: url.href, name });
        }
    }
    return items;
}

export function parse99Acres(html: string, job: ScrapeJob, canonical = readCanonical99State(html),
    mode: 'full' | 'prefix' = 'full',
): PropertyRecord[] {
    const ldObjects = collectLdObjects(html);
    let propertyObjects = ldObjects.filter(is99PropertyObject);
    const itemListOnly = propertyObjects.length === 0;
    if (itemListOnly) {
        // A visible listing's state can arrive after that of a later item.
        // Reading the full response preserves the ItemList order.
        if (mode === 'prefix') return [];
        canonical ??= readInitial99State(html);
        if (!canonical) return [];
        propertyObjects = item99ListObjects(ldObjects, canonical, job.transactionType);
    }
    const stateByUrl = extract99StateByUrl(html, canonical);
    const records: PropertyRecord[] = [];
    const seenUrls = new Set<string>();

    for (const [index, item] of propertyObjects.entries()) {
        const url = portalListingUrl(asString(item.url), '99acres.com')?.href;
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);

        const state = find99StateForUrl(stateByUrl, url);
        const title = cleanText(asString(item.name));
        const description = redactSensitiveText(cleanText(asString(item.description)));
        const address = asObject(item.address);
        const geo = asObject(item.geo);
        const rooms = cleanText(asString(item.numberOfRooms ?? item['numberOfRooms ']));
        const bhk = extractBhk(`${rooms} ${title}`) ?? extractBhk(description);
        const floorSize = extractFloorSize(item.floorSize);
        const descriptionArea = extractArea(description);
        const offerPrice = extractOfferPrice(item);
        const ownTextPrice = extractPriceDisplay([description, title].filter(Boolean).join(' '));
        const structuredPriceDisplay = offerPrice && ownTextPrice
            && parseIndianMoney(ownTextPrice) === parseIndianMoney(offerPrice) ? ownTextPrice : offerPrice;
        const priceText = [
            offerPrice,
            description,
            title,
            // A primary record's fields must not come from an adjacent listing.
            canonical ? null : extractTextNearUrl(html, url),
        ].filter(Boolean).join(' ');
        // A validated asking price in this listing's own structured Offer is
        // stronger evidence than a generic text heuristic or a nearby card.
        // Small INR rents are valid prices even without a published period.
        // Retain a period/range only when this listing's own text corroborates
        // the Offer amount, never by borrowing another listing's price text.
        const priceDisplay = state.priceDisplay ?? structuredPriceDisplay ?? extractPriceDisplay(priceText);
        const stateArea = state.area ?? { value: null, unit: null };
        const price = state.price ?? parseIndianMoney(priceDisplay);
        const areaValue = stateArea.value ?? floorSize.value ?? descriptionArea.value;
        const areaUnit = stateArea.value !== null ? stateArea.unit
            : floorSize.value !== null ? floorSize.unit : descriptionArea.unit;
        const details = extractListingDetails(description);
        const imageUrls = uniqueStrings([
            state.imageUrl,
            ...(state.imageUrls ?? []),
            ...(canonical ? extract99ImageUrlsFromText(JSON.stringify(item.image ?? [])) : extract99AcresImages(html, url)),
        ]);

        records.push({
            source: '99acres',
            transactionType: job.transactionType,
            cityQuery: job.cityQuery ?? job.city,
            propertyId: extract99AcresId(url) ?? stableId('99acres', url),
            title: title || null,
            propertyType: state.propertyType ?? extractPropertyType(`${title} ${description}`) ?? (itemListOnly ? null : 'Apartment'),
            bhk: bhk ?? state.bhk ?? null,
            price,
            priceDisplay,
            pricePerSqft: calculatePricePerSqft(price, areaValue, areaUnit),
            depositDisplay: extractDepositDisplay(priceText),
            area: areaValue,
            areaUnit,
            areaType: state.areaType ?? extractAreaType(description),
            bedrooms: bhk ?? state.bhk ?? null,
            bathrooms: finiteNumber(item.numberOfBathroomsTotal) ?? state.bathrooms ?? null,
            balconies: null,
            furnishing: state.furnishing ?? extractFurnishing(description),
            status: extractStatus(description, job.transactionType),
            floor: cleanText(asString(item.floorlevel)) || state.floor || extractFloor(description),
            projectName: cleanText(asString(address.name)) || state.projectName || (is99ProjectUrl(url) ? title : null),
            locality: cleanText(asString(address.streetAddress)) || state.locality || cleanText(asString(address.addressLocality)) || null,
            city: cleanText(asString(address.addressLocality)) || state.city || parseCityInput('99acres', job.city).city,
            address: buildAddress(address),
            latitude: finiteNumber(geo.latitude) ?? state.latitude ?? null,
            longitude: finiteNumber(geo.longitude) ?? state.longitude ?? null,
            listedBy: state.listedBy ?? details.listedBy,
            verified: state.verified ?? details.verified,
            featured: state.featured ?? details.featured,
            postedAt: state.postedAt ?? details.postedAt,
            propertyAge: state.propertyAge ?? details.propertyAge,
            facing: state.facing ?? details.facing,
            ownership: state.ownership ?? details.ownership,
            parking: state.parking ?? details.parking,
            reraId: state.reraId ?? details.reraId,
            maintenanceDisplay: state.maintenanceDisplay ?? details.maintenanceDisplay,
            amenities: details.amenities,
            imageUrl: state.imageUrl ?? imageUrls[0] ?? null,
            imageUrls,
            imagesCount: imageUrls.length,
            propertyUrl: url,
            searchUrl: job.url,
            searchPage: job.page,
            resultPosition: index + 1,
            description: description ? truncate(description, 800) : null,
            scrapedAt: new Date().toISOString(),
        });
    }

    return records;
}

// Pasted pages that are not results lists (verified live 10 Dec 2026): a listing
// or project page holds its data as JSON-LD within the first ~35 KB, a MagicBricks
// new-projects page as a JSON-LD ItemList plus project cards, and a 99acres
// new-projects page in window.__initialData__.npsrpState.

export function parseKindPage(html: string, job: ScrapeJob): PropertyRecord[] {
    const rows = job.pageKind === 'projects'
        ? job.source === 'magicbricks' ? parseMagicProjectDirectory(html, job) : parse99ProjectDirectory(html, job)
        : parseSinglePage(html, job);
    // A pasted page names its own city; the City field default (Mumbai) does not apply.
    return rows.map(row => ({ ...row, cityQuery: job.cityQuery ?? row.city ?? row.cityQuery }));
}

/** Stop reading once the page's own record is complete; reading 1.3 MB for one
 * row would cost more residential traffic than the row earns. */
export function completeSinglePage(text: string, job: ScrapeJob): string | null {
    if (text.length > 400_000) return null;
    const [row] = parseSinglePage(text, job);
    return row && row.price !== null && (row.locality || row.city) && (job.pageKind === 'project' || row.area !== null) ? text : null;
}

function blankRecord(job: ScrapeJob, position: number): PropertyRecord {
    return { source: job.source, transactionType: job.transactionType, cityQuery: job.cityQuery ?? job.city,
        propertyId: '', title: null, propertyType: null, bhk: null, price: null, priceDisplay: null, pricePerSqft: null,
        depositDisplay: null, area: null, areaUnit: null, areaType: null, bedrooms: null, bathrooms: null, balconies: null,
        furnishing: null, status: null, floor: null, projectName: null, locality: null, city: null, address: null,
        latitude: null, longitude: null, listedBy: null, verified: null, featured: null, postedAt: null, propertyAge: null,
        facing: null, ownership: null, parking: null, reraId: null, maintenanceDisplay: null, amenities: [],
        imageUrl: null, imageUrls: [], imagesCount: 0, propertyUrl: job.url, searchUrl: job.url, searchPage: job.page,
        resultPosition: position, description: null, scrapedAt: new Date().toISOString() };
}

function ldFloorSize(value: unknown): { value: number | null; unit: string | null } {
    const text = isObject(value)
        ? [asString(value.value), asString(value.name), asString(value.unitCode), asString(value.unitText)].filter(Boolean).join(' ')
        : asString(value);
    const match = text?.match(/(\d[\d,]*(?:\.\d+)?)\s*(FTK|MTK|YDK|sq\.?\s*ft|sqft|square\s*feet|sq\.?\s*m|sqm|square\s*met(?:er|re)s?|sq\.?\s*y(?:ards?|d)|sqyd)?/i);
    if (!match) return { value: null, unit: null };
    const unit = (match[2] ?? 'sqft').toLowerCase();
    return { value: toNumber(match[1]), unit: /ydk|y/.test(unit) ? 'sqyd' : /mtk|m/.test(unit) ? 'sqm' : 'sqft' };
}

function ldImages(value: unknown): string[] {
    return uniqueStrings((Array.isArray(value) ? value : [value])
        .map(item => isObject(item) ? asString(item.url) ?? asString(item.contentUrl) : asString(item))
        .filter((url): url is string => Boolean(url && /^https:\/\/[^\s"'<>]+$/i.test(url)))).slice(0, 20);
}

function formatInr(value: number): string {
    if (value >= 10_000_000) return `INR ${Number((value / 10_000_000).toFixed(2))} Cr`;
    if (value >= 100_000) return `INR ${Number((value / 100_000).toFixed(2))} Lac`;
    return `INR ${value.toLocaleString('en-IN')}`;
}

function priceRangeDisplay(low: number | null, high: number | null): string | null {
    if (low === null) return null;
    return high !== null && high > low ? `${formatInr(low)} - ${formatInr(high).replace(/^INR /, '')}` : formatInr(low);
}

function metaContent(html: string, property: string): string | null {
    const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escapeRegExp(property)}["'][^>]*>`, 'i'))?.[0];
    const content = tag?.match(/\scontent=["']([^"']*)["']/i)?.[1];
    return content ? cleanText(decodeHtml(content)) : null;
}

export function parseSinglePage(html: string, job: ScrapeJob): PropertyRecord[] {
    if (job.source === '99acres' && job.pageKind === 'listing') {
        // The listing's JSON-LD has no Offer; its own og:title carries the asking price.
        const [row] = parse99Acres(html, job);
        if (!row) return [];
        const titlePrice = extractPriceDisplay(metaContent(html, 'og:title'));
        const price = row.price ?? parseIndianMoney(titlePrice);
        return [{ ...row, price, priceDisplay: row.priceDisplay ?? (row.price === null ? titlePrice : null),
            pricePerSqft: row.pricePerSqft ?? calculatePricePerSqft(price, row.area, row.areaUnit) }];
    }
    const nodes = collectLdObjects(html);
    const offerNode = nodes.find(node => node.offers !== undefined && asString(node.name));
    const placeNode = nodes.find(node => isObject(node.address) && (node.numberOfRooms !== undefined || node.floorSize !== undefined))
        ?? nodes.find(node => isObject(node.address));
    if (!offerNode && !placeNode) return [];
    const main = asObject(offerNode?.mainEntity);
    const address = asObject(placeNode?.address ?? main.address ?? offerNode?.address);
    const geo = asObject(placeNode?.geo ?? main.geo ?? offerNode?.geo ?? nodes.find(node => isObject(node.geo))?.geo);
    const offer = asObject([offerNode?.offers].flat()[0]);
    const low = finiteNumber(offer.price) ?? finiteNumber(offer.lowPrice);
    const price = low !== null && low > 0 ? low : null;
    const high = finiteNumber(offer.highPrice);
    const name = cleanText(asString(offerNode?.name) ?? asString(placeNode?.name));
    const description = redactSensitiveText(cleanText(asString(offerNode?.description) ?? asString(placeNode?.description)));
    const domain = job.source === 'magicbricks' ? 'magicbricks.com' : '99acres.com';
    const url = portalListingUrl(asString(offerNode?.url) ?? asString(placeNode?.url), domain) ?? new URL(job.url);
    url.protocol = 'https:';
    url.hash = '';
    const isProject = job.pageKind === 'project';
    const area = isProject ? { value: null, unit: null } : ldFloorSize(placeNode?.floorSize);
    const features = [main.amenityFeature, offerNode?.amenityFeature].flat().filter(isObject);
    const feature = (label: string) => cleanText(asString(features.find(item => cleanText(asString(item.name)).toLowerCase() === label)?.value)) || null;
    const rooms = finiteNumber(placeNode?.numberOfRooms);
    const bhk = isProject ? null : rooms !== null ? Math.round(rooms) : extractBhk(name) ?? extractBhk(description);
    const imageUrls = ldImages(offerNode?.image ?? placeNode?.image);
    const id = job.source === 'magicbricks'
        ? (isProject ? url.pathname.match(/-pdpid-([a-z0-9]+)/i)?.[1] : extractMagicId(url.href))
        : url.pathname.match(/-npxid-([a-z0-9]+)/i)?.[1] ?? extract99AcresId(url.href);
    return [{
        ...blankRecord(job, 1),
        propertyId: id ?? stableId(job.source, url.href),
        title: name || null,
        propertyType: isProject ? 'Project' : extractPropertyType(`${name} ${placeNode ? ldTypes(placeNode).join(' ') : ''}`),
        bhk,
        bedrooms: bhk,
        bathrooms: finiteNumber(placeNode?.numberOfBathroomsTotal) ?? (Number(description.match(/(\d+)\s*Baths?\b/i)?.[1]) || null),
        price,
        priceDisplay: priceRangeDisplay(price, high),
        pricePerSqft: calculatePricePerSqft(price, area.value, area.unit),
        area: area.value,
        areaUnit: area.unit,
        furnishing: feature('furnishing') ?? extractFurnishing(description),
        parking: feature('parking'),
        status: extractStatus(description, job.transactionType),
        floor: isProject ? null : extractFloor(description),
        projectName: isProject ? name || null : name.match(/\bin\s+(.+?),\s*[^,]+,\s*[^,]+$/i)?.[1] ?? null,
        locality: cleanText(asString(address.addressLocality)) || null,
        city: cleanText(asString(address.addressRegion)) || parseCityInput(job.source, job.city).city,
        address: cleanText(asString(address.streetAddress)) || buildAddress(address),
        latitude: finiteNumber(geo.latitude),
        longitude: finiteNumber(geo.longitude),
        imageUrl: imageUrls[0] ?? null,
        imageUrls,
        imagesCount: imageUrls.length,
        propertyUrl: url.href,
        description: description ? truncate(description, 800) : null,
    }];
}

function ldTypes(node: AnyObject): string[] {
    return [node['@type'], node.type].flat().filter((value): value is string => typeof value === 'string');
}

function configurationBhk(text: string): number | null {
    const list = text.match(/((?:\d+\s*,\s*)*\d+)\s*BHK/i)?.[1];
    const values = list?.split(',').map(value => Number(value.trim())).filter(Number.isFinite) ?? [];
    return values.length ? Math.min(...values) : null;
}

export function parseMagicProjectDirectory(html: string, job: ScrapeJob): PropertyRecord[] {
    const city = parseCityInput('magicbricks', job.city).city;
    return extractMagicListItems(html).filter(item => /-pdpid-/i.test(item.url)).map((item, index) => {
        const url = new URL(item.url);
        url.search = '';
        url.hash = '';
        // The project card repeats the link after the JSON-LD list.
        const first = html.indexOf(url.pathname);
        const card = first >= 0 ? html.indexOf(url.pathname, first + url.pathname.length) : -1;
        const start = card >= 0 ? html.indexOf('>', card) + 1 : -1;
        const text = start > 0 ? cleanText(stripHtml(html.slice(start, start + 3000))) : '';
        const name = cleanText(item.name);
        const at = name ? text.toLowerCase().indexOf(name.toLowerCase()) : -1;
        const rest = at >= 0 ? text.slice(at + name.length) : '';
        const locality = rest.match(new RegExp(`^\\s*(.{2,80}?),\\s*${escapeRegExp(city)}\\b`, 'i'))?.[1] ?? null;
        const priceDisplay = extractPriceDisplay(rest.slice(0, 200));
        const price = parseIndianMoney(priceDisplay);
        return {
            ...blankRecord(job, index + 1),
            propertyId: url.pathname.match(/-pdpid-([a-z0-9]+)/i)?.[1] ?? stableId('magicbricks', url.href),
            title: name || null,
            propertyType: 'Project',
            bhk: configurationBhk(rest.slice(0, 300)),
            bedrooms: configurationBhk(rest.slice(0, 300)),
            price,
            priceDisplay,
            status: extractStatus(rest.slice(0, 300), 'sale'),
            projectName: name || null,
            locality: locality ? cleanText(locality) : null,
            city,
            address: locality ? `${cleanText(locality)}, ${city}` : city,
            propertyUrl: url.href,
            description: rest ? redactSensitiveText(truncate(rest.slice(0, 300), 300)) : null,
        };
    });
}

/** The value assigned to window.<name> as JSON, or null when absent or truncated. */
function readWindowJson(html: string, name: string): AnyObject | null {
    const marker = html.indexOf(`window.${name}`);
    const start = marker < 0 ? -1 : html.indexOf('{', html.indexOf('=', marker));
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < html.length; index += 1) {
        const char = html[index];
        if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth += 1;
        else if (char === '}' && --depth === 0) {
            try { return asObject(JSON.parse(html.slice(start, index + 1))); } catch { return null; }
        }
    }
    return null;
}

export function parse99ProjectDirectory(html: string, job: ScrapeJob): PropertyRecord[] {
    const data = asObject(asObject(asObject(asObject(readWindowJson(html, '__initialData__')?.npsrpState).searchResultsData).data));
    const projects = Array.isArray(data.newProjects) ? data.newProjects.filter(isObject) : [];
    const records: PropertyRecord[] = [];
    for (const item of projects) {
        const url = portalListingUrl(asString(item.PROJECT_LANDING_URL), '99acres.com');
        const name = cleanText(asString(item.NAME));
        if (!url || !name || !/-npxid-[a-z0-9]+$/i.test(url.pathname)) continue;
        url.protocol = 'https:';
        url.search = '';
        url.hash = '';
        let summary: AnyObject[] = [];
        try {
            let value: unknown = item.PROJECT_SUMMARY_JSON;
            for (let depth = 0; depth < 2 && typeof value === 'string'; depth += 1) value = JSON.parse(value);
            summary = Array.isArray(value) ? value.filter(isObject) : [];
        } catch { summary = []; }
        const prices = summary.map(entry => finiteNumber(entry.MIN_PRICE)).filter((value): value is number => value !== null && value > 0);
        const highs = summary.map(entry => finiteNumber(entry.MAX_PRICE)).filter((value): value is number => value !== null && value > 0);
        const displayPrice = cleanText(asString(item.displayPrice)) || null;
        const low = prices.length ? Math.min(...prices) : parseIndianMoney(displayPrice);
        const high = highs.length ? Math.max(...highs) : null;
        const configuration = cleanText(asString(item.propTypeStr));
        const imageUrls = ldImages((() => { try { return JSON.parse(String(item.IMAGE ?? '""')); } catch { return null; } })());
        let rera: AnyObject = {};
        try { rera = asObject(JSON.parse(String(item.RERA_DETAILS ?? '{}'))); } catch { rera = {}; }
        const locality = cleanText(asString(item.LOCALITY_LABEL)) || null;
        const city = cleanText(asString(item.CITY_LABEL)) || parseCityInput('99acres', job.city).city;
        records.push({
            ...blankRecord(job, records.length + 1),
            propertyId: url.pathname.match(/-npxid-([a-z0-9]+)$/i)![1],
            title: name,
            propertyType: 'Project',
            bhk: configurationBhk(configuration),
            bedrooms: configurationBhk(configuration),
            price: low,
            priceDisplay: displayPrice ?? priceRangeDisplay(low, high),
            status: cleanText(asString(item.POSSESSION_STATUS)) || null,
            projectName: name,
            locality,
            city,
            address: cleanText(asString(item.LOCALITYCITY)) || [locality, city].filter(Boolean).join(', ') || null,
            latitude: finiteNumber(item.LATITUDE),
            longitude: finiteNumber(item.LONGITUDE),
            listedBy: cleanText(asString(item.BUILDERNAME)) || null,
            reraId: cleanText(asString(rera.REGISTRATION_NUMBER)) || null,
            imageUrl: imageUrls[0] ?? null,
            imageUrls,
            imagesCount: imageUrls.length,
            propertyUrl: url.href,
            description: redactSensitiveText(truncate(cleanText(asString(item.description)).replace(/^"|"$/g, ''), 800)) || null,
        });
    }
    return records;
}

export function passesPriceFilter(record: PropertyRecord, input: NormalizedInput): boolean {
    if (input.minPrice === null && input.maxPrice === null) return true;
    if (record.price === null) return false;
    if (input.minPrice !== null && record.price < input.minPrice) return false;
    if (input.maxPrice !== null && record.price > input.maxPrice) return false;
    return true;
}

export function calculatePricePerSqft(
    price: number | null,
    area: number | null,
    areaUnit: string | null,
): number | null {
    const normalizedArea = squareFeet(area, areaUnit);
    return price !== null && Number.isFinite(price) && price > 0 && normalizedArea
        ? Math.round(price / normalizedArea) : null;
}

function extractMagicListItems(html: string): Array<{ name: string | null; url: string }> {
    const lists: unknown[] = [];
    for (const object of collectLdObjects(html)) findItemLists(object, lists);

    for (const list of lists) {
        const items: Array<{ name: string | null; url: string }> = [];
        for (const item of (list as { itemListElement: unknown[] }).itemListElement) {
            const url = portalListingUrl(extractListItemUrl(item), 'magicbricks.com');
            if (url) items.push({ name: cleanText(extractListItemName(item)) || null, url: url.href });
        }
        if (items.length > 0) return items;
    }
    return [];
}

function extractMagicCardChunks(html: string): string[] {
    return completeMagicCards(html).map(card => html.slice(card.start, card.end));
}

function extractMagicUrl(chunk: string): string | null {
    for (const match of chunk.matchAll(/href=["']([^"']+)["']/gi)) {
        const url = portalListingUrl(match[1].replace(/\\\//g, '/'), 'magicbricks.com');
        if (url && (/propertyDetails/i.test(url.pathname) || /\.htm$/i.test(url.pathname))) return url.href;
    }
    return null;
}

function extractMagicCardRent(chunk: string): string | null {
    const amount = chunk.match(/<div\b[^>]*\sclass\s*=\s*(["'])(?:[^"']*\s)?mb-srp__card__price--amount(?:\s[^"']*)?\1[^>]*>([\s\S]*?)<\/div\s*>/i)?.[2];
    // A currency amount inside the asking-price element can be below the generic price cutoff.
    return amount ? extractPriceDisplay(stripHtml(amount), 1) : null;
}

function magicUrlKey(url: string | null): string | null {
    if (!url) return null;
    try {
        const parsed = new URL(decodeHtml(url), 'https://www.magicbricks.com');
        return parsed.pathname + (parsed.searchParams.has('id') ? `?id=${parsed.searchParams.get('id')}` : '');
    } catch { return null; }
}

// Count balanced card containers, excluding comments and raw script/style strings. A partial card
// or a footer after the card is not property data. No DOM parser or browser is needed for this path.
export function completeMagicCards(html: string): Array<{ start: number; end: number }> {
    const cards: Array<{ start: number; end: number }> = [];
    const tokens = /<!--|<\/?([a-z][\w:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    let start = -1;
    let depth = 0;
    let match: RegExpExecArray | null;
    while ((match = tokens.exec(html)) !== null) {
        if (match[0] === '<!--') {
            const end = html.indexOf('-->', tokens.lastIndex);
            if (end < 0) break;
            tokens.lastIndex = end + 3;
            continue;
        }
        const tag = match[1].toLowerCase();
        const closing = /^<\//.test(match[0]);
        if (!closing && (tag === 'script' || tag === 'style')) {
            const endTag = new RegExp(`</${tag}\\s*>`, 'gi');
            endTag.lastIndex = tokens.lastIndex;
            const end = endTag.exec(html);
            if (!end) break;
            tokens.lastIndex = endTag.lastIndex;
            continue;
        }
        if (tag !== 'div') continue;
        if (!closing) {
            const attributes = [...match[0].matchAll(/\s([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)];
            const classAttribute = attributes.find(attribute => attribute[1].toLowerCase() === 'class');
            const className = classAttribute ? classAttribute[2] ?? classAttribute[3] ?? classAttribute[4] : '';
            if (start < 0 && /(?:^|\s)mb-srp__card(?:\s|$)/.test(className)) start = match.index;
            if (start >= 0) depth += 1;
        } else if (start >= 0) {
            depth -= 1;
            if (depth === 0) {
                cards.push({ start, end: tokens.lastIndex });
                start = -1;
            }
        }
    }
    return cards;
}

export function completeMagicPrefix(
    html: string, job: ScrapeJob, input: NormalizedInput, required: number, seen: ReadonlySet<string>,
): string | null {
    if (job.source !== 'magicbricks' || required < 1) return null;
    const cards = completeMagicCards(html);
    if (cards.length < required) return null;
    // Stop only when a complete ItemList is already before the cards. If it is late or absent,
    // keep reading normally, including 99acres inline state. This preserves source field parity.
    const listItems = extractMagicListItems(html.slice(0, cards[0].start));
    if (!listItems.length) return null;
    const parsedRows = parseMagicBricks(html.slice(0, cards[cards.length - 1].end), job);
    const rowByUrl = new Map<string | null, PropertyRecord>();
    for (const row of parsedRows) {
        const url = magicUrlKey(row.propertyUrl);
        if (!rowByUrl.has(url)) rowByUrl.set(url, row);
    }
    const matched = new Set<string>();
    let eligible = 0;
    for (const card of cards) {
        const prefix = html.slice(0, card.end);
        const cardUrl = extractMagicUrl(html.slice(card.start, card.end));
        const listItem = listItems.find(item => magicUrlKey(item.url) === magicUrlKey(cardUrl));
        if (!cardUrl || !listItem?.name) return null;
        const record = rowByUrl.get(magicUrlKey(cardUrl));
        if (!record) return null;
        const key = propertyKey(record);
        if (!seen.has(key) && !matched.has(key) && record.title && record.price !== null && record.price > 0
            && record.area !== null && record.area > 0 && record.areaUnit && passesPriceFilter(record, input)) {
            matched.add(key);
            eligible += 1;
        }
        if (eligible >= required) return prefix;
    }
    return null;
}

export function complete99Prefix(
    html: string, job: ScrapeJob, input: NormalizedInput, required: number, seen: ReadonlySet<string>,
    canonical = readCanonical99State(html),
): string | null {
    if (job.source !== '99acres' || required !== 1 || !canonical) return null;
    const rows = parse99Acres(html, job, canonical, 'prefix');
    const unique = new Set<string>();
    for (const row of rows) {
        const key = propertyKey(row);
        if (seen.has(key) || unique.has(key) || !passesPriceFilter(row, input)) continue;
        unique.add(key);
        const propertyUrl = new URL(row.propertyUrl);
        // Never skip an earlier eligible row just because a later row has better fields.
        // A complete own primary-state record and normalized area are prerequisites.
        if (propertyUrl.protocol !== 'https:' || propertyUrl.username || propertyUrl.password || propertyUrl.port
            || !['www.99acres.com', '99acres.com'].includes(propertyUrl.hostname)
            || !canonical.byPath.has(propertyUrl.pathname.toLowerCase()) || !row.title
            || row.price === null || row.price <= 0 || parseIndianMoney(row.priceDisplay) !== row.price
            || squareFeet(row.area, row.areaUnit) === null) return null;
        if (canonical.kind === 'initial-data') {
            const own = JSON.parse(canonical.byPath.get(propertyUrl.pathname.toLowerCase())!);
            if (own.PREFERENCE !== (job.transactionType === 'rent' ? 'R' : 'S')) return null;
        }
        // This branch uses only the complete own primary record and closed JSON-LD.
        // No nearby DOM/image/deposit window is needed or allowed to enrich it.
        if (html.length < canonical.end) return null;
        return canonical.kind === 'initial-data' ? html.slice(0, canonical.end) : html;
    }
    return null;
}

function extractMagicTitle(text: string, city: string): string | null {
    const cityIndex = text.toLowerCase().indexOf(city.toLowerCase());
    if (cityIndex > 20) return cleanText(text.slice(0, cityIndex + city.length));
    return cleanText(text.split(/(?:\u20b9|Rs\.?|\bContact\b)/i)[0]) || null;
}

function extractMagicId(url: string): string | null {
    let decodedUrl: string;
    try {
        decodedUrl = decodeURIComponent(url);
    } catch {
        // A broken escape in the slug or tracking query must not abort the page.
        const listing = new URL(url);
        const queryId = listing.searchParams.get('id');
        if (queryId) return queryId;
        decodedUrl = listing.pathname;
        try { decodedUrl = decodeURIComponent(decodedUrl); } catch { /* Retain a readable literal ID. */ }
    }
    return decodedUrl.match(/[?&]id=([^&]+)/i)?.[1]
        ?? decodedUrl.match(/\/([^/?#]+)\.htm/i)?.[1]
        ?? null;
}

function parseMagicLocation(title: string | null, city: string): { projectName: string | null; locality: string | null; address: string | null } {
    if (!title) return { projectName: null, locality: null, address: city };

    const afterIn = title.match(/\bin\s+(.+)$/i)?.[1] ?? '';
    if (!afterIn) return { projectName: null, locality: null, address: city };

    const parts = afterIn
        .split(',')
        .map((part) => stripCitySuffix(cleanText(part), city))
        // A comma inside a price ("₹ 1,035 per sqft") is not a place.
        .filter((part) => !/^\d/.test(part) && !/\bper\s+sq/i.test(part))
        .filter(Boolean);

    const projectName = parts.length > 1 ? parts[0] : null;
    const locality = parts.length ? parts[parts.length - 1] : null;
    const address = [...parts, city].filter(Boolean).join(', ');

    return { projectName, locality, address };
}

function collectLdObjects(html: string): AnyObject[] {
    const output: AnyObject[] = [];
    const scriptRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;

    while ((match = scriptRe.exec(html)) !== null) {
        const rawJson = match[1].trim();
        if (!rawJson) continue;
        const decoded = decodeHtml(rawJson);
        const variants = new Set([
            rawJson, rawJson.replace(/,\s*([}\]])/g, '$1'),
            decoded, decoded.replace(/,\s*([}\]])/g, '$1'),
        ]);
        for (const candidate of variants) {
            try {
                // Decode string values after parsing so an encoded quote stays inside its JSON string.
                const parsed = JSON.parse(candidate, (_key, value: unknown) => typeof value === 'string' ? decodeHtml(value) : value) as unknown;
                flattenLd(parsed, output);
                break;
            } catch {
                // Try the legacy encoded/trailing-comma formats before skipping this block.
            }
        }
    }

    return output;
}

function flattenLd(value: unknown, output: AnyObject[]): void {
    if (Array.isArray(value)) {
        value.forEach((entry) => flattenLd(entry, output));
        return;
    }

    if (!isObject(value)) return;
    output.push(value);

    const graph = value['@graph'];
    if (Array.isArray(graph)) graph.forEach((entry) => flattenLd(entry, output));
}

function findItemLists(value: unknown, output: unknown[]): void {
    if (Array.isArray(value)) {
        value.forEach((item) => findItemLists(item, output));
        return;
    }

    if (!isObject(value)) return;
    if (Array.isArray(value.itemListElement)) output.push(value);

    for (const nestedValue of Object.values(value)) {
        if (typeof nestedValue === 'object' && nestedValue !== null) findItemLists(nestedValue, output);
    }
}

function is99PropertyObject(item: AnyObject): boolean {
    const type = item['@type'];
    const types = Array.isArray(type) ? type.map(String) : [String(type ?? '')];
    return types.some((value) => ['Apartment', 'House', 'Residence', 'Product'].includes(value))
        && Boolean(portalListingUrl(asString(item.url), '99acres.com'))
        && Boolean(asString(item.name));
}

function extractListItemUrl(item: unknown): string | null {
    if (!isObject(item)) return null;
    const nestedItem = asObject(item.item);
    return asString(item.url) || asString(nestedItem.url) || null;
}

function extractListItemName(item: unknown): string | null {
    if (!isObject(item)) return null;
    const nestedItem = asObject(item.item);
    return asString(item.name) || asString(nestedItem.name) || null;
}

function extract99AcresId(url: string): string | null {
    return url.match(/(?:spid|npxid)-([^/?#]+)/i)?.[1]
        ?? url.match(/\/([^/?#]+?)(?:\?|\#|$)/)?.[1]
        ?? null;
}

function is99ProjectUrl(url: string): boolean {
    return /npxid-/i.test(url);
}

function extract99StateByUrl(html: string, canonical: Canonical99State | null): Map<string, StateListing> {
    const map = new Map<string, StateListing>();
    // A recognized complete primary snapshot outranks unrelated later scripts.
    // Ambiguous/missing snapshots retain the existing full-response legacy path.
    if (canonical) {
        for (const [path, own] of canonical.byPath) map.set(path, extract99StateListing(own, `https://www.99acres.com${path}`, true));
        return map;
    }
    const pdUrlRe = /"PD_URL"\s*:\s*"((?:\\.|[^"\\])+)"/g;
    let match: RegExpExecArray | null;

    while ((match = pdUrlRe.exec(html)) !== null) {
        const path = decodeJsonString(match[1]);
        const url = portalListingUrl(path, '99acres.com');
        if (!url) continue;

        const windowText = html.slice(Math.max(0, match.index - 5000), Math.min(html.length, match.index + 4500));
        map.set(url.pathname.toLowerCase(), extract99StateListing(windowText, url.href));
    }

    return map;
}

function extract99StateListing(windowText: string, url: string, ownRecord = false): StateListing {
        const priceDisplay = captureJsonString(windowText, 'PRICE_IN_WORDS');
        const minPrice = finiteNumber(captureJsonString(windowText, 'MIN_PRICE'));
        const area = extract99StateArea(windowText, ownRecord);
        const typeLabel = captureJsonString(windowText, 'PROP_TYPE_LABEL') ?? '';
        const propertyType = ownRecord
            ? extract99StatePropertyType(typeLabel) ?? extract99StatePropertyType(captureJsonString(windowText, 'PROPERTY_TYPE') ?? '')
            : extractPropertyType(typeLabel);
        const imageUrls = extract99ImageUrlsFromText(windowText);
        const listedByText = captureFirstJsonString(windowText, [
            'POSTED_BY',
            'CLASS_LABEL',
            'CONTACT_TYPE',
            'CLASS',
        ]);

        return {
            price: minPrice,
            priceDisplay,
            area,
            areaType: captureJsonString(windowText, 'LOCALIZED_AREA_TYPE') ?? capture99AreaType(windowText),
            bhk: finiteNumber(captureJsonString(windowText, 'BEDROOM_NUM')),
            bathrooms: finiteNumber(captureJsonString(windowText, 'BATHROOM_NUM')),
            furnishing: normalizeNullableLabel(captureJsonString(windowText, 'FURNISH_LABEL')),
            floor: captureJsonString(windowText, 'FLOOR_NUMBER') ?? captureJsonString(windowText, 'FLOOR_NUM'),
            projectName: captureJsonString(windowText, 'PROP_NAME'),
            locality: captureJsonString(windowText, 'localityLabel') ?? captureJsonString(windowText, 'LOCALITY_NAME'),
            city: captureJsonString(windowText, 'CITY'),
            latitude: finiteNumber(captureJsonString(windowText, 'LATITUDE')),
            longitude: finiteNumber(captureJsonString(windowText, 'LONGITUDE')),
            listedBy: extractListedBy(listedByText ?? ''),
            verified: captureFirstJsonBoolean(windowText, ['IS_VERIFIED', 'VERIFIED']),
            featured: captureFirstJsonBoolean(windowText, ['IS_FEATURED', 'FEATURED']),
            postedAt: captureFirstJsonString(windowText, ['POSTING_DATE', 'POSTED_DATE', 'POSTED_ON', 'UPDATE_DATE']),
            propertyAge: captureFirstJsonString(windowText, ['AGE_LABEL', 'AGE_OF_PROPERTY']),
            facing: captureFirstJsonString(windowText, ['FACING_LABEL', 'FACING']),
            ownership: captureFirstJsonString(windowText, ['OWNERSHIP_TYPE', 'OWNERSHIP']),
            parking: captureFirstJsonString(windowText, ['PARKING_LABEL', 'PARKING']),
            reraId: captureFirstJsonString(windowText, ['RERA_ID', 'RERA_REGISTRATION_ID']),
            maintenanceDisplay: captureFirstJsonString(windowText, ['MAINTENANCE', 'MAINTENANCE_CHARGES']),
            imageUrl: imageUrls[0] ?? captureJsonString(windowText, 'photoUrl') ?? captureJsonString(windowText, 'PHOTO_URL'),
            imageUrls,
            propertyUrl: url,
            propertyType,
        };
}

function find99StateForUrl(
    stateByUrl: Map<string, StateListing>,
    url: string,
): StateListing {
    const path = new URL(url).pathname.toLowerCase();
    const direct = stateByUrl.get(path);
    if (direct) return direct;

    const id = extract99AcresId(url)?.toLowerCase();
    if (!id) return {};

    for (const [statePath, state] of stateByUrl.entries()) {
        if (extract99AcresId(statePath)?.toLowerCase() === id
            && /npxid-/i.test(statePath) === /npxid-/i.test(url)) return state;
    }

    return {};
}

function extract99StateArea(windowText: string, ownRecord: boolean): { value: number | null; unit: string | null } {
    const areaCandidates: Array<[string, string]> = [
        ['SUPERBUILTUP_AREA', 'SUPERBUILTUPAREA_UNIT'],
        ['CARPET_AREA', 'CARPETAREA_UNIT'],
        ['BUILTUP_AREA', 'BUILTUPAREA_UNIT'],
    ];
    if (ownRecord) areaCandidates.push(['SUPER_AREA', 'SUPERAREA_UNIT']);

    for (const [areaKey, unitKey] of areaCandidates) {
        const value = finiteNumber(captureJsonString(windowText, areaKey));
        if (value !== null) {
            const unit = cleanText(captureJsonString(windowText, unitKey)) || (areaKey === 'SUPER_AREA' ? null : 'sqft');
            // Preserve published units so squareFeet can convert square metres/
            // yards correctly instead of treating every "sq" label as feet.
            return { value, unit };
        }
    }

    return { value: null, unit: null };
}

function extract99StatePropertyType(label: string): string | null {
    const land = /\b(residential|commercial|agricultural|industrial) land\b/i.exec(label)?.[1]?.toLowerCase();
    if (land) return land === 'residential' ? 'Plot' : `${normalizeLabel(land)} Land`;
    if (/\boffice\b/i.test(label)) return 'Office Space';
    if (/\b(?:warehouses?|godowns?)\b/i.test(label)) return 'Warehouse';
    if (/\bshowrooms?\b/i.test(label)) return 'Showroom';
    if (/\bshops?\b/i.test(label)) return 'Shop';
    return extractPropertyType(label);
}

function capture99AreaType(windowText: string): string | null {
    const areaType = captureJsonString(windowText, 'AREA_TYPE');
    if (!areaType) return null;
    if (/CARPET/i.test(areaType)) return 'Carpet Area';
    if (/SUPERBUILTUP/i.test(areaType)) return 'Super Built-up Area';
    if (/BUILTUP/i.test(areaType)) return 'Built-up Area';
    return normalizeLabel(areaType.replace(/_/g, ' '));
}

function captureJsonString(text: string, key: string): string | null {
    const re = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, 'i');
    const match = text.match(re);
    return match ? cleanText(decodeJsonString(match[1])) || null : null;
}

function captureFirstJsonString(text: string, keys: string[]): string | null {
    for (const key of keys) {
        const value = captureJsonString(text, key);
        if (value) return value;
    }
    return null;
}

function captureFirstJsonBoolean(text: string, keys: string[]): boolean | null {
    for (const key of keys) {
        const re = new RegExp(
            `"${escapeRegExp(key)}"\\s*:\\s*(?:"([^"]*)"|(true|false|null|-?\\d+))`,
            'i',
        );
        const match = text.match(re);
        if (!match) continue;

        const value = cleanText(match[1] ?? match[2]).toLowerCase();
        if (['true', '1', 'yes', 'y'].includes(value)) return true;
        if (['false', '0', 'no', 'n'].includes(value)) return false;
    }
    return null;
}

function decodeJsonString(value: string): string {
    try {
        return JSON.parse(`"${value.replace(/"/g, '\\"')}"`) as string;
    } catch {
        return value
            .replace(/\\u002F/g, '/')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
    }
}

const AMENITY_PATTERNS: Array<[string, RegExp]> = [
    ['Lift', /\blifts?\b/i],
    ['Security', /\bsecurity(?:\s+guard)?s?\b/i],
    ['Power Backup', /\bpower\s+backup\b/i],
    ['Reserved Parking', /\breserved\s+parking\b/i],
    ['Visitor Parking', /\bvisitor\s+parking\b/i],
    ['Swimming Pool', /\bswimming\s+pool\b/i],
    ['Gymnasium', /\b(?:gym|gymnasium)\b/i],
    ['Club House', /\bclub\s*house\b/i],
    ['Garden', /\b(?:garden|landscaped\s+garden)\b/i],
    ['Park', /\bpark\b/i],
    ["Children's Play Area", /\b(?:children'?s?|kids?)\s+play\s+area\b/i],
    ['Intercom', /\bintercom\b/i],
    ['Fire Safety', /\bfire\s+(?:safety|alarm|fighting)\b/i],
    ['Gated Community', /\bgated\s+(?:community|society)\b/i],
    ['Water Supply', /\b(?:24\s*x\s*7|24\/7|continuous)\s+water\b|\bwater\s+supply\b/i],
    ['Air Conditioning', /\bair\s+condition(?:ing|ed)\b|\bcentral\s+ac\b/i],
];

export function extractAmenityNames(text: string): string[] {
    return AMENITY_PATTERNS
        .filter(([, pattern]) => pattern.test(text))
        .map(([name]) => name);
}

export function extractListedBy(text: string): string | null {
    const direct = text.match(
        /\b(?:posted|listed|advertised)\s+by\s*:?\s*(owner|individual|dealer|broker|builder|agent)\b/i,
    )?.[1]
        ?? text.match(/\bcontact\s+(owner|dealer|broker|builder|agent)\b/i)?.[1]
        ?? text.match(/^\s*(owner|individual|dealer|broker|builder|agent)\s*$/i)?.[1];
    if (!direct) return null;

    const normalized = direct.toLowerCase();
    if (normalized === 'individual') return 'Owner';
    if (normalized === 'dealer' || normalized === 'broker' || normalized === 'agent') return 'Agent';
    return normalizeLabel(normalized);
}

export function extractFacing(text: string): string | null {
    const directionPattern = '(north(?:[ -]east|[ -]west)?|south(?:[ -]east|[ -]west)?|east|west)';
    const match = text.match(new RegExp('\\b' + directionPattern + '\\s*[- ]?facing\\b', 'i'))
        ?? text.match(new RegExp('\\bfacing(?:\\s+direction)?\\s*[:\\-]?\\s*' + directionPattern + '\\b', 'i'));
    return match?.[1] ? normalizeLabel(match[1].replace(/\s+/g, '-')) : null;
}

export function extractPropertyAge(text: string): string | null {
    const match = text.match(/\b((?:\d+\s*-\s*\d+|\d+\+?)\s*(?:years?|yrs?)\s*old)\b/i);
    return match ? cleanText(match[1].replace(/\byrs?\b/i, 'years')) : null;
}

function extractOwnership(text: string): string | null {
    const match = text.match(/\b(freehold|leasehold|co-operative\s+society|cooperative\s+society|power\s+of\s+attorney)\b/i);
    return match ? normalizeLabel(match[1]) : null;
}

function extractParking(text: string): string | null {
    const match = text.match(/\b(?:(\d+)\s+)?(covered|open|stilt|basement)?\s*(?:car\s+)?parking\b/i);
    if (!match) return null;

    const parts = [match[1], match[2], 'Parking'].filter(Boolean).map(cleanText);
    return parts.length > 1 ? parts.join(' ') : 'Parking available';
}

function extractReraId(text: string): string | null {
    const match = text.match(/\bRERA\s*(?:registration\s*)?(?:ID|No\.?|number)\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]{4,})\b/i);
    return match ? match[1] : null;
}

function extractMaintenanceDisplay(text: string): string | null {
    const match = text.match(
        /\bmaintenance(?:\s+charges?)?\s*[:\-]?\s*((?:INR|Rs\.?|\u20b9)\s*[\d,.]+(?:\s*(?:\/\s*month|monthly))?)/i,
    );
    return match ? cleanText(match[1]) : null;
}

function extractPostedAt(text: string): string | null {
    const match = text.match(
        /\b(?:posted|updated|listed)\s*(?:on|:)?\s*(today|yesterday|\d+\s+(?:minutes?|hours?|days?|weeks?|months?)\s+ago|\d{1,2}[\/-][A-Za-z0-9]{1,9}[\/-]\d{2,4})\b/i,
    );
    return match ? cleanText(match[1]) : null;
}

function extractListingDetails(text: string) {
    return {
        listedBy: extractListedBy(text),
        verified: /\b(?:verified\s+(?:property|listing)|property\s+verified)\b/i.test(text) ? true : null,
        featured: /\b(?:featured|premium)\s+(?:property|listing)\b/i.test(text) ? true : null,
        postedAt: extractPostedAt(text),
        propertyAge: extractPropertyAge(text),
        facing: extractFacing(text),
        ownership: extractOwnership(text),
        parking: extractParking(text),
        reraId: extractReraId(text),
        maintenanceDisplay: extractMaintenanceDisplay(text),
        amenities: extractAmenityNames(text),
    };
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
    return [...new Set(values.map((value) => cleanText(value)).filter(Boolean))];
}

function extract99ImageUrlsFromText(text: string): string[] {
    return uniqueStrings(
        [...text.matchAll(/https?:\/\/(?:imagecdn|mediacdn)\.99acres\.com\/[^"'<>\s)\\]+/gi)]
            .map((match) => decodeHtml(match[0].replace(/\\u002F/g, '/')))
            .filter((imageUrl) => !/sprite|icon|logo|rera|\.m3u8(?:$|\?)/i.test(imageUrl)),
    ).slice(0, 1);
}

function extract99AcresImages(html: string, url: string): string[] {
    return extract99ImageUrlsFromText(extractRawWindowNearUrl(html, url, 7000));
}

function extractMagicImages(chunk: string): string[] {
    return uniqueStrings(
        [...chunk.matchAll(/https?:\/\/img\.staticmb\.com\/[^"'<>\s)\\]+/gi)]
            .map((match) => decodeHtml(match[0].replace(/\\u002F/g, '/')))
            .filter((imageUrl) => !/sprite|icon|logo/i.test(imageUrl)),
    ).slice(0, 20);
}

function extractOfferPrice(item: AnyObject): string | null {
    const offers = asObject(item.offers);
    const price = cleanText(asString(offers.price));
    const currency = (asString(offers.priceCurrency) || 'INR').toUpperCase();
    if (currency !== 'INR' || !price
        || !/^\d+(?:,\d+)*(?:\.\d+)?(?:\s*(?:Lac|Lakh|Cr|Crore))?$/i.test(price)
        || (parseIndianMoney(price) ?? 0) <= 0) return null;
    return `INR ${price}`;
}

function extractTextNearUrl(html: string, url: string): string {
    return cleanText(stripHtml(extractRawWindowNearUrl(html, url, 5000)));
}

function extractRawWindowNearUrl(html: string, url: string, radius: number): string {
    const escapedUrl = url.replace(/\//g, '\\/');
    let index = html.indexOf(url);
    if (index < 0) index = html.indexOf(escapedUrl);
    if (index < 0) return html.slice(0, Math.min(html.length, radius * 2));

    return html.slice(Math.max(0, index - radius), Math.min(html.length, index + radius));
}

function extractFloorSize(value: unknown): { value: number | null; unit: string | null } {
    if (isObject(value)) {
        const objectValue = finiteNumber(value.value) ?? finiteNumber(value.size);
        const unit = cleanText(asString(value.unitText ?? value.unitCode)) || null;
        return { value: objectValue, unit: objectValue === null ? null : unit };
    }

    return extractArea(asString(value));
}

export function extractArea(text: string | null): { value: number | null; unit: string | null } {
    if (!text) return { value: null, unit: null };
    const match = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(sq\.?\s*ft|sqft|sq-ft|square\s*feet|sq\.?\s*m(?:eters?)?|sqm|m[²2]|square\s*meters?|sq\.?\s*y(?:ards?|d)|sqyd|square\s*yards?)/i);
    if (!match) return { value: null, unit: null };
    const rawUnit = match[2].toLowerCase();
    const unit = /y/.test(rawUnit) ? 'sqyd' : /m/.test(rawUnit) ? 'sqm' : 'sqft';
    return { value: toNumber(match[1]), unit };
}

function extractAreaType(text: string): string | null {
    if (/carpet\s+area/i.test(text)) return 'Carpet Area';
    if (/super\s+built/i.test(text)) return 'Super Built-up Area';
    if (/built[\s-]?up/i.test(text)) return 'Built-up Area';
    if (/plot\s+area/i.test(text)) return 'Plot Area';
    return null;
}

function extractBhk(text: string | null): number | null {
    if (!text) return null;
    const match = text.match(/(\d+(?:\.\d+)?)\s*BHK/i);
    return match ? Math.round(Number(match[1])) : null;
}

function extractPropertyType(text: string): string | null {
    const patterns = [
        'Apartment',
        'Flat',
        'Villa',
        'Independent House',
        'Builder Floor',
        'Plot',
        'Office Space',
        'Shop',
        'Showroom',
        'Penthouse',
        'Studio Apartment',
    ];

    const found = patterns.find((pattern) => new RegExp(`\\b${escapeRegExp(pattern)}\\b`, 'i').test(text));
    if (!found) return null;
    return found === 'Flat' ? 'Apartment' : found;
}

export function extractPriceDisplay(text: string | null, minimumCurrencyAmount = 100_000): string | null {
    if (!text) return null;
    const candidates = [...text.matchAll(/(?:\u20b9|Rs\.?|INR)\s*\d[\d,.]*(?:\s*(?:Lac|Lakh|Cr|Crore))?(?:\s*-\s*(?:\u20b9|Rs\.?|INR)?\s*\d[\d,.]*(?:\s*(?:Lac|Lakh|Cr|Crore))?)?(?:\s*(?:\/\s*month|monthly))?/gi)]
        .map((match) => ({
            value: cleanText(match[0]),
            before: text.slice(Math.max(0, (match.index ?? 0) - 60), match.index ?? 0),
            context: text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 40),
        }))
        .filter(({ value }) => Boolean(value));

    const matches = candidates
        .filter(({ value, before, context }) => !isAncillaryFee(before) && isUsefulPriceCandidate(value, context, minimumCurrencyAmount))
        .map(({ value }) => value);

    if (matches.length > 0) return matches[0];

    const rentMatch = [...text.matchAll(/\b[\d,]{4,}\s*(?:monthly|per\s+month|\/\s*month)\b/gi)]
        .find(match => !isAncillaryFee(text.slice(Math.max(0, (match.index ?? 0) - 60), match.index ?? 0)));
    return rentMatch ? cleanText(rentMatch[0]) : null;
}

function isAncillaryFee(before: string): boolean {
    return /(?:maintenance(?:\s+charges?)?|(?:security\s+)?deposit|emi|booking\s+amount)\s*[:\-]?\s*(?:(?:INR|Rs\.?|\u20b9)\s*)?$/i.test(before);
}

function isUsefulPriceCandidate(value: string, context: string, minimumCurrencyAmount: number): boolean {
    if (/\b(?:Lac|Lakh|Cr|Crore)\b/i.test(value)) return true;
    if (/(?:\/\s*month|monthly)/i.test(value)) return true;
    if (/^\s*(?:\/\s*sqft|per\s+sqft|sq\.?\s*ft|emi\b)/i.test(context)) return false;
    return (parseIndianMoney(value) ?? 0) >= minimumCurrencyAmount;
}

export function parseIndianMoney(display: string | null): number | null {
    if (!display) return null;
    const amountMatch = display.match(/\d[\d,.]*/);
    if (!amountMatch) return null;

    const amount = toNumber(amountMatch[0]);
    if (amount === null) return null;

    if (/\b(?:Cr|Crore)\b/i.test(display)) return Math.round(amount * 10000000);
    if (/\b(?:Lac|Lakh)\b/i.test(display)) return Math.round(amount * 100000);
    return Math.round(amount);
}

function extractDepositDisplay(text: string | null): string | null {
    if (!text) return null;
    const match = text.match(/(?:security\s+deposit|deposit)[^\d\u20b9R]{0,40}((?:\u20b9|Rs\.?|INR)?\s*[\d,.]+(?:\s*(?:Lac|Lakh|Cr|Crore))?)/i);
    return match ? cleanText(match[0]) : null;
}

function extractIntegerAfterLabel(text: string, label: string): number | null {
    const match = text.match(new RegExp(`${escapeRegExp(label)}\\s+(\\d+)`, 'i'));
    return match ? Number(match[1]) : null;
}

function extractFurnishing(text: string): string | null {
    const match = text.match(/\b(?:Semi[-\s]?Furnished|Unfurnished|Furnished|Fully Furnished)\b/i);
    return match ? normalizeLabel(match[0]) : null;
}

function extractStatus(text: string, transactionType: 'sale' | 'rent'): string | null {
    if (/ready\s+to\s+move/i.test(text)) return 'Ready to move';
    if (/under\s+construction/i.test(text)) return 'Under construction';
    if (/immediate|available\s+now/i.test(text)) return transactionType === 'rent' ? 'Available now' : 'Ready to move';

    const possession = text.match(/poss(?:ession)?\.?\s*(?:by|from)?\s*([A-Za-z]{3,9}\s+\d{4})/i);
    return possession ? `Possession by ${possession[1]}` : null;
}

function extractFloor(text: string): string | null {
    const match = text.match(/(?:floor|Floor)\s*[:\-]?\s*([A-Za-z0-9 /\-]+?)(?:\s{2,}|,|Bathroom|Balcony|Furnishing|$)/);
    return match ? cleanText(match[1]) : null;
}

function buildAddress(address: AnyObject): string | null {
    const parts = [
        asString(address.name),
        asString(address.streetAddress),
        asString(address.addressLocality),
        asString(address.addressCountry),
    ].map(cleanText).filter(Boolean);

    return parts.length ? [...new Set(parts)].join(', ') : null;
}

export function redactSensitiveText(text: string): string {
    return text
        .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted email]')
        .replace(/\b(?:\+?91[-\s]?)?[6-9]\d{9}\b/g, '[redacted phone]');
}

function stripHtml(html: string): string {
    return decodeHtml(html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' '));
}

function decodeHtml(value: string): string {
    return value
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCharCode(parseInt(code, 16)));
}

function cleanText(value: unknown): string {
    return String(value ?? '')
        .replace(/\\u002F/g, '/')
        .replace(/\u20b9|\u00e2\u201a\u00b9/g, 'INR ')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncate(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength - 3).trim()}...` : value;
}

function stripCitySuffix(value: string, city: string): string {
    return value
        .replace(new RegExp(`\\b${escapeRegExp(city)}\\b`, 'ig'), '')
        .replace(/\s+/g, ' ')
        .replace(/,\s*$/, '')
        .trim();
}

function normalizeLabel(value: string): string {
    return value
        .toLowerCase()
        .replace(/(^|\s|-)\w/g, (letter) => letter.toUpperCase())
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeNullableLabel(value: string | null): string | null {
    return value ? normalizeLabel(value) : null;
}

function slugCity(city: string): string {
    return city
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

/** A search identity for City-field text. Latin text keeps its existing slug
 * (watchlist scopes depend on it); text in another script would slug to ""
 * and collide, so it gets a short digest instead. */
function searchSlug(text: string): string {
    const slug = slugCity(text);
    if (!/[^\x00-\x7F]/.test(text)) return slug;
    const digest = createHash('sha1').update(text.normalize('NFC')).digest('hex').slice(0, 10);
    return slug ? `${slug}-u${digest}` : `u${digest}`;
}

function portalListingUrl(href: string | null, domain: 'magicbricks.com' | '99acres.com'): URL | null {
    if (!href?.trim()) return null;
    try {
        const url = new URL(decodeHtml(href), `https://www.${domain}`);
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) return null;
        if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return null;
        return url;
    } catch {
        return null;
    }
}

function asString(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return null;
}

function asObject(value: unknown): AnyObject {
    return isObject(value) ? value : {};
}

function isObject(value: unknown): value is AnyObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const number = typeof value === 'number' ? value : Number(String(value ?? '').replace(/,/g, ''));
    return Number.isFinite(number) ? number : null;
}

function toNumber(value: string): number | null {
    const number = Number(value.replace(/,/g, ''));
    return Number.isFinite(number) ? number : null;
}

function stableId(...parts: string[]): string {
    return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function randomInt(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}
