import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h, hydrate, renderToString, ErrorBoundary } from '../../packages/core/index.js';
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
});
