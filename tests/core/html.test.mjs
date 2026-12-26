import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { html, h, Fragment, renderToString } from '../../packages/core/index.js';

describe('html — cached htm-style tagged template compiler', () => {
  it('compiles elements, nested children, and dynamic expressions', () => {
    const name = 'Nulweld';
    const count = 0;
    const vnode = html`<div class="hero"><h1>Hello ${name}!</h1><span>${count}</span></div>`;

    assert.equal(vnode.type, 'div');
    assert.equal(vnode.props.class, 'hero');
    assert.equal(renderToString(vnode), '<div class="hero"><h1>Hello Nulweld!</h1><span>0</span></div>');
  });

  it('caches compiled AST per call site and evaluates cleanly with changing values', () => {
    const renderItem = (id, label, active) =>
      html`<li key=${id} class="item ${active && 'is-active'}">${label}</li>`;

    const v1 = renderItem(1, 'First', true);
    const v2 = renderItem(2, 'Second', false);

    assert.equal(v1.key, 1);
    assert.equal(v2.key, 2);
    assert.equal(renderToString(v1), '<li class="item is-active">First</li>');
    assert.equal(renderToString(v2), '<li class="item ">Second</li>');
  });

  it('supports dynamic component tags (<${Comp}>...<//>, </${Comp}>, and self-closing)', () => {
    function Card({ title, footer, children }) {
      return html`
        <section class="card">
          <header>${title}</header>
          <main>${children}</main>
          ${footer && html`<footer>${footer}</footer>`}
        </section>
      `;
    }
    function Badge({ label }) {
      return html`<span class="badge">${label}</span>`;
    }

    const v1 = html`<${Card} title="Orders" footer=${html`<${Badge} label="3 open" />`}>Body text<//>`;
    assert.equal(
      renderToString(v1),
      '<section class="card"><header>Orders</header><main>Body text</main><footer><span class="badge">3 open</span></footer></section>',
    );

    const v2 = html`<${Card} title="Explicit Close">Inside</${Card}>`;
    assert.equal(
      renderToString(v2),
      '<section class="card"><header>Explicit Close</header><main>Inside</main></section>',
    );
  });

  it('supports spread props with exact left-to-right precedence and null safety', () => {
    const defaults = { class: 'base', type: 'button', 'data-a': '1' };
    const v1 = html`<button ...${defaults} class="override" ...${null} ...${undefined}>Go</button>`;
    assert.equal(v1.props.class, 'override');
    assert.equal(v1.props.type, 'button');
    assert.equal(v1.props['data-a'], '1');

    const v2 = html`<button class="before" ...${defaults}>Go</button>`;
    assert.equal(v2.props.class, 'base');

    // Spread immediately before self-closing slash with no space
    const v3 = html`<input ...${{ type: 'email', required: true }}/>`;
    assert.equal(v3.props.type, 'email');
    assert.equal(v3.props.required, true);
  });

  it('supports quoted, unquoted, interpolated, and boolean attributes', () => {
    const onClick = () => {};
    const id = 42;
    const vnode = html`
      <button
        type=submit
        id="btn-${id}"
        data-path=/orders/${id}/edit
        onClick=${onClick}
        title="x > 0 && y < 5"
        disabled
        aria-label=""
      >Save</button>
    `;

    assert.equal(vnode.props.type, 'submit');
    assert.equal(vnode.props.id, 'btn-42');
    assert.equal(vnode.props['data-path'], '/orders/42/edit');
    assert.equal(vnode.props.onClick, onClick);
    assert.equal(vnode.props.title, 'x > 0 && y < 5');
    assert.equal(vnode.props.disabled, true);
    assert.equal(vnode.props['aria-label'], '');
  });

  it('supports multi-root fragments and shorthand <>...</> fragments', () => {
    const multi = html`
      <h1>Title</h1>
      <p>Paragraph</p>
    `;
    assert.equal(multi.type, Fragment);
    assert.equal(renderToString(multi), '<h1>Title</h1><p>Paragraph</p>');

    const shorthand = html`<><span>A</span><span>B</span></>`;
    assert.equal(shorthand.type, Fragment);
    assert.equal(renderToString(shorthand), '<span>A</span><span>B</span>');
  });

  it('strips HTML comments including multiline comments and comments with interpolations', () => {
    const vnode = html`
      <!-- Leading comment with <fake> tags -->
      <div>
        <!--
          multiline comment ${'ignored'}
        -->
        <span>Visible</span>
      </div>
    `;
    assert.equal(renderToString(vnode), '<div><span>Visible</span></div>');
  });

  it('handles HTML void elements without trailing slash and SVG camelCase attrs', () => {
    const vnode = html`
      <div>
        <input type="text" value="abc" readonly>
        <br>
        <hr>
        <img src="/logo.png" alt="Logo">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" /></svg>
      </div>
    `;
    assert.equal(
      renderToString(vnode),
      '<div><input type="text" value="abc" readonly><br><hr><img src="/logo.png" alt="Logo"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle></svg></div>',
    );
  });

  it('preserves inline spaces, <pre> whitespace, and literal < in text', () => {
    assert.equal(renderToString(html`<span>${'A'} ${'B'}</span>`), '<span>A B</span>');
    assert.equal(renderToString(html`<p><a>One</a> <a>Two</a></p>`), '<p><a>One</a> <a>Two</a></p>');
    assert.equal(renderToString(html`<p>1 < 2 and 3 > 1</p>`), '<p>1 &lt; 2 and 3 &gt; 1</p>');
    assert.equal(renderToString(html`<pre>  line 1\n  line 2</pre>`), '<pre>  line 1\n  line 2</pre>');
    assert.equal(renderToString(html`<PRE>  line 1\n  line 2</PRE>`), '<PRE>  line 1\n  line 2</PRE>');
    assert.equal(renderToString(html`<textarea>line 1\nline 2</textarea>`), '<textarea>line 1\nline 2</textarea>');
    assert.equal(html``, null);
  });
});
