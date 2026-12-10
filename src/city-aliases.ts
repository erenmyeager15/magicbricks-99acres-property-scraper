/** Each portal accepts only its own spelling of some city names. Verified live on
 * 3 and 7 November 2026: MagicBricks returns HTTP 500 for any cityName it does
 * not recognise, including "Mumbai, Maharashtra", "Mumbai City", "Pune 411001",
 * "Bangalore Urban", "Prayagraj", "Tiruchirappalli" and bare localities such as
 * "Andheri West"; 99acres returns 404 for `new-delhi` and `bengaluru`. The
 * user's original city text stays in the output; only the request URL changes. */
const MAGICBRICKS: Record<string, string> = {
    delhi: 'New Delhi',
    'new delhi': 'New Delhi',
    'new-delhi': 'New Delhi',
    'delhi ncr': 'New Delhi',
    bengaluru: 'Bangalore',
    gurugram: 'Gurgaon',
    bombay: 'Mumbai',
    'greater mumbai': 'Mumbai',
    madras: 'Chennai',
    calcutta: 'Kolkata',
    mysuru: 'Mysore',
    vizag: 'Visakhapatnam',
    thiruvananthapuram: 'Trivandrum',
    cochin: 'Kochi',
    baroda: 'Vadodara',
    puducherry: 'Pondicherry',
    prayagraj: 'Allahabad',
    tiruchirappalli: 'Trichy',
    tiruchi: 'Trichy',
    'north goa': 'Goa',
    'south goa': 'Goa',
};

const NINETY_NINE_ACRES: Record<string, string> = {
    'new delhi': 'Delhi',
    'new-delhi': 'Delhi',
    bengaluru: 'Bangalore',
    gurugram: 'Gurgaon',
    bombay: 'Mumbai',
    'greater mumbai': 'Mumbai',
    madras: 'Chennai',
    calcutta: 'Kolkata',
    mysuru: 'Mysore',
    cochin: 'Kochi',
    baroda: 'Vadodara',
    // No Thane or Kalyan city page (404, verified 7 Nov 2026); the Mumbai page
    // covers the Mumbai metro region. MagicBricks files Dombivli and Kalyan
    // under its own "Beyond Thane" city.
    thane: 'Mumbai',
    kalyan: 'Mumbai',
    'beyond thane': 'Mumbai',
};

/** Localities people type on their own as a "city". MagicBricks returns HTTP 500
 * for every one of them as a cityName; each pair below was verified live on
 * 7 November 2026 to return that locality's listings as cityName=<city>&Locality=<name>.
 * A trailing "East"/"West" is ignored for the lookup and kept for the filter. */
const LOCALITY_CITY: Record<string, string> = Object.fromEntries(Object.entries({
    Mumbai: ['mira road', 'mira bhayandar', 'bhayandar', 'borivali', 'kandivali', 'powai', 'vasai', 'virar', 'nalasopara',
        'andheri', 'bandra', 'malad', 'goregaon', 'chembur', 'ghatkopar', 'mulund', 'dahisar'],
    'Navi Mumbai': ['kharghar', 'panvel', 'vashi', 'nerul', 'ulwe'],
    Kalyan: ['dombivli'],
    Pune: ['hinjewadi', 'wakad', 'kharadi', 'baner', 'wagholi', 'hadapsar', 'kothrud', 'pimpri chinchwad'],
    Bangalore: ['whitefield', 'electronic city', 'sarjapur road', 'marathahalli', 'hsr layout', 'koramangala', 'yelahanka', 'hebbal'],
    Hyderabad: ['gachibowli', 'kondapur', 'kukatpally', 'madhapur', 'miyapur'],
    Chennai: ['velachery', 'tambaram', 'porur', 'anna nagar', 'omr'],
    'New Delhi': ['dwarka', 'rohini'],
    Kolkata: ['new town', 'rajarhat', 'salt lake'],
    Ghaziabad: ['indirapuram'],
    'Greater Noida': ['noida extension'],
}).flatMap(([city, localities]) => localities.map(locality => [locality, city])));

const STATES = new Set([
    'andhra pradesh', 'arunachal pradesh', 'assam', 'bihar', 'chhattisgarh', 'goa', 'gujarat', 'haryana',
    'himachal pradesh', 'jharkhand', 'karnataka', 'kerala', 'madhya pradesh', 'maharashtra', 'manipur',
    'meghalaya', 'mizoram', 'nagaland', 'odisha', 'orissa', 'punjab', 'rajasthan', 'sikkim', 'tamil nadu',
    'telangana', 'tripura', 'uttar pradesh', 'uttarakhand', 'west bengal', 'jammu and kashmir', 'ladakh',
    'india', 'ncr', 'delhi ncr',
]);

// Only matched as a separate comma part ("Bhopal, MP"), never inside a name.
const STATE_CODES = new Set(['mp', 'up', 'mh', 'ka', 'tn', 'ap', 'hp', 'wb', 'gj', 'rj', 'hr', 'pb', 'tg', 'ts', 'kl', 'br', 'od', 'uk', 'jk', 'in']);

const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
const key = (value: string) => clean(value).toLowerCase();

export interface CitySearch {
    /** City name as the portal expects it. */
    city: string;
    /** Locality inside the city, from "Locality, City" input. */
    locality: string | null;
}

/** Reduce what people type ("Mumbai, Maharashtra", "Pune 411001",
 * "Bangalore Urban", "Andheri West, Mumbai") to a portal city plus an optional
 * locality. The last non-state part is the city; an earlier part is the locality. */
export function parseCityInput(source: 'magicbricks' | '99acres', raw: string): CitySearch {
    const parts = clean(raw).replace(/\b\d{6}\b/g, ' ').split(/\s*[,|/]\s*/)
        .map(stripAdministrativeSuffix)
        .filter(Boolean);
    let rest = parts.filter((part, index) => index === 0 || !(STATES.has(key(part)) || STATE_CODES.has(key(part))));
    // "Mumbai Maharashtra": drop a trailing state name without a comma.
    rest = rest.map(part => {
        for (const state of STATES) {
            if (key(part).endsWith(` ${state}`) && key(part) !== state) return clean(part.slice(0, part.length - state.length));
        }
        return part;
    });
    const table = source === 'magicbricks' ? MAGICBRICKS : NINETY_NINE_ACRES;
    const rawCity = rest.at(-1) ?? clean(raw);
    if (rest.length === 1) {
        // A bare locality such as "Mira Road" or "Whitefield": search its city.
        const localityCity = LOCALITY_CITY[key(rawCity).replace(/\s+(?:east|west)$/, '')];
        if (localityCity) {
            return { city: table[key(localityCity)] ?? localityCity, locality: rawCity };
        }
    }
    const city = table[key(rawCity)] ?? rawCity;
    const locality = rest.length > 1 ? rest[0] : null;
    return { city: city || clean(raw), locality };
}

export function portalCityName(source: 'magicbricks' | '99acres', city: string): string {
    return parseCityInput(source, city).city;
}

/** Cities MagicBricks accepts as cityName (portal spelling). Used only to
 * correct a typo after MagicBricks has rejected the user's text with HTTP 500. */
const KNOWN_MAGICBRICKS_CITIES = [
    'Mumbai', 'Navi Mumbai', 'Thane', 'Pune', 'Bangalore', 'Hyderabad', 'Chennai', 'Kolkata', 'New Delhi', 'Gurgaon',
    'Noida', 'Greater Noida', 'Ghaziabad', 'Faridabad', 'Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Gandhinagar',
    'Jaipur', 'Lucknow', 'Kanpur', 'Indore', 'Bhopal', 'Nagpur', 'Nashik', 'Aurangabad', 'Kolhapur', 'Chandigarh',
    'Mohali', 'Zirakpur', 'Panchkula', 'Ludhiana', 'Amritsar', 'Jalandhar', 'Dehradun', 'Coimbatore', 'Madurai',
    'Trichy', 'Kochi', 'Trivandrum', 'Kozhikode', 'Mysore', 'Mangalore', 'Visakhapatnam', 'Vijayawada', 'Guntur',
    'Bhubaneswar', 'Cuttack', 'Patna', 'Ranchi', 'Raipur', 'Guwahati', 'Goa', 'Varanasi', 'Allahabad', 'Agra',
    'Meerut', 'Bhiwadi', 'Bhiwandi', 'Kalyan', 'Vasai', 'Palghar', 'Sonipat', 'Jodhpur', 'Udaipur', 'Jabalpur',
    'Gwalior', 'Pondicherry', 'Hubli', 'Belgaum', 'Siliguri', 'Durgapur', 'Jamshedpur', 'Dhanbad', 'Haridwar',
];

function editDistance(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let previous = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const current = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
            previous = current;
        }
    }
    return row[b.length];
}

/** The single closest known MagicBricks city for a misspelt name such as
 * "Banglore" or "Hydrabad", or null when the text is not a near miss.
 * Short names need a closer match; ties return null rather than a guess. */
export function suggestMagicBricksCity(rawCity: string): string | null {
    const text = key(rawCity).replace(/[^a-z ]/g, '');
    if (text.length < 4) return null;
    const allowed = text.length >= 7 ? 2 : 1;
    let best: string | null = null;
    let bestDistance = Infinity;
    let tie = false;
    for (const city of KNOWN_MAGICBRICKS_CITIES) {
        const distance = editDistance(text, city.toLowerCase());
        if (distance < bestDistance) { best = city; bestDistance = distance; tie = false; }
        else if (distance === bestDistance) tie = true;
    }
    return best && bestDistance > 0 && bestDistance <= allowed && !tie ? best : null;
}

export function isIndianStateName(raw: string): boolean {
    return STATES.has(key(raw)) && !['goa', 'india', 'ncr', 'delhi ncr'].includes(key(raw));
}

/** City names MagicBricks links from its own footer (verified 10 Dec 2026 as
 * property-for-sale-rent-in-<City> pages), on top of the typo-correction list.
 * Text matching one of these needs no autosuggest lookup. */
const MAGICBRICKS_FOOTER_CITIES = [
    'Udupi', 'Belgaum', 'Beyond Thane', 'Ahmadnagar', 'Aluva', 'Badlapur', 'Bareilly', 'Bokaro Steel City',
    'Chengalpattu', 'Ernakulam', 'Erode', 'Gorakhpur', 'Hosur', 'Kannur', 'Khopoli', 'Kodaikanal', 'Kottayam',
    'Lonavala', 'Nainital', 'Nanded', 'Navsari', 'Nellore', 'Newtown', 'Ooty', 'Palakkad', 'Patiala',
    'Rajahmundry', 'Salem', 'Satara', 'Shimla', 'Solapur', 'Thanjavur', 'Thrissur', 'Tirunelveli', 'Tirupati',
    'Tirupur', 'Tumkur', 'Vapi', 'Vrindavan',
];
const PORTAL_CITY_KEYS = new Set([...KNOWN_MAGICBRICKS_CITIES, ...MAGICBRICKS_FOOTER_CITIES].map(key));

/** True when the text (any case) is a MagicBricks city name or a known alias of one. */
export function isKnownPortalCity(raw: string): boolean {
    const text = key(raw);
    return PORTAL_CITY_KEYS.has(text) || Boolean(MAGICBRICKS[text]) || Boolean(NINETY_NINE_ACRES[text]);
}

/** True when the text is a bare locality from the verified LOCALITY_CITY table. */
export function isKnownBareLocality(raw: string): boolean {
    return Boolean(LOCALITY_CITY[key(raw).replace(/\s+(?:east|west)$/, '')]);
}

/** "Mumbai City" and "Bangalore Urban" are known cities without the suffix.
 * "Bokaro Steel City" is MagicBricks' own city name and must stay whole. */
function stripAdministrativeSuffix(part: string): string {
    const whole = clean(part);
    const stripped = clean(whole.replace(/\b(?:city|urban|rural|district|dist\.?)\s*$/i, ''));
    if (!stripped || stripped === whole) return whole;
    if (!/\bcity\s*$/i.test(whole)) return stripped;
    return isKnownPortalCity(stripped) || isKnownBareLocality(stripped) ? stripped : whole;
}

/** A state typed as a city is searched in its main property market. The
 * record keeps the user's text as cityQuery and RUN_SUMMARY names the city. */
const STATE_MAIN_CITY: Record<string, string> = {
    maharashtra: 'Mumbai', karnataka: 'Bangalore', telangana: 'Hyderabad', 'tamil nadu': 'Chennai',
    'west bengal': 'Kolkata', gujarat: 'Ahmedabad', rajasthan: 'Jaipur', 'uttar pradesh': 'Lucknow',
    haryana: 'Gurgaon', kerala: 'Kochi', 'madhya pradesh': 'Indore', punjab: 'Mohali',
    'andhra pradesh': 'Visakhapatnam', odisha: 'Bhubaneswar', orissa: 'Bhubaneswar', bihar: 'Patna',
    jharkhand: 'Ranchi', chhattisgarh: 'Raipur', uttarakhand: 'Dehradun', assam: 'Guwahati',
    'himachal pradesh': 'Shimla', 'jammu and kashmir': 'Jammu', delhi: 'New Delhi', ncr: 'New Delhi',
};

export function stateMainCity(raw: string): string | null {
    return STATE_MAIN_CITY[key(raw)] ?? null;
}

/** India Post districts whose names are not MagicBricks city names. */
const DISTRICT_CITY: Record<string, string> = {
    'gautam buddha nagar': 'Noida', 'gautam buddh nagar': 'Noida', rangareddy: 'Hyderabad', 'k.v.rangareddy': 'Hyderabad',
    'k v rangareddy': 'Hyderabad', 'ranga reddy': 'Hyderabad', 'medchal-malkajgiri': 'Hyderabad', 'medchal malkajgiri': 'Hyderabad',
    'medchal': 'Hyderabad', 'north 24 parganas': 'Kolkata', 'south 24 parganas': 'Kolkata', howrah: 'Kolkata',
    'mumbai suburban': 'Mumbai', 'mumbai city': 'Mumbai', mumbai: 'Mumbai', raigad: 'Navi Mumbai', 'raigarh(mh)': 'Navi Mumbai',
    'bengaluru urban': 'Bangalore', 'bangalore urban': 'Bangalore', 'bengaluru rural': 'Bangalore', 'bangalore rural': 'Bangalore',
    bengaluru: 'Bangalore', bangalore: 'Bangalore', gurugram: 'Gurgaon', kancheepuram: 'Chennai', tiruvallur: 'Chennai',
    'central delhi': 'New Delhi', 'east delhi': 'New Delhi', 'new delhi': 'New Delhi', 'north delhi': 'New Delhi',
    'north east delhi': 'New Delhi', 'north west delhi': 'New Delhi', shahdara: 'New Delhi', 'south delhi': 'New Delhi',
    'south east delhi': 'New Delhi', 'south west delhi': 'New Delhi', 'west delhi': 'New Delhi', 'sas nagar': 'Mohali',
    'sahibzada ajit singh nagar': 'Mohali', ernakulam: 'Kochi', 'thiruvananthapuram': 'Trivandrum',
};

export function districtCity(raw: string): string | null {
    const text = key(raw);
    if (DISTRICT_CITY[text]) return DISTRICT_CITY[text];
    const parsed = parseCityInput('magicbricks', raw).city;
    return isKnownPortalCity(parsed) ? parsed : null;
}
