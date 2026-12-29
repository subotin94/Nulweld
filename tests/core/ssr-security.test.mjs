import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  h,
  html,
  Fragment,
  Component,
  signal,
  computed,
  createContext,
  getContext,
  createToken,
  createApp,
  inject,
  render,
  renderToString,
} from '../../packages/core/index.js';
import { MockDocument } from './_mock-dom.mjs';

describe('renderToString — SSR & XSS security', () => {
  it('renders elements, fragments, Class Components, context, styles, and form controls', () => {
    const ThemeCtx = createContext('light');
    let effectCalled = false;

    class Panel extends Component {
      theme = getContext(ThemeCtx);
      label = 'Orders';
      count = signal(this.props.items.length);
      summary = computed(() => `${this.label}: ${this.count.value}`);
      doubled = computed(() => this.count.value * 2);
      ref = { current: 'ok' };

      afterViewInit() {
        effectCalled = true;
      }

      render() {
        return html`
          <section className="panel" data-theme=${this.theme} data-ref=${this.ref.current} style=${{ backgroundColor: 'red', padding: 12, opacity: 0.5, '--gap': '8px' }}>
            <h2>${this.summary.value} (${this.doubled.value})</h2>
            <label htmlFor="notes">Notes</label>
            <textarea id="notes" value=${'<hello & "world">' } readOnly required></textarea>
            <select value="b">
              <option value="a">A</option>
              <option value="b">B</option>
            </select>
            <input type="checkbox" checked disabled=${false} />
          </section>
        `;
      }
    }

    const out = renderToString(
      h(ThemeCtx.Provider, { value: 'dark' }, h(Panel, { items: [1, 2, 3] })),
    );

    assert.equal(effectCalled, false); // afterViewInit MUST NOT run on SSR
    assert.ok(out.includes('<section class="panel" data-theme="dark" data-ref="ok" style="background-color:red;padding:12px;opacity:0.5;--gap:8px">'));
    assert.ok(out.includes('<h2>Orders: 3 (6)</h2>'));
    assert.ok(out.includes('<label for="notes">Notes</label>'));
    assert.ok(out.includes('<textarea id="notes" readonly required>&lt;hello &amp; &quot;world&quot;&gt;</textarea>'));
    assert.ok(out.includes('<option value="b" selected>B</option>'));
    assert.ok(out.includes('<input type="checkbox" checked>'));
    assert.ok(!out.includes('disabled'));
  });

  it('escapes HTML script tags and injection payloads in text children', () => {
    const payload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const out = renderToString(html`<div>${payload}</div>`);
    assert.equal(
      out,
      '<div>&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;</div>',
    );
    assert.ok(!out.includes('<script>'));
  });

  it('escapes attribute breakout payloads in SSR', () => {
    const breakout = '" onmouseover="alert(1)" data-x=\'';
    const out = renderToString(html`<div title=${breakout} data-q=${'"><script>alert(1)</script>'}></div>`);
    assert.ok(!out.includes('" onmouseover="'));
    assert.ok(!out.includes('<script>'));
    assert.equal(
      out,
      '<div title="&quot; onmouseover=&quot;alert(1)&quot; data-x=&#39;" data-q="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"></div>',
    );
  });

  it('blocks javascript:, vbscript:, and data:text/html URLs (including case/whitespace/control tricks) in BOTH SSR and DOM', () => {
    const maliciousUrls = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '   JaVa\tScRi\nPt:alert(1)',
      '\u0000\u0001\u0009javascript:alert(1)',
      'vbscript:msgbox(1)',
      '  VbScRiPt:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'DATA: text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'data:application/xhtml+xml,<html/>',
    ];

    const doc = new MockDocument();
    const container = doc.createElement('div');

    for (const url of maliciousUrls) {
      const vnode = html`
        <div>
          <a href=${url}>link</a>
          <img src=${url} alt="pic" />
          <form action=${url}>
            <button formAction=${url}>go</button>
          </form>
        </div>
      `;

      // Verify SSR strips every unsafe URL
      const ssr = renderToString(vnode);
      assert.ok(!ssr.includes('href='), `SSR leaked href for payload: ${JSON.stringify(url)}`);
      assert.ok(!ssr.includes('src='), `SSR leaked src for payload: ${JSON.stringify(url)}`);
      assert.ok(!ssr.includes('action='), `SSR leaked action for payload: ${JSON.stringify(url)}`);
      assert.ok(!ssr.includes('formaction='), `SSR leaked formaction for payload: ${JSON.stringify(url)}`);

      // Verify DOM render strips every unsafe URL
      render(vnode, container);
      assert.equal(container.querySelector('a').hasAttribute('href'), false);
      assert.equal(container.querySelector('img').hasAttribute('src'), false);
      assert.equal(container.querySelector('form').hasAttribute('action'), false);
      assert.equal(container.querySelector('button').hasAttribute('formaction'), false);
    }

    // Verify safe URLs remain allowed
    const safeVNode = html`
      <div>
        <a href="https://example.com/docs?a=1&b=2">ext</a>
        <a href="/orders/42">rel</a>
        <a href="#section">hash</a>
        <a href="mailto:team@example.com">mail</a>
        <img src="data:image/png;base64,iVBORw0KGgo=" alt="ok" />
      </div>
    `;
    const safeSsr = renderToString(safeVNode);
    assert.ok(safeSsr.includes('href="https://example.com/docs?a=1&amp;b=2"'));
    assert.ok(safeSsr.includes('href="/orders/42"'));
    assert.ok(safeSsr.includes('href="#section"'));
    assert.ok(safeSsr.includes('href="mailto:team@example.com"'));
    assert.ok(safeSsr.includes('src="data:image/png;base64,iVBORw0KGgo="'));

    render(safeVNode, container);
    assert.equal(container.querySelector('img').getAttribute('src'), 'data:image/png;base64,iVBORw0KGgo=');
  });

  it('rejects dangerouslySetInnerHTML, innerHTML, outerHTML, inline string on* attrs, and invalid attr/tag names', () => {
    const vnode = h('div', {
      dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
      innerHTML: '<img src=x onerror=alert(1)>',
      outerHTML: '<b>pwn</b>',
      onclick: 'alert(1)',
      onClick: () => {},
      'bad attr="x"': '1',
    }, 'safe text');

    const ssr = renderToString(vnode);
    assert.equal(ssr, '<div>safe text</div>');

    const doc = new MockDocument();
    const container = doc.createElement('div');
    // MockElement throws if innerHTML setter is ever touched!
    render(vnode, container);
    const el = container.firstChild;
    assert.equal(el.textContent, 'safe text');
    assert.equal(el.hasAttribute('onclick'), false);
    assert.equal(el.hasAttribute('dangerouslySetInnerHTML'), false);

    assert.throws(() => {
      renderToString(h('div onclick=alert(1)', null));
    }, /Invalid HTML tag name/);
  });

  it('supports SSR of createApp() via app.renderToString() and renderToString(app)', () => {
    const GREETING = createToken('greeting');
    const nameSig = signal('Resolve');
    const derived = computed(() => `${inject(GREETING)}, ${nameSig.value}!`);

    function Root() {
      return html`<h1>${derived.value}</h1>`;
    }

    const app = createApp(Root).provide(GREETING, 'Welcome');
    assert.equal(app.renderToString(), '<h1>Welcome, Resolve!</h1>');
    assert.equal(renderToString(app), '<h1>Welcome, Resolve!</h1>');
  });

  it('blocks non-string URL bypasses, TOCTOU toString(), srcdoc, expanded URL_ATTRS, srcset, and executable data: MIME types in SSR and DOM', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // Non-string URL objects & TOCTOU stateful toString()
    const toctou = {
      calls: 0,
      toString() {
        return this.calls++ === 0 ? 'https://safe.example/ok' : 'javascript:alert(1)';
      },
    };
    const toctou2 = {
      calls: 0,
      toString() {
        return this.calls++ === 0 ? 'https://safe.example/ok' : 'javascript:alert(1)';
      },
    };

    const nonStringPayloads = [
      new URL('javascript:alert(1)'),
      ['javascript:alert(1)'],
      { toString: () => 'javascript:alert(1)' },
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      'data:text/xml,<x/>',
      'data:application/xml,<x/>',
      'data:text/javascript,alert(1)',
      'data:application/javascript,alert(1)',
    ];

    for (const payload of nonStringPayloads) {
      const vnode = h(
        'div',
        null,
        h('a', { href: payload, ping: `https://ok.test ${String(payload)}` }, 'x'),
        h('object', { data: payload, codebase: payload }),
        h('video', { poster: payload }),
        h('img', { srcset: `/ok.png 1x, ${String(payload)} 2x` }),
      );
      const ssr = renderToString(vnode);
      assert.ok(!ssr.includes('href='), `SSR leaked href for ${String(payload)}`);
      assert.ok(!ssr.includes('ping='), `SSR leaked ping for ${String(payload)}`);
      assert.ok(!ssr.includes('data='), `SSR leaked object data for ${String(payload)}`);
      assert.ok(!ssr.includes('codebase='), `SSR leaked codebase for ${String(payload)}`);
      assert.ok(!ssr.includes('poster='), `SSR leaked poster for ${String(payload)}`);
      assert.ok(!ssr.includes('srcset='), `SSR leaked srcset for ${String(payload)}`);

      render(vnode, container);
      assert.equal(container.querySelector('a').hasAttribute('href'), false);
      assert.equal(container.querySelector('a').hasAttribute('ping'), false);
      assert.equal(container.querySelector('object').hasAttribute('data'), false);
      assert.equal(container.querySelector('object').hasAttribute('codebase'), false);
      assert.equal(container.querySelector('video').hasAttribute('poster'), false);
      assert.equal(container.querySelector('img').hasAttribute('srcset'), false);
    }

    // TOCTOU: coerce once -> exact checked value is emitted, NEVER re-evaluated into javascript:
    const toctouSsr = renderToString(h('a', { href: toctou }, 't'));
    assert.equal(toctouSsr, '<a href="https://safe.example/ok">t</a>');
    assert.equal(toctou.calls, 1);

    render(h('a', { href: toctou2 }, 't'), container);
    assert.equal(container.querySelector('a').getAttribute('href'), 'https://safe.example/ok');
    assert.equal(toctou2.calls, 1);

    // srcdoc blocked case-insensitively on <iframe>
    const iframeVnode = h('iframe', {
      srcdoc: '<script>alert(1)</script>',
      srcDoc: '<script>alert(2)</script>',
      SRCDOC: '<script>alert(3)</script>',
      src: '/embed/safe',
    });
    const iframeSsr = renderToString(iframeVnode);
    assert.equal(iframeSsr, '<iframe src="/embed/safe"></iframe>');
    render(iframeVnode, container);
    assert.equal(container.querySelector('iframe').hasAttribute('srcdoc'), false);
    assert.equal(container.querySelector('iframe').hasAttribute('srcDoc'), false);
    assert.equal(container.querySelector('iframe').getAttribute('src'), '/embed/safe');

    // Safe raster data: images and valid srcset remain allowed
    const safeMedia = h(
      'div',
      null,
      h('img', { src: 'data:image/webp;base64,UklGRh4=', srcset: 'data:image/png;base64,iVBORw0KGgo= 1x, /hi.png 2x' }),
      h('object', { data: '/docs/spec.pdf' }),
      h('a', { href: '/go', ping: 'https://metrics.example/p1 https://metrics.example/p2' }, 'go'),
    );
    const safeSsr = renderToString(safeMedia);
    assert.ok(safeSsr.includes('src="data:image/webp;base64,UklGRh4="'));
    assert.ok(safeSsr.includes('srcset="data:image/png;base64,iVBORw0KGgo= 1x, /hi.png 2x"'));
    assert.ok(safeSsr.includes('data="/docs/spec.pdf"'));
    assert.ok(safeSsr.includes('ping="https://metrics.example/p1 https://metrics.example/p2"'));
  });

  it('prevents CSS property injection in SSR serializeStyle and safely serializes <style>/<script> raw text', () => {
    // Object style injection payloads
    const injectedObj = Object.assign(Object.create({ inherited: 'green' }), {
      color: 'red; background-image: url(https://evil.test/leak)',
      background: 'url(https://evil.test/bg)',
      'bad;prop': '1',
      margin: '10px\n} body { display: none',
      padding: 8,
      '--safe-gap': '4px',
    });
    const ssrObj = renderToString(h('div', { style: injectedObj }, 'ok'));
    assert.equal(ssrObj, '<div style="padding:8px;--safe-gap:4px">ok</div>');

    // String style injection payloads (including uppercase/mixed-case STYLE / Style prop bypass)
    const ssrStr = renderToString(
      h('div', { style: 'color: blue; background: url(https://evil.test); width: 100px' }, 'ok'),
    );
    assert.equal(ssrStr, '<div style="color:blue;width:100px">ok</div>');

    const ssrUpperStyle = renderToString(
      h('div', { STYLE: 'color: red; background: url(https://evil.test)' }, 'ok'),
    );
    assert.equal(ssrUpperStyle, '<div style="color:red">ok</div>');

    const ssrMixedStyleObj = renderToString(
      h('div', { Style: { color: 'green', background: 'url(https://evil.test)' } }, 'ok'),
    );
    assert.equal(ssrMixedStyleObj, '<div style="color:green">ok</div>');

    // DOM patchStyle also handles mixed/uppercase STYLE object prop without setting STYLE="[object Object]"
    const doc = new MockDocument();
    const container = doc.createElement('div');
    render(h('div', { STYLE: { color: 'purple', padding: 6 } }, 'styled'), container);
    const styledEl = container.firstChild;
    assert.equal(styledEl.hasAttribute('STYLE'), false);
    assert.equal(styledEl.style.getPropertyValue('color'), 'purple');
    assert.equal(styledEl.style.getPropertyValue('padding'), '6px');

    // Raw text <style> and <script> preserve valid CSS/JS syntax without HTML-entity corruption
    // while neutralizing </style, </script, and <!-- breakouts
    const styleOut = renderToString(
      h('style', null, '.card > .title { content: "</style><!--"; }'),
    );
    assert.equal(styleOut, '<style>.card > .title { content: "<\\/style><\\!--"; }</style>');
    assert.ok(!styleOut.includes('&gt;'));
    assert.ok(!styleOut.slice(7, -8).toLowerCase().includes('</style'));

    const scriptOut = renderToString(
      h('script', null, 'if (a < b && c > d) { const s = "</SCRIPT><!--"; }'),
    );
    assert.equal(scriptOut, '<script>if (a < b && c > d) { const s = "<\\/SCRIPT>\\u003c!--"; }</script>');

    // JSON payloads must stay parseable: `<\!--` is not a valid JSON escape, `\u003c!--` is.
    const jsonOut = renderToString(h('script', { type: 'application/ld+json' }, JSON.stringify({ a: 'x<!--y</script>z' })));
    assert.ok(!jsonOut.includes('<!--') && !/<\/script>z/.test(jsonOut));
    const jsonBody = jsonOut.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    assert.deepEqual(JSON.parse(jsonBody), { a: 'x<!--y</script>z' });
    assert.ok(!scriptOut.includes('&lt;'));
    assert.ok(!scriptOut.slice(8, -9).toLowerCase().includes('</script'));

    // Client DOM patchStyle strips unsafe url(...) / expression(...) in BOTH string and object styles via CSP-safe CSSOM
    const domDoc = new MockDocument();
    let styleAttrWrites = 0;
    const origCreateEl = domDoc.createElement.bind(domDoc);
    domDoc.createElement = (tag) => {
      const el = origCreateEl(tag);
      const origSetAttr = el.setAttribute.bind(el);
      el.setAttribute = (k, v) => {
        if (String(k).toLowerCase() === 'style') styleAttrWrites++;
        return origSetAttr(k, v);
      };
      return el;
    };
    const domContainer = domDoc.createElement('div');
    render(
      h('div', { style: 'color: green; background-image: url(https://evil.test/x); width: expression(alert(1))' }, 's'),
      domContainer,
    );
    assert.equal(styleAttrWrites, 0, 'String style render must use CSP-safe CSSOM, never setAttribute("style", ...)');
    assert.equal(domContainer.firstChild.style.getPropertyValue('color'), 'green');
    assert.equal(domContainer.firstChild.style.getPropertyValue('background-image'), '');
    assert.equal(domContainer.firstChild.style.getPropertyValue('width'), '');

    render(
      h('div', {
        style: {
          color: 'blue',
          backgroundImage: 'url(https://evil.test/y)',
          width: 'expression(alert(1))',
          padding: 4,
        },
      }, 'o'),
      domContainer,
    );
    assert.equal(domContainer.firstChild.style.getPropertyValue('color'), 'blue');
    assert.equal(domContainer.firstChild.style.getPropertyValue('padding'), '4px');
    assert.equal(domContainer.firstChild.style.getPropertyValue('background-image'), '');
    assert.equal(domContainer.firstChild.style.getPropertyValue('width'), '');
  });

  it('HTML-escapes <style>/<script> inside SVG/MathML foreign content while keeping raw text inside HTML integration points', () => {
    // 1. Inside <svg>, <style> and <script> must HTML-escape <, >, & to prevent foreign-content XSS
    const svgStyleSsr = renderToString(
      h('svg', null, h('style', null, 'a > b { color: red; } <img src=x onerror=alert(1)> & "q"')),
    );
    assert.ok(!svgStyleSsr.includes('<img'), 'SVG <style> must not emit raw HTML tags');
    assert.ok(svgStyleSsr.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(svgStyleSsr.includes('a &gt; b'));
    assert.ok(svgStyleSsr.includes('&amp;'));

    const svgScriptSsr = renderToString(
      h('svg', null, h('g', null, h('script', null, 'if (a < b && c > d) { alert("</script><img src=x>"); }'))),
    );
    assert.ok(!svgScriptSsr.includes('<img'), 'nested SVG <script> must escape raw tags');
    assert.ok(svgScriptSsr.includes('a &lt; b &amp;&amp; c &gt; d'));

    const mathStyleSsr = renderToString(
      h('math', null, h('style', null, '<script>alert(1)</script>')),
    );
    assert.ok(!mathStyleSsr.includes('<script>'), 'MathML <style> must escape raw <script>');
    assert.ok(mathStyleSsr.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // 2. Spec-compliant HTML integration points switch to HTML raw text mode:
    //    - In SVG: ONLY <foreignObject>, <desc>, <title>
    //    - In MathML: <mi>, <mo>, <mn>, <ms>, <mtext>, and <annotation-xml> ONLY with encoding="text/html" | "application/xhtml+xml"
    for (const svgIntegrationTag of ['foreignObject', 'desc', 'title']) {
      const svgIntegrationSsr = renderToString(
        h('svg', null, h(svgIntegrationTag, null, h('style', null, '.a > .b { content: "</style>"; }'))),
      );
      assert.equal(
        svgIntegrationSsr,
        `<svg><${svgIntegrationTag}><style>.a > .b { content: "<\\/style>"; }</style></${svgIntegrationTag}></svg>`,
      );
    }

    for (const integrationTag of ['mi', 'mo', 'mn', 'ms', 'mtext']) {
      const mathIntegrationSsr = renderToString(
        h('math', null, h(integrationTag, null, h('style', null, '.a > .b { content: "</style>"; }'))),
      );
      assert.equal(
        mathIntegrationSsr,
        `<math><${integrationTag}><style>.a > .b { content: "<\\/style>"; }</style></${integrationTag}></math>`,
      );
    }

    for (const htmlEncoding of ['text/html', 'application/xhtml+xml', 'TEXT/HTML', 'Application/XHTML+XML']) {
      const annotSsr = renderToString(
        h(
          'math',
          null,
          h('annotation-xml', { encoding: htmlEncoding }, h('style', null, '.a > .b { content: "</style>"; }')),
        ),
      );
      assert.equal(
        annotSsr,
        `<math><annotation-xml encoding="${htmlEncoding}"><style>.a > .b { content: "<\\/style>"; }</style></annotation-xml></math>`,
      );
    }

    // 2a. Inside MathML text integration points, regular HTML elements enter HTML mode (so nested <style> stays raw),
    //     and re-entering a MathML text integration point inside <mglyph> restores math-text mode.
    assert.equal(
      renderToString(h('math', null, h('mtext', null, h('div', null, h('style', null, '.a > .b { content: "</style>"; }'))))),
      '<math><mtext><div><style>.a > .b { content: "<\\/style>"; }</style></div></mtext></math>',
    );
    assert.equal(
      renderToString(
        h('math', null, h('mtext', null, h('mglyph', null, h('mtext', null, h('style', null, '.a > .b { content: "</style>"; }'))))),
      ),
      '<math><mtext><mglyph><mtext><style>.a > .b { content: "<\\/style>"; }</style></mtext></mglyph></mtext></math>',
    );

    // 2b. Non-spec foreign content tags MUST NOT switch to HTML raw text mode (prevents mXSS):
    //     - <math><annotation-xml> without exact ASCII case-insensitive HTML encoding (no whitespace trimming per HTML5 §13.2.6.5)
    //     - <math><mi|mo|mn|ms|mtext><mglyph|malignmark> (stay in MathML foreign content per HTML5 §13.2.6.5)
    //     - <math><mtext><svg|math> (enter SVG/MathML foreign content)
    //     - <math><foreignObject> (foreignObject is an SVG integration point, NOT MathML)
    //     - <svg><mi> / <svg><mtext> (mi/mtext are MathML integration points, NOT SVG)
    //     - <math><svg><desc> (nested <svg> directly inside <math> stays in MathML namespace)
    const nonSpecCases = [
      h('math', null, h('annotation-xml', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h(
        'math',
        null,
        h('annotation-xml', { encoding: '  TEXT/HTML  ' }, h('style', null, '<img src=x onerror=alert(1)>')),
      ),
      h(
        'math',
        null,
        h('annotation-xml', { encoding: ' Application/XHTML+XML ' }, h('style', null, '<img src=x onerror=alert(1)>')),
      ),
      h(
        'math',
        null,
        h('annotation-xml', { encoding: 'application/mathml+xml' }, h('style', null, '<img src=x onerror=alert(1)>')),
      ),
      h('math', null, h('mtext', null, h('mglyph', null, h('style', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('mi', null, h('malignmark', null, h('style', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('mo', null, h('mglyph', null, h('script', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('mn', null, h('malignmark', null, h('script', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('ms', null, h('mglyph', null, h('style', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('mtext', null, h('svg', null, h('style', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('mtext', null, h('math', null, h('style', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('foreignObject', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('svg', null, h('mtext', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('math', null, h('svg', null, h('desc', null, h('style', null, '<img src=x onerror=alert(1)>')))),
    ];
    for (const vnode of nonSpecCases) {
      const out = renderToString(vnode);
      assert.ok(!out.includes('<img'), `Non-spec foreign integration point must escape raw HTML tags: ${out}`);
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), `Expected escaped payload in: ${out}`);
    }

    // 3. Re-entering <svg> inside <foreignObject> restores foreign-content escaping
    const nestedSvgSsr = renderToString(
      h('svg', null, h('foreignObject', null, h('svg', null, h('style', null, '<img src=x>')))),
    );
    assert.equal(
      nestedSvgSsr,
      '<svg><foreignObject><svg><style>&lt;img src=x&gt;</style></svg></foreignObject></svg>',
    );
  });

  it('blocks image-set(), -webkit-image-set(), image(), src(), behavior:, and -moz-binding: in SSR and DOM styles', () => {
    const badStyles = [
      { backgroundImage: 'image-set("https://evil.test/x.png" 1x)', color: 'red' },
      { backgroundImage: '-webkit-image-set("https://evil.test/x.png" 1x)', color: 'red' },
      { backgroundImage: 'image("https://evil.test/x.png")', color: 'red' },
      { backgroundImage: 'src("https://evil.test/x.png")', color: 'red' },
      { '--x': 'behavior: #default#time2', color: 'red' },
      { '--y': '-moz-binding: #xbl', color: 'red' },
      { behavior: '#default#VML', MozBinding: '#xbl', color: 'red' },
    ];

    const doc = new MockDocument();
    const container = doc.createElement('div');

    for (const styleObj of badStyles) {
      const ssr = renderToString(h('div', { style: styleObj }, 'ok'));
      assert.equal(ssr, '<div style="color:red">ok</div>', `SSR leaked unsafe CSS for ${JSON.stringify(styleObj)}`);

      render(h('div', { style: styleObj }, 'ok'), container);
      const el = container.firstChild;
      assert.equal(el.style.getPropertyValue('color'), 'red');
      assert.equal(el.style.getPropertyValue('background-image'), '');
      assert.equal(el.style.getPropertyValue('--x'), '');
      assert.equal(el.style.getPropertyValue('--y'), '');
      assert.equal(el.style.getPropertyValue('behavior'), '');
      assert.equal(el.style.getPropertyValue('-moz-binding'), '');
    }

    const badStr =
      'color: blue; background-image: image-set("https://evil.test/a.png" 1x); list-style-image: -webkit-image-set("x" 1x); content: image("x"); mask-image: src("x"); behavior: #default#time2; -moz-binding: #xbl; --v: behavior: x; padding: 4px';
    assert.equal(renderToString(h('div', { style: badStr }, 's')), '<div style="color:blue;padding:4px">s</div>');
    let strStyleAttrWrites = 0;
    const origElSetAttr = container.firstChild.setAttribute.bind(container.firstChild);
    container.firstChild.setAttribute = (k, v) => {
      if (String(k).toLowerCase() === 'style') strStyleAttrWrites++;
      return origElSetAttr(k, v);
    };
    render(h('div', { style: badStr }, 's'), container);
    const strEl = container.firstChild;
    assert.equal(strStyleAttrWrites, 0, 'String style patch must use CSP-safe CSSOM, never setAttribute("style", ...)');
    assert.equal(strEl.style.getPropertyValue('color'), 'blue');
    assert.equal(strEl.style.getPropertyValue('padding'), '4px');
    assert.equal(strEl.style.getPropertyValue('background-image'), '');
    assert.equal(strEl.style.getPropertyValue('list-style-image'), '');
    assert.equal(strEl.style.getPropertyValue('content'), '');
    assert.equal(strEl.style.getPropertyValue('mask-image'), '');
    assert.equal(strEl.style.getPropertyValue('behavior'), '');
    assert.equal(strEl.style.getPropertyValue('-moz-binding'), '');
    assert.equal(strEl.style.getPropertyValue('--v'), '');
  });

  it('serializes boolean aria-*, draggable, spellcheck, and contenteditable as "true"/"false" in SSR', () => {
    const out = renderToString(
      h('div', {
        'aria-hidden': true,
        'aria-expanded': false,
        'aria-label': null,
        draggable: false,
        spellcheck: true,
        contentEditable: false,
        disabled: false,
      }),
    );
    assert.equal(
      out,
      '<div aria-hidden="true" aria-expanded="false" draggable="false" spellcheck="true" contenteditable="false"></div>',
    );
  });

  it('H-1: handles MathML <annotation-xml> -> <svg> namespace transition per WHATWG HTML5 §13.2.6.1', () => {
    const xssCases = [
      h('math', null, h('annotation-xml', null, h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))))),
      h('math', null, h('annotation-xml', { encoding: 'application/mathml+xml' }, h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))))),
      h('math', null, h('annotation-xml', { encoding: 'text/html' }, h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))))),
      h('math', null, h('annotation-xml', null, h('svg', null, h('script', null, '<img src=x onerror=alert(1)>')))),
      h('math', null, h('annotation-xml', null, h('annotation-xml', null, h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>')))))),
      h('math', null, h('annotation-xml', null, h('mrow', null, h('svg', null, h('desc', null, h('style', null, '<img src=x onerror=alert(1)>')))))),
      h('math', null, h('mtext', null, h('mglyph', null, h('annotation-xml', null, h('svg', null, h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))))))),
    ];

    for (const vnode of xssCases) {
      const out = renderToString(vnode);
      assert.ok(!out.includes('<img'), `MathML annotation-xml -> svg must escape raw HTML tags: ${out}`);
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), `Expected escaped payload in: ${out}`);
    }

    // Spec-valid integration points inside <annotation-xml> still allow raw text <style>
    assert.equal(
      renderToString(h('math', null, h('annotation-xml', null, h('mi', null, h('style', null, '.a > .b { content: "</style>"; }'))))),
      '<math><annotation-xml><mi><style>.a > .b { content: "<\\/style>"; }</style></mi></annotation-xml></math>',
    );
    assert.equal(
      renderToString(h('math', null, h('annotation-xml', null, h('svg', null, h('desc', null, h('style', null, '.a > .b { content: "</style>"; }')))))),
      '<math><annotation-xml><svg><desc><style>.a > .b { content: "<\\/style>"; }</style></desc></svg></annotation-xml></math>',
    );
    assert.equal(
      renderToString(
        h('math', null, h('annotation-xml', null, h('annotation-xml', { encoding: 'text/html' }, h('style', null, '.a > .b { content: "</style>"; }')))),
      ),
      '<math><annotation-xml><annotation-xml encoding="text/html"><style>.a > .b { content: "<\\/style>"; }</style></annotation-xml></annotation-xml></math>',
    );
  });

  it('H-2: HTML-escapes <style>/<script> nested inside HTML RCDATA/RAWTEXT containers and <style> inside <select>', () => {
    const containers = ['title', 'textarea', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript'];
    for (const containerTag of containers) {
      const payload = `</${containerTag}><img src=x onerror=alert(1)>`;
      for (const rawTag of ['style', 'script']) {
        const directOut = renderToString(h(containerTag, null, h(rawTag, null, payload)));
        assert.ok(!directOut.includes('<img'), `<${containerTag}><${rawTag}> must escape breakout: ${directOut}`);
        assert.ok(
          directOut.includes(`&lt;/${containerTag}&gt;&lt;img src=x onerror=alert(1)&gt;`),
          `Expected escaped payload in <${containerTag}><${rawTag}>: ${directOut}`,
        );

        // Even deeply nested via <svg><foreignObject>, outer RCDATA/RAWTEXT must stay escape-all
        const nestedOut = renderToString(
          h(containerTag, null, h('svg', null, h('foreignObject', null, h(rawTag, null, payload)))),
        );
        assert.ok(!nestedOut.includes('<img'), `nested <${containerTag}>...<${rawTag}> must escape breakout: ${nestedOut}`);
      }
    }

    // HTML RCDATA/RAWTEXT entered from MathML text integration point must also escape
    const mathTitleOut = renderToString(
      h('math', null, h('mi', null, h('title', null, h('style', null, '</title><img src=x onerror=alert(1)>')))),
    );
    assert.ok(!mathTitleOut.includes('<img'));
    assert.ok(mathTitleOut.includes('&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;'));

    // <select><style> (direct, nested, or via <math><mi>) must escape closing-tag breakout
    const selectStyleCases = [
      h('select', null, h('style', null, '</select><img src=x onerror=alert(1)>')),
      h('select', null, h('option', null, h('style', null, '</select><img src=x onerror=alert(1)>'))),
      h('select', null, h('svg', null, h('foreignObject', null, h('style', null, '</select><img src=x onerror=alert(1)>')))),
      h('math', null, h('mi', null, h('select', null, h('style', null, '</select><img src=x onerror=alert(1)>')))),
    ];
    for (const vnode of selectStyleCases) {
      const out = renderToString(vnode);
      assert.ok(!out.includes('<img'), `<select>...<style> must escape breakout: ${out}`);
      assert.ok(out.includes('&lt;/select&gt;&lt;img src=x onerror=alert(1)&gt;'));
    }

    // <select><textarea><script> pops <select> and enters textarea RCDATA -> must escape
    const selectTextareaScript = renderToString(
      h('select', null, h('textarea', null, h('script', null, '</textarea><img src=x onerror=alert(1)>'))),
    );
    assert.ok(!selectTextareaScript.includes('<img'));
    assert.ok(selectTextareaScript.includes('&lt;/textarea&gt;&lt;img src=x onerror=alert(1)&gt;'));

    // Spec-valid <svg><title> remains an SVG HTML integration point, while inner HTML <title> escapes
    assert.equal(
      renderToString(h('svg', null, h('title', null, h('style', null, '.a > .b { content: "</style>"; }')))),
      '<svg><title><style>.a > .b { content: "<\\/style>"; }</style></title></svg>',
    );
    const svgDoubleTitle = renderToString(
      h('svg', null, h('title', null, h('title', null, h('style', null, '</title><img src=x onerror=alert(1)>')))),
    );
    assert.ok(!svgDoubleTitle.includes('<img'));
    assert.ok(svgDoubleTitle.includes('&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;'));

    // Spec-valid <select><script> keeps script rawtext with </script neutralization
    assert.equal(
      renderToString(h('select', null, h('script', null, 'if (a < b) { const s = "</script>"; }'))),
      '<select><script>if (a < b) { const s = "<\\/script>"; }</script></select>',
    );
  });

  it('H-1 (foreign-content breakout): escapes descendants & following siblings after any HTML5 §13.2.6.5 breakout tag or <font color|face|size> in SVG/MathML', () => {
    const payload = '</title><img src=x onerror=alert(1)>';
    const voidBreakouts = new Set(['br', 'embed', 'hr', 'img', 'meta']);
    const allBreakoutTags = [
      'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl',
      'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i',
      'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's',
      'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul',
      'var',
    ];
    assert.equal(allBreakoutTags.length, 44);

    for (const tag of allBreakoutTags) {
      // 1. Preceding sibling inside <svg> before <title><style> (covers all 44 including void tags)
      const siblingOut = renderToString(
        h('svg', null, h(tag, null), h('title', null, h('style', null, payload))),
      );
      assert.ok(!siblingOut.includes('<img src=x'), `sibling <svg><${tag}><title><style> must escape: ${siblingOut}`);
      assert.ok(siblingOut.includes('&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;'));

      // 2. Ancestor breakout tag inside <svg> wrapping <title><style> (non-void tags)
      if (!voidBreakouts.has(tag)) {
        const ancestorOut = renderToString(
          h('svg', null, h(tag, null, h('title', null, h('style', null, payload)))),
        );
        assert.ok(!ancestorOut.includes('<img src=x'), `ancestor <svg><${tag}><title><style> must escape: ${ancestorOut}`);
        assert.ok(ancestorOut.includes('&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;'));
      }
    }

    // 3. Nested-sibling, Fragment/Component, fragment-parsing parity (<svg><p><style>), and <math> -> <svg> chains
    const chainCases = [
      h('svg', null, h('g', null, h('p', null)), h('title', null, h('style', null, payload))),
      h('svg', null, h('g', null, h('div', null)), h('desc', null, h('script', null, '</desc><img src=x onerror=alert(1)>'))),
      h('svg', null, h('p', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('svg', null, h('p', null), h('style', null, '<img src=x onerror=alert(1)>')),
      h('svg', null, h('P', null), h('TITLE', null, h('STYLE', null, payload))),
      h('svg', null, h(Fragment, null, h('p', null)), h('title', null, h('style', null, payload))),
      h('svg', null, h(() => h('span', null)), h('title', null, h('style', null, payload))),
      // <font> with own non-nullish/non-false color/face/size (case-insensitive)
      h('svg', null, h('font', { color: 'red' }, h('title', null, h('style', null, payload)))),
      h('svg', null, h('font', { face: 'serif' }), h('title', null, h('style', null, payload))),
      h('svg', null, h('font', { SIZE: 0 }), h('title', null, h('style', null, payload))),
      h('svg', null, h('font', { Color: '' }), h('title', null, h('style', null, payload))),
      h('svg', null, h('font', { color: true }), h('title', null, h('style', null, payload))),
      h('svg', null, h('g', null, h('font', { color: 'red' })), h('title', null, h('style', null, payload))),
      // <math><annotation-xml><svg><p><title><style> and <math><mi><svg><p><title><style>
      h('math', null, h('annotation-xml', null, h('svg', null, h('p', null, h('title', null, h('style', null, payload)))))),
      h('math', null, h('annotation-xml', null, h('svg', null, h('p', null), h('title', null, h('style', null, payload))))),
      h('math', null, h('annotation-xml', null, h('svg', null, h('p', null))), h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('math', null, h('annotation-xml', null, h('p', null)), h('mi', null, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('math', null, h('p', null), h('annotation-xml', { encoding: 'text/html' }, h('style', null, '<img src=x onerror=alert(1)>'))),
      h('math', null, h('mi', null, h('svg', null, h('p', null, h('title', null, h('style', null, payload)))))),
      h('math', null, h('mi', null, h('svg', null, h('p', null), h('title', null, h('style', null, payload))))),
    ];

    for (const vnode of chainCases) {
      const out = renderToString(vnode);
      assert.ok(!out.includes('<img src=x'), `foreign-content breakout chain must escape raw HTML tags: ${out}`);
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), `expected escaped img payload in: ${out}`);
    }

    // 4. Spec-valid non-breakout SVG/MathML integration points still emit raw <style> with </style neutralization
    const inheritedColorProps = Object.create({ color: 'red' });
    inheritedColorProps.id = 'safe-font';
    assert.equal(
      renderToString(h('svg', null, h('title', null, h('style', null, '.a > .b { content: "</style>"; }')))),
      '<svg><title><style>.a > .b { content: "<\\/style>"; }</style></title></svg>',
    );
    assert.equal(
      renderToString(h('svg', null, h('font', { id: 'ok', color: false, face: null, size: undefined }), h('title', null, h('style', null, '.a > .b { content: "</style>"; }')))),
      '<svg><font id="ok"></font><title><style>.a > .b { content: "<\\/style>"; }</style></title></svg>',
    );
    assert.equal(
      renderToString(h('svg', null, h('font', inheritedColorProps), h('title', null, h('style', null, '.a > .b { content: "</style>"; }')))),
      '<svg><font id="safe-font"></font><title><style>.a > .b { content: "<\\/style>"; }</style></title></svg>',
    );
    // <p> inside <svg><title> (an HTML integration point) does NOT poison sibling <desc> outside </title>
    assert.equal(
      renderToString(h('svg', null, h('title', null, h('p', null, 'ok')), h('desc', null, h('style', null, '.a > .b { content: "</style>"; }')))),
      '<svg><title><p>ok</p></title><desc><style>.a > .b { content: "<\\/style>"; }</style></desc></svg>',
    );
  });

  it('H-2 (<select> breakout & nested containers): escapes <script>/<style> across nested <select>, <template>, <svg>, <math>, <style>, and <select>-popping tags', () => {
    const imgPayload = '<img src=x onerror=alert(1)>';
    const styleBreakoutPayload = '</style><img src=x onerror=alert(1)>';
    const selectBreakoutTags = [
      'select', 'input', 'keygen', 'textarea',
      'caption', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'td', 'th',
    ];
    const voidSelectBreakouts = new Set(['input']);

    for (const tag of selectBreakoutTags) {
      // Preceding sibling breakout tag inside <select> poisons following <svg><script> AND direct <script>
      const sibSvg = renderToString(
        h('select', null, h(tag, null), h('svg', null, h('script', null, imgPayload))),
      );
      assert.ok(!sibSvg.includes('<img src=x'), `<select><${tag}><svg><script> must escape: ${sibSvg}`);
      assert.ok(sibSvg.includes('&lt;img src=x onerror=alert(1)&gt;'));

      const sibScript = renderToString(
        h('select', null, h(tag, null), h('script', null, imgPayload)),
      );
      assert.ok(!sibScript.includes('<img src=x'), `<select><${tag}><script> must escape: ${sibScript}`);
      assert.ok(sibScript.includes('&lt;img src=x onerror=alert(1)&gt;'));

      if (!voidSelectBreakouts.has(tag)) {
        const ancSvg = renderToString(
          h('select', null, h(tag, null, h('svg', null, h('script', null, imgPayload)))),
        );
        assert.ok(!ancSvg.includes('<img src=x'), `<select><${tag}><svg><script> ancestor must escape: ${ancSvg}`);
        assert.ok(ancSvg.includes('&lt;img src=x onerror=alert(1)&gt;'));
      }
    }

    const selectXssCases = [
      h('select', null, h('select', null, h('svg', null, h('script', null, imgPayload)))),
      h('select', null, h('select', null, h('style', null, h('script', null, styleBreakoutPayload)))),
      h('select', null, h('input', null), h('svg', null, h('script', null, imgPayload))),
      h('select', null, h('textarea', null), h('svg', null, h('script', null, imgPayload))),
      h('select', null, h('template', null, h('svg', null, h('script', null, imgPayload)))),
      h('select', null, h('svg', null, h('script', null, imgPayload))),
      h('select', null, h('svg', null, h('foreignObject', null, h('style', null, '</select><img src=x onerror=alert(1)>')))),
      h('select', null, h('math', null, h('script', null, imgPayload))),
      h('select', null, h('math', null, h('mi', null, h('style', null, '</select><img src=x onerror=alert(1)>')))),
      h('select', null, h('style', null, h('script', null, styleBreakoutPayload))),
      h('select', null, h('option', null, h('input', null)), h('script', null, imgPayload)),
      h('table', null, h('tr', null, h('td', null, h('select', null, h('td', null, h('svg', null, h('script', null, imgPayload))))))),
      h('math', null, h('mi', null, h('select', null, h('input', null), h('svg', null, h('script', null, imgPayload))))),
    ];

    for (const vnode of selectXssCases) {
      const out = renderToString(vnode);
      assert.ok(!out.includes('<img src=x'), `<select> parser-differential payload must escape: ${out}`);
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), `expected escaped img payload in: ${out}`);
    }

    // Spec-valid <select><option>...</option><script>...</script></select> continues to emit raw script text
    assert.equal(
      renderToString(
        h(
          'select',
          null,
          h('option', { value: 'a' }, 'A'),
          h('script', null, 'if (a < b) { const s = "</script>"; }'),
        ),
      ),
      '<select><option value="a">A</option><script>if (a < b) { const s = "<\\/script>"; }</script></select>',
    );
    assert.equal(
      renderToString(
        h(
          'select',
          null,
          h('optgroup', { label: 'G' }, h('option', null, 'A')),
          h('script', null, 'if (a < b) { ok(); }'),
        ),
      ),
      '<select><optgroup label="G"><option>A</option></optgroup><script>if (a < b) { ok(); }</script></select>',
    );
  });

  it('L-1 & L-2: blocks unclosed CSS comments (/*) and unbalanced quotes while preserving balanced font-family quotes and "! important"', () => {
    // 1. SSR object style: unclosed /* and unbalanced " / ' MUST NOT swallow subsequent declarations
    assert.equal(
      renderToString(
        h('div', {
          style: {
            color: 'red /*',
            background: 'green "unclosed',
            borderColor: "yellow 'unclosed",
            padding: 8,
            fontFamily: '"Segoe UI", sans-serif',
            '--alt-font': "'Noto Sans', sans-serif",
            '--quote-mix': '"O\'Reilly", serif',
          },
        }, 'ok'),
      ),
      '<div style="padding:8px;font-family:&quot;Segoe UI&quot;, sans-serif;--alt-font:&#39;Noto Sans&#39;, sans-serif;--quote-mix:&quot;O&#39;Reilly&quot;, serif">ok</div>',
    );

    // 2. SSR string style: /* and unbalanced quotes stripped; balanced quotes and "! important" preserved
    assert.equal(
      renderToString(
        h(
          'div',
          {
            style:
              'color: red /*; content: "unclosed; --bad: \'unclosed; font-family: "Segoe UI", sans-serif; border-color: gold ! important; margin: ! important',
          },
          'ok',
        ),
      ),
      '<div style="font-family:&quot;Segoe UI&quot;, sans-serif;border-color:gold ! important">ok</div>',
    );

    // 3. DOM CSSOM render: blocks /* and unbalanced quotes, allows balanced quotes & "! important" with whitespace
    const doc = new MockDocument();
    const container = doc.createElement('div');
    render(
      h('div', {
        style: {
          color: 'red /*',
          background: 'green "unclosed',
          outline: "blue 'unclosed",
          fontFamily: '"Segoe UI", sans-serif',
          borderColor: 'crimson !   IMPORTANT',
          margin: '! important',
        },
      }),
      container,
    );
    const el = container.firstChild;
    assert.equal(el.style.getPropertyValue('color'), '');
    assert.equal(el.style.getPropertyValue('background'), '');
    assert.equal(el.style.getPropertyValue('outline'), '');
    assert.equal(el.style.getPropertyValue('font-family'), '"Segoe UI", sans-serif');
    assert.equal(el.style.getPropertyValue('border-color'), 'crimson');
    assert.equal(el.style.getPropertyPriority('border-color'), 'important');
    assert.equal(el.style.getPropertyValue('margin'), '');
    render(null, container);

    // 4. DOM string style render with "! important" & balanced quotes
    render(
      h('div', {
        style: 'font-family: \'Noto Sans\', sans-serif; color: teal ! important; background: red /*; --q: "broken',
      }),
      container,
    );
    const el2 = container.firstChild;
    assert.equal(el2.style.getPropertyValue('font-family'), "'Noto Sans', sans-serif");
    assert.equal(el2.style.getPropertyValue('color'), 'teal');
    assert.equal(el2.style.getPropertyPriority('color'), 'important');
    assert.equal(el2.style.getPropertyValue('background'), '');
    assert.equal(el2.style.getPropertyValue('--q'), '');
    render(null, container);
  });
});
