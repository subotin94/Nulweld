import { Component } from '@nulweld/web';
import { Link } from '@nulweld/router';

// Cached reduced-motion media query keyed to the active window.matchMedia function
// so high-frequency 240Hz-1000Hz pointer/scroll handlers never allocate MediaQueryLists.
let cachedMatchMediaFn: typeof window.matchMedia | null = null;
let cachedReducedMotionMql: MediaQueryList | null = null;
let cachedReducedMotionValue = false;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  if (cachedMatchMediaFn !== window.matchMedia) {
    cachedMatchMediaFn = window.matchMedia;
    cachedReducedMotionMql = window.matchMedia('(prefers-reduced-motion: reduce)');
    cachedReducedMotionValue = Boolean(cachedReducedMotionMql?.matches);
    if (cachedReducedMotionMql && typeof cachedReducedMotionMql.addEventListener === 'function') {
      const mql = cachedReducedMotionMql;
      mql.addEventListener('change', (ev: MediaQueryListEvent) => {
        if (cachedReducedMotionMql === mql) {
          cachedReducedMotionValue = Boolean(ev.matches);
        }
      });
    }
  }
  return cachedReducedMotionMql ? Boolean(cachedReducedMotionMql.matches) : cachedReducedMotionValue;
}

// Shared passive scroll/resize dispatcher for all pending <Reveal> instances.
// Reads all bounding rects in a single rAF batch before applying class writes (zero layout thrashing)
// and detaches window listeners automatically once all sections are revealed.
interface PendingRevealEntry {
  check: (vh: number) => boolean;
  reveal: () => void;
}

const pendingReveals = new Set<PendingRevealEntry>();
let revealScrollWin: Window | null = null;
let revealFlushRafId: number | null = null;

function flushPendingReveals(): void {
  revealFlushRafId = null;
  if (pendingReveals.size === 0 || typeof window === 'undefined') return;
  const vh = window.innerHeight || 900;
  // Read phase: measure all pending elements before mutating any classes
  const toReveal: PendingRevealEntry[] = [];
  for (const entry of pendingReveals) {
    if (entry.check(vh)) {
      toReveal.push(entry);
    }
  }
  // Write phase: mutate classes after reads finish
  for (let i = 0; i < toReveal.length; i++) {
    toReveal[i].reveal();
  }
}

function onSharedRevealViewportChange(): void {
  if (pendingReveals.size === 0) return;
  if (typeof requestAnimationFrame === 'function') {
    if (revealFlushRafId === null) {
      revealFlushRafId = requestAnimationFrame(flushPendingReveals);
    }
  } else {
    flushPendingReveals();
  }
}

function attachSharedRevealListeners(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  if (revealScrollWin === window) return;
  if (revealScrollWin && typeof revealScrollWin.removeEventListener === 'function') {
    revealScrollWin.removeEventListener('scroll', onSharedRevealViewportChange);
    revealScrollWin.removeEventListener('resize', onSharedRevealViewportChange);
  }
  revealScrollWin = window;
  window.addEventListener('scroll', onSharedRevealViewportChange, { passive: true });
  window.addEventListener('resize', onSharedRevealViewportChange, { passive: true });
}

function detachSharedRevealListenersIfEmpty(): void {
  if (pendingReveals.size > 0) return;
  if (revealFlushRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(revealFlushRafId);
    revealFlushRafId = null;
  }
  if (revealScrollWin && typeof revealScrollWin.removeEventListener === 'function') {
    revealScrollWin.removeEventListener('scroll', onSharedRevealViewportChange);
    revealScrollWin.removeEventListener('resize', onSharedRevealViewportChange);
  }
  revealScrollWin = null;
}

function registerPendingReveal(entry: PendingRevealEntry): void {
  pendingReveals.add(entry);
  attachSharedRevealListeners();
}

function unregisterPendingReveal(entry: PendingRevealEntry): void {
  pendingReveals.delete(entry);
  detachSharedRevealListenersIfEmpty();
}

// Shared passive scroll/resize invalidator for active SpotlightCard hover rect caches.
const activeRectInvalidators = new Set<() => void>();
let spotlightWin: Window | null = null;

function onSpotlightViewportChange(): void {
  for (const invalidate of activeRectInvalidators) {
    invalidate();
  }
}

function registerRectInvalidator(fn: () => void): void {
  activeRectInvalidators.add(fn);
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  if (spotlightWin === window) return;
  if (spotlightWin && typeof spotlightWin.removeEventListener === 'function') {
    spotlightWin.removeEventListener('scroll', onSpotlightViewportChange);
    spotlightWin.removeEventListener('resize', onSpotlightViewportChange);
  }
  spotlightWin = window;
  window.addEventListener('scroll', onSpotlightViewportChange, { passive: true });
  window.addEventListener('resize', onSpotlightViewportChange, { passive: true });
}

function unregisterRectInvalidator(fn: () => void): void {
  activeRectInvalidators.delete(fn);
  if (activeRectInvalidators.size === 0 && spotlightWin) {
    if (typeof spotlightWin.removeEventListener === 'function') {
      spotlightWin.removeEventListener('scroll', onSpotlightViewportChange);
      spotlightWin.removeEventListener('resize', onSpotlightViewportChange);
    }
    spotlightWin = null;
  }
}

export interface RevealProps {
  readonly class?: string;
  readonly delayMs?: number;
  readonly as?: 'div' | 'section';
  readonly children?: any;
}

/**
 * Progressive-enhancement GPU scroll-reveal container.
 * Renders at full opacity in SSR and above the fold (zero LCP delay, zero hydration mismatch);
 * below-the-fold blocks toggle compositor-only classes directly on the DOM node with ZERO VDOM
 * subtree re-diffing during scroll.
 */
@Component()
export class Reveal extends Component<RevealProps> {
  private elRef: { current: HTMLElement | null } = { current: null };
  private observer: IntersectionObserver | null = null;
  private pendingEntry: PendingRevealEntry | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private revealed: boolean = false;
  private phase: 'idle' | 'pending' | 'visible' = 'idle';

  private setPhase(next: 'idle' | 'pending' | 'visible') {
    if (this.phase === next) return;
    this.phase = next;
    const el = this.elRef.current;
    if (!el || !el.classList) return;
    el.classList.toggle('nw-reveal--pending', next === 'pending');
    el.classList.toggle('nw-reveal--visible', next === 'visible');
  }

  private detachWatchers() {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.pendingEntry) {
      unregisterPendingReveal(this.pendingEntry);
      this.pendingEntry = null;
    }
  }

  afterViewInit() {
    const el = this.elRef.current;
    if (
      !el ||
      typeof window === 'undefined' ||
      typeof IntersectionObserver === 'undefined' ||
      prefersReducedMotion()
    ) {
      return;
    }

    const isAboveRevealFold = (ratio: number, vhOverride?: number) => {
      const node = this.elRef.current;
      if (!node || typeof node.getBoundingClientRect !== 'function') return true;
      const rect = node.getBoundingClientRect();
      const vh = vhOverride ?? (window.innerHeight || 900);
      return rect.top <= vh * ratio;
    };

    // Only skip entrance animation for elements already well inside the initial viewport
    // so below-the-fold sections reliably animate as the user scrolls to them.
    if (isAboveRevealFold(0.82)) {
      return;
    }

    this.setPhase('pending');
    const revealNow = () => {
      if (this.revealed) return;
      this.revealed = true;
      this.detachWatchers();
      const delay = this.props.delayMs ?? 0;
      if (delay > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.setPhase('visible');
        }, delay);
      } else {
        this.setPhase('visible');
      }
    };

    this.observer = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting || isAboveRevealFold(0.9)) {
            revealNow();
            break;
          }
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.02 },
    );
    this.observer.observe(el);

    this.pendingEntry = {
      check: (vh) => isAboveRevealFold(0.9, vh),
      reveal: revealNow,
    };
    registerPendingReveal(this.pendingEntry);
  }

  onDestroy() {
    this.revealed = true;
    this.detachWatchers();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  render() {
    const extra = this.props.class || '';
    const stateCls =
      this.phase === 'pending'
        ? 'nw-reveal nw-reveal--pending'
        : this.phase === 'visible'
          ? 'nw-reveal nw-reveal--visible'
          : 'nw-reveal';
    const merged = [stateCls, extra].filter(Boolean).join(' ');

    if (this.props.as === 'section') {
      return (
        <section ref={this.elRef} class={merged}>
          {this.props.children}
        </section>
      );
    }
    return (
      <div ref={this.elRef} class={merged}>
        {this.props.children}
      </div>
    );
  }
}

export interface SpotlightCardProps {
  readonly class?: string;
  readonly to?: string;
  readonly children?: any;
}

/**
 * Tactile precision card with GPU-composited `#5BA3E6` cursor sheen (`transform: translate3d`).
 * Zero per-event layout reads (rect cached per hover session and invalidated on scroll/resize),
 * zero repaints, 100% token-pure across Dark and Light modes.
 */
@Component()
export class SpotlightCard extends Component<SpotlightCardProps> {
  private hostRef: { current: HTMLElement | null } = { current: null };
  private glowRef: { current: HTMLElement | null } = { current: null };
  private rafId: number | null = null;
  private lastClientX = 0;
  private lastClientY = 0;
  private cachedRect: { left: number; top: number } | null = null;
  private invalidateListening = false;

  private invalidateRect = () => {
    this.cachedRect = null;
  };

  private detachRectInvalidator() {
    if (this.invalidateListening) {
      this.invalidateListening = false;
      unregisterRectInvalidator(this.invalidateRect);
    }
    this.cachedRect = null;
  }

  private cancelPendingFrame() {
    if (this.rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId);
      }
      this.rafId = null;
    }
  }

  onDestroy() {
    this.cancelPendingFrame();
    this.detachRectInvalidator();
  }

  private applyGlow = () => {
    this.rafId = null;
    const host = this.hostRef.current;
    const g = this.glowRef.current;
    if (!host || !g) return;
    if (!this.cachedRect) {
      if (typeof host.getBoundingClientRect !== 'function') return;
      const rect = host.getBoundingClientRect();
      this.cachedRect = { left: rect.left, top: rect.top };
      if (!this.invalidateListening) {
        this.invalidateListening = true;
        registerRectInvalidator(this.invalidateRect);
      }
    }
    const x = this.lastClientX - this.cachedRect.left;
    const y = this.lastClientY - this.cachedRect.top;
    g.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0) translate(-50%, -50%)`;
    g.style.opacity = '1';
  };

  private handlePointerMove = (ev: PointerEvent) => {
    if (!this.hostRef.current || !this.glowRef.current || prefersReducedMotion()) return;
    this.lastClientX = ev.clientX;
    this.lastClientY = ev.clientY;

    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(this.applyGlow);
    } else {
      this.applyGlow();
    }
  };

  private handlePointerLeave = () => {
    this.cancelPendingFrame();
    this.detachRectInvalidator();
    const glow = this.glowRef.current;
    if (glow) {
      glow.style.opacity = '0';
    }
  };

  render() {
    const merged = ['nw-spotlight-card', this.props.class || ''].filter(Boolean).join(' ');
    const inner = (
      <>
        <span ref={this.glowRef} class="nw-spotlight-glow" aria-hidden="true" />
        <div class="nw-spotlight-inner">{this.props.children}</div>
      </>
    );

    if (this.props.to) {
      return (
        <Link
          to={this.props.to}
          class={merged}
          ref={this.hostRef}
          onPointerMove={this.handlePointerMove}
          onPointerLeave={this.handlePointerLeave}
        >
          {inner}
        </Link>
      );
    }

    return (
      <div
        ref={this.hostRef}
        class={merged}
        onPointerMove={this.handlePointerMove}
        onPointerLeave={this.handlePointerLeave}
      >
        {inner}
      </div>
    );
  }
}

/**
 * Hairline scroll-linked reading progress indicator pinned beneath the sticky navbar.
 * Driven 100% on the GPU compositor via CSS Scroll-Driven Animations (`animation-timeline: scroll()`)
 * with zero main-thread scroll JS when supported, falling back to cached-dimension rAF otherwise.
 */
@Component()
export class ReadingProgressBar extends Component {
  private fillRef: { current: HTMLElement | null } = { current: null };
  private rafId: number | null = null;
  private removeListeners: (() => void) | null = null;

  afterViewInit() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    // Modern browsers drive `.nw-reading-progress-fill` natively on the GPU compositor thread at 240Hz+.
    if (
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('animation-timeline: scroll()')
    ) {
      return;
    }

    let cachedMaxScroll = 1;
    const measure = () => {
      const docEl = document.documentElement;
      cachedMaxScroll = Math.max(1, (docEl?.scrollHeight || 0) - (window.innerHeight || 0));
    };

    const update = () => {
      this.rafId = null;
      const el = this.fillRef.current;
      if (!el) return;
      const ratio = Math.max(0, Math.min(1, (window.scrollY || 0) / cachedMaxScroll));
      el.style.transform = `scaleX(${ratio.toFixed(4)})`;
    };

    const onScroll = () => {
      if (this.rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        this.rafId = requestAnimationFrame(update);
      } else {
        update();
      }
    };

    const onResize = () => {
      measure();
      onScroll();
    };

    measure();
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function' && document.documentElement) {
      ro = new ResizeObserver(onResize);
      ro.observe(document.documentElement);
    }

    this.removeListeners = () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      if (ro) {
        ro.disconnect();
        ro = null;
      }
    };
  }

  onDestroy() {
    if (this.removeListeners) {
      this.removeListeners();
      this.removeListeners = null;
    }
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  render() {
    return (
      <div class="nw-reading-progress" aria-hidden="true">
        <div ref={this.fillRef} class="nw-reading-progress-fill" />
      </div>
    );
  }
}
