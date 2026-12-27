// @ts-check
/**
 * `RcTabs` & `RcTab` (`<rc-tabs>`, `<rc-tab>`).
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap, isSignalLike, toChildren, createUiId } from './shared.js';
import { RcIcon } from './icon.js';

/**
 * Declarative tab child for `<RcTabs>` (optional alternative to `tabs` prop array).
 *
 * @param {{
 *   id?: string,
 *   label: any,
 *   disabled?: boolean,
 *   status?: 'basic' | 'primary' | 'success' | 'warning' | 'danger' | 'info',
 *   icon?: string,
 *   children?: any
 * }} props
 */
export function RcTab(props = {}) {
  return h('rc-tab', { class: 'rc-tabs-panel rc-tabs-panel-active', role: 'tabpanel' }, ...toChildren(props.children));
}

/**
 * 1:1 Resolve `<rc-tabs>` supporting both `tabs` array prop and `<RcTab>` children.
 * Calls `onChange(id)`.
 *
 * @param {{
 *   id?: string,
 *   tabs?: Array<{ id: string, label: any, content: any, disabled?: boolean, status?: string, icon?: string }>,
 *   activeId?: string,
 *   size?: 'sm' | 'md' | 'lg',
 *   onChange?: (id: string) => void,
 *   children?: any,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class RcTabs extends Component {
  /** @type {{ current: any }} */
  tablistRef = { current: null };
  generatedScope = createUiId('rc-tabs');
  internalId = signal('');

  /** @param {any} props */
  _collectTabs(props) {
    const rawTabs = unwrap(props.tabs);
    /** @type {Array<{ id: string, label: any, content: any, disabled?: boolean, status?: string, icon?: string }>} */
    const resolvedTabs = [];
    if (Array.isArray(rawTabs)) {
      for (let i = 0; i < rawTabs.length; i++) {
        const t = rawTabs[i];
        if (t && typeof t === 'object') {
          resolvedTabs.push({
            id: t.id !== undefined ? String(t.id) : String(i),
            label: t.label,
            content: t.content,
            disabled: Boolean(t.disabled),
            status: t.status || 'basic',
            icon: t.icon,
          });
        }
      }
    }
    for (const child of toChildren(props.children)) {
      if (child && typeof child === 'object' && child.type === RcTab) {
        const p = child.props || {};
        resolvedTabs.push({
          id: p.id !== undefined ? String(p.id) : String(resolvedTabs.length),
          label: p.label ?? '',
          content: p.children ?? child.children,
          disabled: Boolean(p.disabled),
          status: p.status || 'basic',
          icon: p.icon,
        });
      }
    }
    return resolvedTabs;
  }

  onInit() {
    const props = this.props || {};
    const resolvedTabs = this._collectTabs(props);
    const resolvedActiveProp = unwrap(props.activeId);
    const validActiveProp =
      resolvedActiveProp !== undefined &&
      resolvedTabs.some((t) => t.id === resolvedActiveProp && !t.disabled)
        ? resolvedActiveProp
        : undefined;
    const firstEnabledId = resolvedTabs.find((t) => !t.disabled)?.id ?? resolvedTabs[0]?.id ?? '';
    this.internalId.value = validActiveProp ?? firstEnabledId;
  }

  render() {
    const props = this.props || {};
    const {
      id,
      tabs,
      activeId,
      size = 'md',
      onChange,
      children,
      class: cls,
      className,
      ...rest
    } = props;

    const scopeId = id ? String(id) : this.generatedScope;
    const resolvedTabs = this._collectTabs(props);
    const resolvedActiveProp = unwrap(activeId);
    const firstEnabledId = resolvedTabs.find((t) => !t.disabled)?.id ?? resolvedTabs[0]?.id ?? '';

    const isControlled =
      resolvedActiveProp !== undefined && (typeof onChange === 'function' || isSignalLike(activeId));
    const currentId = isControlled ? resolvedActiveProp : this.internalId.value || firstEnabledId;
    const activeTab =
      resolvedTabs.find((t) => t.id === currentId && !t.disabled) ??
      resolvedTabs.find((t) => !t.disabled) ??
      resolvedTabs[0] ??
      null;

    /** @param {string} nextId */
    const selectTab = (nextId) => {
      if (!isControlled) this.internalId.value = nextId;
      if (typeof onChange === 'function') onChange(nextId);
    };

    /**
     * @param {any} event
     * @param {number} index
     */
    const handleKeyDown = (event, index) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const enabled = resolvedTabs.map((t, i) => ({ tab: t, i })).filter((x) => !x.tab.disabled);
      if (enabled.length === 0) return;
      const pos = enabled.findIndex((x) => x.i === index);
      if (pos < 0) return;

      let nextPos = pos;
      if (event.key === 'ArrowRight') nextPos = (pos + 1) % enabled.length;
      else if (event.key === 'ArrowLeft') nextPos = (pos - 1 + enabled.length) % enabled.length;
      else if (event.key === 'Home') nextPos = 0;
      else if (event.key === 'End') nextPos = enabled.length - 1;
      else return;

      event.preventDefault();
      const nextTabId = enabled[nextPos].tab.id;
      selectTab(nextTabId);

      const navEl = this.tablistRef.current;
      if (navEl && navEl.childNodes) {
        const targetDomId = `${scopeId}-tab-${nextTabId}`;
        const targetBtn = Array.from(navEl.childNodes).find(
          (n) => n && typeof n.getAttribute === 'function' && n.getAttribute('id') === targetDomId,
        );
        if (targetBtn && typeof targetBtn.focus === 'function') {
          targetBtn.focus();
        }
      }
    };

    const activeContent = activeTab
      ? typeof activeTab.content === 'function'
        ? activeTab.content()
        : activeTab.content
      : null;

    return h(
      'rc-tabs',
      { ...rest, id, class: cx(cls, className) },
      h(
        'div',
        { class: cx('rc-tabs', `rc-tabs-${size}`) },
        h(
          'div',
          { ref: this.tablistRef, class: 'rc-tabs-nav', role: 'tablist' },
          ...resolvedTabs.map((tab, index) => {
            const isActive = activeTab ? tab.id === activeTab.id : false;
            const tabDomId = `${scopeId}-tab-${tab.id}`;
            const panelDomId = `${scopeId}-tabpanel-${tab.id}`;
            return h(
              'button',
              {
                key: tab.id,
                id: tabDomId,
                type: 'button',
                role: 'tab',
                'aria-selected': isActive ? 'true' : 'false',
                'aria-controls': isActive ? panelDomId : undefined,
                tabindex: isActive && !tab.disabled ? 0 : -1,
                disabled: Boolean(tab.disabled),
                class: cx(
                  'rc-tabs-tab',
                  isActive && 'rc-tabs-tab-active',
                  tab.disabled && 'rc-tabs-tab-disabled',
                  tab.status && tab.status !== 'basic' && `rc-tabs-tab-${tab.status}`,
                ),
                onClick: () => !tab.disabled && selectTab(tab.id),
                onKeyDown: (/** @type {any} */ e) => handleKeyDown(e, index),
              },
              tab.icon ? h(RcIcon, { name: tab.icon, class: 'rc-tabs-tab-icon', size: '16px' }) : null,
              h('span', { class: 'rc-tabs-tab-label' }, tab.label),
            );
          }),
        ),
        h(
          'div',
          { class: 'rc-tabs-panels' },
          activeTab
            ? h(
                'div',
                {
                  key: activeTab.id,
                  id: `${scopeId}-tabpanel-${activeTab.id}`,
                  role: 'tabpanel',
                  'aria-labelledby': `${scopeId}-tab-${activeTab.id}`,
                  class: 'rc-tabs-panel rc-tabs-panel-active',
                },
                activeContent,
              )
            : null,
        ),
      ),
    );
  }
}
