---
trigger: glob
globs: "**/apps/**/*.tsx, **/apps/**/*.ts, **/apps/**/*.scss, **/packages/core/**, **/packages/components/**"
description: "Nulweld frontend API ergonomics, class/decorator conventions, styling token discipline, and SSR/hydration invariants."
---

# Nulweld Frontend API, Reactivity & Styling Rules

## 1. Idiomatic API Ergonomics
- **Class + Decorator-first** for application components and services (`@Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject`, `@Prop`, `class-validator` DTOs).
- **Never introduce React-style `use*` prefixes** (such as `useSignal`, `useComputed`, `useEffect`, `useInject`). Use either `@Signal` / `@Computed` / `@Effect` decorators or plain primitives (`signal()`, `computed()`, `effect()`, `inject()`, `onInit()`, `onChanges()`, `afterViewInit()`, `afterViewChecked()`, `onDestroy()`, `onMount()`, `onCleanup()`).
- Browser apps (`apps/demo/`, `apps/erp-web/`) must use **`.tsx`** and **`.scss`** by default—not raw `.js`/`.css` hacks.
- Browser-only packages and apps (`packages/core`, `router`, `i18n`, `http`, `components`, `styles` runtime, `apps/demo`, `apps/erp-web`, `packages/*/client/`) must **never** import `node:*` built-ins or `@nulweld/server`/`@nulweld/orm`.

## 2. Styling & UI Discipline
- Style UI strictly with **`@nulweld/styles`** classes and CSS custom properties (`var(--...)`) defined in `packages/styles/tokens.css` so Light (`.nc-theme-default`) and Dark (`.nc-theme-dark`) themes stay 1:1.
- **Never hardcode ad-hoc colors or duplicate component stylesheets** in `packages/components/` or `apps/`. Reuse **Nulweld Components** tokens and classes (the only intentional brand hex is Nulweld blue `#5BA3E6` for brand marks/accents where tokenized).
- Every interactive `@nulweld/components` component must support:
  - Controlled and uncontrolled state cleanly (without clobbering mid-keystroke user input).
  - Deterministic SSR-safe IDs via `createId()` (never `Math.random()` or module-global counters that diverge across SSR requests).
  - Keyboard navigation, ARIA attributes, `FieldContext` wiring for form controls, and cycle/null guards for recursive structures (e.g., trees).

## 3. Reactivity, Lifecycle & SSR/Hydration Safety
- Never allow synchronous signal/state writes inside `onInit()` / `onChanges()` / `commitEffects` to bypass commit batching (`beginCommitBatch()` / `endCommitBatch()`).
- Always roll back partial mounts, signal subscriptions, `onInit()` cleanups, portals, and adopted stylesheets when a render, hydration, or effect throws (even without an `<ErrorBoundary>`).
- Keep `canReuse()` keyed properly so changing `key` on a single child unmounts and remounts cleanly; never clobber shared `ref`s during node replacement.
- In `packages/core/ssr.js`, preserve WHATWG HTML5 foreign-content namespace state (`'html' | 'svg' | 'math'`) and exact HTML integration points (`svg`: `foreignobject`/`desc`/`title`; `math`: `mi`/`mo`/`mn`/`ms`/`mtext` and `annotation-xml` only when `encoding` is `text/html` or `application/xhtml+xml`). Never emit unescaped raw text inside foreign content.
- Never use `innerHTML` or `dangerouslySetInnerHTML` for user text; reject unsafe URL schemes (`javascript:`, `vbscript:`, non-raster `data:`) and unsafe CSS functions (`url(`, `image-set(`, `image(`, `src(`) after single-pass string coercion.
