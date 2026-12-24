# SDK parser security compatibility (maintainer note)

The released Apify SDK 3.7.2 includes Crawlee 3.18.2 and its pinned Cheerio 1.0.0-rc.12 parser. On 24 December 2026 the production npm audit identified vulnerabilities below that legacy dependency tree. The package lock retains the tested SDK and uses exact npm overrides to install the patched official packages:

- css-what 8.1.0 (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff)
- domutils 4.1.2 (GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp, GHSA-67qx-9g9r-35qr)
- minimatch 11.0.22 (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4)
- parse5 8.1.1 (GHSA-wp8c-jm64-5g84)

DomUtils v4 no longer re-exports the DOM node type guards, but the older CSS-Select and Cheerio-Select still expect isTag. A bare four-package override therefore fails actual Crawlee parser calls. The root postinstall applies a small, project-maintained compatibility workaround: it appends only a re-export of the installed official DomHandler 6.0.1 isTag predicate. It does not restore any removed DOM traversal function, replace parser algorithms, change npm security metadata, or modify dependency versions after install. This workaround is not a vendor-supported combination.

The adapter is idempotent and verifies the exact reviewed SDK/parser versions, shared resolved dependency path, original and adapted module SHA-256, upstream predicate implementation SHA-256, and predicate identity/semantics. Any unexpected version or byte change fails installation instead of applying the adapter to a new release. npm ci must run lifecycle scripts. The Actor Dockerfile copies the adapter before installation, then verifies it again after pruning development dependencies. CI exercises Crawlee HTML/selector/glob paths alongside the Actor's charging and collection tests. The npm audit gate is unchanged.

When a supported upstream SDK and parser dependency set fixes the underlying advisories without this bridge, reevaluate and remove this workaround rather than adding another unreviewed override. Consult the official SDK migration notes before changing major versions: https://docs.apify.com/sdk/js/docs/upgrading/upgrading-to-v4.

A zero npm audit result measures known registry advisories at check time, not a guarantee that any program is free of security defects.
