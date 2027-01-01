import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  h,
  hydrate,
  render,
  renderToString,
  ErrorBoundary,
  HydrationMismatchError,
  getSsrState,
} from '../../packages/core/index.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

describe('ErrorBoundary hydration', () => {
  const doc = new MockDocument();
  globalThis.document = doc;
  const Boom = () => {
    throw new Error('boom');
  };

  it('hydrates the server-rendered fallback when a sibling precedes the throwing child', () => {
    const errors = [];
    const App = () =>
      h(
        'main',
        null,
        h(
          ErrorBoundary,
          { fallback: h('strong', null, 'failed'), onError: (e) => errors.push(e.message) },
          h('b', null, 'title'),
          h(Boom),
        ),
      );
    const html = renderToString(h(App));
    assert.equal(html, '<main><strong>failed</strong></main>');
    errors.length = 0; // the server pass reported it once already

    const container = doc.createElement('div');
    parseSsrHtmlInto(container, html);
    const serverNode = container.firstChild;
    assert.doesNotThrow(() => hydrate(h(App), container, { strict: true }));
    assert.equal(container.firstChild, serverNode, 'server DOM is reused');
    assert.deepEqual(errors, ['boom']);
  });

  it('still reports a genuine mismatch inside a boundary whose children do not throw', () => {
    const Server = () => h('main', null, h(ErrorBoundary, { fallback: 'x' }, h('i', null, 'a')));
    const Client = () => h('main', null, h(ErrorBoundary, { fallback: 'x' }, h('b', null, 'a')));
    const container = doc.createElement('div');
    parseSsrHtmlInto(container, renderToString(h(Server)));
    assert.throws(() => hydrate(h(Client), container, { strict: true }), /mismatch/i);
  });

  it('M-9: preserves client getSsrState() visibility during probeRenderError() so genuine hydration mismatches are not masked by TypeError', () => {
    const prevWin = globalThis.window;
    const ssrPayload = { items: ['alpha', 'beta'] };
    globalThis.window = /** @type {any} */ ({ __NULWELD_SSR_STATE__: ssrPayload });
    try {
      const List = () => {
        const items = getSsrState(undefined, { key: 'items' });
        return h(
          'ul',
          null,
          ...items.map((item) => h('li', null, item)),
        );
      };

      const Server = () =>
        h('main', null, h(ErrorBoundary, { fallback: h('p', null, 'fallback') }, h('i', null, 'head'), h(List)));
      const Client = () =>
        h('main', null, h(ErrorBoundary, { fallback: h('p', null, 'fallback') }, h('b', null, 'head'), h(List)));

      const html = renderToString(h(Server), { ssrState: ssrPayload });
      assert.equal(html, '<main><i>head</i><ul><li>alpha</li><li>beta</li></ul></main>');

      const container = doc.createElement('div');
      parseSsrHtmlInto(container, html);

      assert.throws(
        () => hydrate(h(Client), container, { strict: true }),
        (err) => err instanceof HydrationMismatchError,
        'must throw genuine HydrationMismatchError instead of masking it with a TypeError from missing SSR state',
      );
      assert.deepEqual(
        globalThis.window.__NULWELD_SSR_STATE__,
        { items: ['alpha', 'beta'] },
        'probeRenderError() must not consume or mutate client SSR state',
      );
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('M-10: escalates throws from hydrated ErrorBoundary.onError to enclosing outer ErrorBoundary (matching render())', () => {
    const makeTree = (outerErrors) => () =>
      h(
        'main',
        null,
        h(
          ErrorBoundary,
          {
            fallback: (err) => h('em', null, `outer:${err.message}`),
            onError: (err) => outerErrors.push(err.message),
          },
          h(
            ErrorBoundary,
            {
              fallback: h('strong', null, 'inner-fallback'),
              onError: (_err, info) => {
                if (info.phase === 'mount') {
                  throw new Error('inner onError failed');
                }
              },
            },
            h(Boom),
          ),
        ),
      );

    // Baseline: client render() escalates inner onError throw to outer ErrorBoundary
    const renderOuterErrors = [];
    const renderContainer = doc.createElement('div');
    assert.doesNotThrow(() => render(h(makeTree(renderOuterErrors)), renderContainer));
    assert.equal(renderContainer.firstChild.tagName, 'MAIN');
    assert.equal(renderContainer.firstChild.firstChild.tagName, 'EM');
    assert.equal(renderContainer.textContent, 'outer:inner onError failed');
    assert.deepEqual(renderOuterErrors, ['inner onError failed']);

    // Hydrate: SSR renders inner fallback (phase === 'ssr'), then mount-phase inner onError throws and must escalate to outer ErrorBoundary
    const hydrateOuterErrors = [];
    const App = makeTree(hydrateOuterErrors);
    const html = renderToString(h(App));
    assert.equal(html, '<main><strong>inner-fallback</strong></main>');
    assert.deepEqual(hydrateOuterErrors, []);

    const hydrateContainer = doc.createElement('div');
    parseSsrHtmlInto(hydrateContainer, html);
    assert.doesNotThrow(() => hydrate(h(App), hydrateContainer, { strict: true }));
    assert.equal(hydrateContainer.firstChild.tagName, 'MAIN');
    assert.equal(hydrateContainer.firstChild.firstChild.tagName, 'EM');
    assert.equal(hydrateContainer.textContent, 'outer:inner onError failed');
    assert.deepEqual(hydrateOuterErrors, ['inner onError failed']);
  });
});
