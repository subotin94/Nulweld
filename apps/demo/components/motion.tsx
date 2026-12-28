import { Component, Signal } from '@nulweld/web';
import { Link } from '@nulweld/router';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
 * below-the-fold blocks animate smoothly via IntersectionObserver when entering the viewport.
 */
@Component()
export class Reveal extends Component<RevealProps> {
  private elRef: { current: HTMLElement | null } = { current: null };
  private observer: IntersectionObserver | null = null;
  private removeListeners: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private revealed: boolean = false;

  @Signal() phase: 'idle' | 'pending' | 'visible' = 'idle';

  private detachWatchers() {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.removeListeners) {
      this.removeListeners();
      this.removeListeners = null;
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

    const isAboveRevealFold = (ratio: number) => {
      const node = this.elRef.current;
      if (!node || typeof node.getBoundingClientRect !== 'function') return true;
      const rect = node.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      return rect.top <= vh * ratio;
    };

    // Only skip entrance animation for elements already well inside the initial viewport
    // so below-the-fold sections reliably animate as the user scrolls to them.
    if (isAboveRevealFold(0.82)) {
      return;
    }

    this.phase = 'pending';
    const revealNow = () => {
      if (this.revealed) return;
      this.revealed = true;
      this.detachWatchers();
      const delay = this.props.delayMs ?? 0;
      if (delay > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.phase = 'visible';
        }, delay);
      } else {
        this.phase = 'visible';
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
      { rootMargin: '0px 0px -10% 0px', threshold: 0.04 },
    );
    this.observer.observe(el);

    if (typeof window.addEventListener === 'function') {
      const onViewportChange = () => {
        if (isAboveRevealFold(0.9)) {
          revealNow();
        }
      };
      window.addEventListener('scroll', onViewportChange, { passive: true });
      window.addEventListener('resize', onViewportChange, { passive: true });
      this.removeListeners = () => {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('scroll', onViewportChange);
          window.removeEventListener('resize', onViewportChange);
        }
      };
    }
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
 * Zero repaints, zero undefined CSS custom properties, 100% token-pure across Dark and Light modes.
 */
@Component()
export class SpotlightCard extends Component<SpotlightCardProps> {
  private hostRef: { current: HTMLElement | null } = { current: null };
  private glowRef: { current: HTMLElement | null } = { current: null };
  private rafId: number | null = null;
  private nextX = 0;
  private nextY = 0;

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
  }

  private applyGlow = () => {
    this.rafId = null;
    const g = this.glowRef.current;
    if (g) {
      g.style.transform = `translate3d(${Math.round(this.nextX)}px, ${Math.round(this.nextY)}px, 0) translate(-50%, -50%)`;
      g.style.opacity = '1';
    }
  };

  private handlePointerMove = (ev: PointerEvent) => {
    const host = this.hostRef.current;
    const glow = this.glowRef.current;
    if (!host || !glow || prefersReducedMotion()) return;
    if (typeof host.getBoundingClientRect !== 'function') return;
    const rect = host.getBoundingClientRect();
    this.nextX = ev.clientX - rect.left;
    this.nextY = ev.clientY - rect.top;

    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(this.applyGlow);
    } else {
      this.applyGlow();
    }
  };

  private handlePointerLeave = () => {
    this.cancelPendingFrame();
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
 */
@Component()
export class ReadingProgressBar extends Component {
  private fillRef: { current: HTMLElement | null } = { current: null };
  private rafId: number | null = null;
  private removeListeners: (() => void) | null = null;

  afterViewInit() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const update = () => {
      this.rafId = null;
      const el = this.fillRef.current;
      if (!el) return;
      const docEl = document.documentElement;
      const maxScroll = Math.max(1, (docEl.scrollHeight || 0) - (window.innerHeight || 0));
      const ratio = Math.max(0, Math.min(1, (window.scrollY || 0) / maxScroll));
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
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    this.removeListeners = () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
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
