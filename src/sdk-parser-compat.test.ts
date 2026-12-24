import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Exercise dependencies exactly as Crawlee resolves them, not unrelated top-level
// copies. These synthetic fixtures exercise read paths that a narrow actor suite
// does not call, including legacy CSS-selector and both HTML parser backends.
const app = createRequire(import.meta.url);
const sdk = createRequire(app.resolve('apify'));
const utilsRequire = createRequire(sdk.resolve('@crawlee/utils'));
const utils = sdk('@crawlee/utils');
const cheerio = utilsRequire('cheerio');
const core = createRequire(sdk.resolve('@crawlee/core'));
const glob = core('minimatch');

const html = '<!doctype html><html><head><meta property="og:title" content="Synthetic catalog">'
    + '<meta property="og:url" content="https://example.test/"></head><body>'
    + '<h1> Hello &amp; world </h1><p id="p">A <b>bold</b> line</p><section data-group="a">'
    + '<a class="item" href="/one">One</a><a class="item" href="/two"><em>Two</em></a>'
    + '<a class="disabled" href="/bad">bad</a></section><ul><li>A</li><li>B</li><li>C</li></ul>'
    + '<script>doNotExtract()</script></body></html>';

test('installed parser bridge is exactly the reviewed version and checks without writes', () => {
    const script = fileURLToPath(new URL('../scripts/verify-sdk-parser-compat.cjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('Crawlee HTML text, link extraction, OpenGraph and CSS selector compatibility', () => {
    const $ = cheerio.load(html);
    const expectedText = 'Hello & world \nA bold line\nOneTwobad\nA\nB\nC';
    assert.equal(utils.htmlToText(html), expectedText);
    assert.equal(utils.htmlToText($), expectedText);
    assert.deepEqual(utils.extractUrlsFromCheerio($, 'a.item', 'https://example.test'),
        ['https://example.test/one', 'https://example.test/two']);
    const expectedOG = { title: 'Synthetic catalog', url: 'https://example.test/' };
    assert.deepEqual(utils.parseOpenGraph(html), expectedOG);
    assert.deepEqual(utils.parseOpenGraph($), expectedOG);
    const selectors: Array<[string, string]> = [
        ['section[data-group="a"] > a.item', 'OneTwo'],
        ['a.item:has(em)', 'Two'], ['a[href^="/"]:not(.disabled)', 'OneTwo'],
        ['ul > li:nth-child(2)', 'B'], ['li:contains("B")', 'B'], ['a.item:eq(1)', 'Two'], ['#p > b', 'bold'],
    ];
    for (const [s, value] of selectors) assert.equal($(s).text().trim(), value, s);
});

test('parse5 HTML repair, htmlparser2 XML and DOM update selectors remain compatible', () => {
    const repaired = cheerio.load('<table><tr><td>A<td>B</table><div><p>Hi<p>Bye</div><svg><circle/></svg>');
    assert.equal(repaired('table tbody tr td').length, 2);
    assert.equal(repaired('table td').text(), 'AB');
    assert.equal(repaired('div p').length, 2);
    assert.equal(repaired('svg circle').length, 1);
    const xml = cheerio.load('<document><Item id="x">alpha</Item><Item id="y">beta</Item></document>', { xmlMode: true });
    assert.equal(xml('Item[id="y"]').text(), 'beta');
    const changed = cheerio.load('<main><p id="a">A</p><p id="b">B</p></main>');
    changed('#a').after('<p id="c">C</p>');
    changed('#b').before('<em>D</em>');
    changed('#a').remove();
    changed('main').append('<strong>E</strong>');
    assert.equal(changed('main').text(), 'CDBE');
});

test('Crawlee glob matching APIs used by enqueue_links and sitemap preserve routing', () => {
    assert.equal(new glob.Minimatch('https://example.test/{one,two}', { nocase: true }).match('https://example.test/ONE'), true);
    assert.equal(glob.minimatch('https://example.test/abc/def', 'https://example.test/**', { nocase: true }), true);
    assert.equal(glob.minimatch('https://other.test/abc', 'https://example.test/**', { nocase: true }), false);
    const variants: Array<[string, string, boolean]> = [
        ['https://example.test/*', 'https://example.test/a/b', false],
        ['https://example.test/**', 'https://example.test/a/b', true],
        ['https://example.test/{sale,rent}', 'https://example.test/Rent', true],
    ];
    for (const [pattern, url, expected] of variants) {
        assert.equal(new glob.Minimatch(pattern, { nocase: true }).match(url), expected);
        assert.equal(glob.minimatch(url, pattern, { nocase: true }), expected);
    }
});
