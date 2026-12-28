// @ts-check
/**
 * @nulweld/components — NcTree (`<nc-tree>`).
 * Nulweld Components hierarchical tree view with WAI-ARIA roving tabindex,
 * single/multiple selection, optional checkboxes, custom node rendering, and keyboard navigation.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal } from '../../core/index.js';
import { cx, unwrap, isSignalLike, collectElements } from './shared.js';
import { NcIcon } from './icon.js';
import { NcButton } from './button.js';
import { NcCheckbox } from './checkbox.js';

const INTERACTIVE_TREE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);

/**
 * Build a deterministic structural signature for a non-signal ID array prop so parent
 * re-renders passing fresh inline array literals with identical contents do not clobber
 * uncontrolled internal tree state.
 * @param {unknown} raw
 * @returns {string}
 */
function buildIdListSignature(raw) {
  return JSON.stringify(Array.isArray(raw) ? raw.map(String) : []);
}

/**
 * Returns true when `target` (or an ancestor before `boundary`) is an interactive HTML element
 * whose keyboard interactions must not be hijacked by treeitem row navigation.
 * @param {any} target
 * @param {any} boundary
 * @returns {boolean}
 */
function isInteractiveTreeDescendant(target, boundary) {
  let node = target;
  while (node && node !== boundary) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
    if (INTERACTIVE_TREE_TAGS.has(tag)) return true;
    if (tag === 'A' && typeof node.hasAttribute === 'function' && node.hasAttribute('href')) {
      return true;
    }
    if (typeof node.getAttribute === 'function') {
      const ce = node.getAttribute('contenteditable');
      if (ce === 'true' || ce === '') return true;
    } else if (node.isContentEditable) {
      return true;
    }
    node = node.parentNode;
  }
  return false;
}

/**
 * Flatten currently visible tree nodes in visual order for keyboard navigation.
 * Guards against null/non-object entries and cyclic node graphs via ancestor tracking.
 * @param {readonly any[]} nodes
 * @param {Set<string>} expandedSet
 * @param {number} depth
 * @param {string | null} parentId
 * @param {Array<{ node: any, depth: number, parentId: string | null, hasChildren: boolean, expanded: boolean, disabled: boolean }>} out
 * @param {Set<any>} [ancestors]
 */
function flattenVisible(nodes, expandedSet, depth, parentId, out, ancestors = new Set()) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const id = String(node.id);
    if (ancestors.has(node) || ancestors.has(id)) continue;
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const expanded = hasChildren && expandedSet.has(id);
    out.push({
      node,
      depth,
      parentId,
      hasChildren,
      expanded,
      disabled: Boolean(node.disabled),
    });
    if (expanded) {
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(node);
      nextAncestors.add(id);
      flattenVisible(node.children, expandedSet, depth + 1, id, out, nextAncestors);
    }
  }
}

/**
 * Nulweld `<nc-tree>` hierarchical data view.
 *
 * @param {{
 *   nodes?: ReadonlyArray<{ id: string, label: any, icon?: string, disabled?: boolean, children?: ReadonlyArray<any>, data?: any }> | { value: any, peek: () => any },
 *   expandedIds?: ReadonlyArray<string> | { value: ReadonlyArray<string>, peek: () => ReadonlyArray<string> },
 *   defaultExpandedIds?: ReadonlyArray<string>,
 *   selectedIds?: ReadonlyArray<string> | { value: ReadonlyArray<string>, peek: () => ReadonlyArray<string> },
 *   defaultSelectedIds?: ReadonlyArray<string>,
 *   selectionMode?: 'single' | 'multiple' | 'none',
 *   checkable?: boolean,
 *   checkedIds?: ReadonlyArray<string> | { value: ReadonlyArray<string>, peek: () => ReadonlyArray<string> },
 *   defaultCheckedIds?: ReadonlyArray<string>,
 *   expandOnClick?: boolean,
 *   indentPx?: number,
 *   ariaLabel?: string,
 *   renderNode?: (node: any, ctx: { depth: number, expanded: boolean, selected: boolean, hasChildren: boolean }) => any,
 *   onToggle?: (id: string, expanded: boolean, node: any) => void,
 *   onExpandedChange?: (ids: string[]) => void,
 *   onSelect?: (node: any, selectedIds: string[]) => void,
 *   onCheck?: (checkedIds: string[], node: any) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcTree extends Component {
  /** @type {{ current: any }} */
  treeRef = { current: null };
  internalExpanded = signal(/** @type {string[]} */ ([]));
  internalSelected = signal(/** @type {string[]} */ ([]));
  internalChecked = signal(/** @type {string[]} */ ([]));
  focusedId = signal(/** @type {string | null} */ (null));
  /** @type {string | null} */
  _lastExpandedSig = null;
  /** @type {string | null} */
  _lastSelectedSig = null;
  /** @type {string | null} */
  _lastCheckedSig = null;

  onInit() {
    const props = this.props || {};
    if (props.expandedIds !== undefined && !isSignalLike(props.expandedIds)) {
      this._lastExpandedSig = buildIdListSignature(props.expandedIds);
    }
    if (props.selectedIds !== undefined && !isSignalLike(props.selectedIds)) {
      this._lastSelectedSig = buildIdListSignature(props.selectedIds);
    }
    if (props.checkedIds !== undefined && !isSignalLike(props.checkedIds)) {
      this._lastCheckedSig = buildIdListSignature(props.checkedIds);
    }
    const expInit = props.expandedIds !== undefined ? unwrap(props.expandedIds) : (props.defaultExpandedIds ?? []);
    const selInit = props.selectedIds !== undefined ? unwrap(props.selectedIds) : (props.defaultSelectedIds ?? []);
    const chkInit = props.checkedIds !== undefined ? unwrap(props.checkedIds) : (props.defaultCheckedIds ?? []);
    const expandedArr = Array.isArray(expInit) ? expInit.map(String) : [];
    const selectedArr = Array.isArray(selInit) ? selInit.map(String) : [];
    const checkedArr = Array.isArray(chkInit) ? chkInit.map(String) : [];
    this.internalExpanded.value = expandedArr;
    this.internalSelected.value = selectedArr;
    this.internalChecked.value = checkedArr;

    const resolvedNodes = Array.isArray(unwrap(props.nodes ?? [])) ? unwrap(props.nodes ?? []) : [];
    /** @type {Array<{ node: any, depth: number, parentId: string | null, hasChildren: boolean, expanded: boolean, disabled: boolean }>} */
    const visible = [];
    flattenVisible(resolvedNodes, new Set(expandedArr), 0, null, visible);
    const selectedSet = new Set(selectedArr);
    const firstId =
      visible.find((e) => !e.disabled && selectedSet.has(String(e.node.id)))?.node.id ??
      visible.find((e) => !e.disabled)?.node.id ??
      null;
    this.focusedId.value = firstId !== null ? String(firstId) : null;
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (!changes) return;
    if (changes.expandedIds) {
      const next = changes.expandedIds.currentValue;
      if (next === undefined || isSignalLike(next)) {
        this._lastExpandedSig = null;
      } else {
        const nextSig = buildIdListSignature(next);
        if (nextSig !== this._lastExpandedSig) {
          this._lastExpandedSig = nextSig;
          this.internalExpanded.value = Array.isArray(next) ? next.map(String) : [];
        }
      }
    }
    if (changes.selectedIds) {
      const next = changes.selectedIds.currentValue;
      if (next === undefined || isSignalLike(next)) {
        this._lastSelectedSig = null;
      } else {
        const nextSig = buildIdListSignature(next);
        if (nextSig !== this._lastSelectedSig) {
          this._lastSelectedSig = nextSig;
          this.internalSelected.value = Array.isArray(next) ? next.map(String) : [];
        }
      }
    }
    if (changes.checkedIds) {
      const next = changes.checkedIds.currentValue;
      if (next === undefined || isSignalLike(next)) {
        this._lastCheckedSig = null;
      } else {
        const nextSig = buildIdListSignature(next);
        if (nextSig !== this._lastCheckedSig) {
          this._lastCheckedSig = nextSig;
          this.internalChecked.value = Array.isArray(next) ? next.map(String) : [];
        }
      }
    }
  }

  render() {
    const {
      nodes = [],
      expandedIds,
      defaultExpandedIds = [],
      selectedIds,
      defaultSelectedIds = [],
      selectionMode = 'single',
      checkable = false,
      checkedIds,
      defaultCheckedIds = [],
      expandOnClick = false,
      indentPx = 20,
      ariaLabel = 'Tree',
      renderNode,
      onToggle,
      onExpandedChange,
      onSelect,
      onCheck,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const resolvedNodes = Array.isArray(unwrap(nodes)) ? unwrap(nodes) : [];
    const indent = Number.isFinite(Number(indentPx)) ? Math.max(0, Number(indentPx)) : 20;

    // Expanded state
    const isExpandedControlled =
      expandedIds !== undefined &&
      (isSignalLike(expandedIds) || typeof onExpandedChange === 'function' || typeof onToggle === 'function');
    const currentExpanded = isExpandedControlled
      ? (Array.isArray(unwrap(expandedIds)) ? unwrap(expandedIds).map(String) : [])
      : this.internalExpanded.value;
    const expandedSet = new Set(currentExpanded);

    // Selected state
    const isSelectedControlled =
      selectedIds !== undefined && (isSignalLike(selectedIds) || typeof onSelect === 'function');
    const currentSelected = isSelectedControlled
      ? (Array.isArray(unwrap(selectedIds)) ? unwrap(selectedIds).map(String) : [])
      : this.internalSelected.value;
    const selectedSet = new Set(currentSelected);

    // Checked state
    const isCheckedControlled =
      checkedIds !== undefined && (isSignalLike(checkedIds) || typeof onCheck === 'function');
    const currentChecked = isCheckedControlled
      ? (Array.isArray(unwrap(checkedIds)) ? unwrap(checkedIds).map(String) : [])
      : this.internalChecked.value;
    const checkedSet = new Set(currentChecked);

    // Build visible flat list
    /** @type {Array<{ node: any, depth: number, parentId: string | null, hasChildren: boolean, expanded: boolean, disabled: boolean }>} */
    const visibleEntries = [];
    flattenVisible(resolvedNodes, expandedSet, 0, null, visibleEntries);

    const firstEnabledVisibleId =
      visibleEntries.find((e) => !e.disabled && selectedSet.has(String(e.node.id)))?.node.id ??
      visibleEntries.find((e) => !e.disabled)?.node.id ??
      null;

    const focusedId = this.focusedId.value;
    const activeFocusId =
      focusedId !== null && visibleEntries.some((e) => String(e.node.id) === focusedId && !e.disabled)
        ? focusedId
        : firstEnabledVisibleId !== null
          ? String(firstEnabledVisibleId)
          : null;

    /** @param {string} targetId */
    const focusNodeRow = (targetId) => {
      this.focusedId.value = targetId;
      const root = this.treeRef.current;
      if (!root) return;
      const row = collectElements(root, (el) => el.getAttribute('data-tree-node-id') === targetId)[0];
      if (row && typeof row.focus === 'function') {
        row.focus();
      }
    };

    /** @param {any} node */
    const toggleExpand = (node) => {
      if (!node || node.disabled) return;
      const id = String(node.id);
      const nextExpanded = !expandedSet.has(id);
      const nextIds = nextExpanded
        ? [...currentExpanded, id]
        : currentExpanded.filter((x) => x !== id);
      if (!isExpandedControlled) {
        this.internalExpanded.value = nextIds;
      }
      if (typeof onToggle === 'function') onToggle(id, nextExpanded, node);
      if (typeof onExpandedChange === 'function') onExpandedChange(nextIds);
    };

    /** @param {any} node */
    const selectNode = (node) => {
      if (!node || node.disabled || selectionMode === 'none') return;
      const id = String(node.id);
      /** @type {string[]} */
      let nextIds;
      if (selectionMode === 'multiple') {
        nextIds = selectedSet.has(id)
          ? currentSelected.filter((x) => x !== id)
          : [...currentSelected, id];
      } else {
        nextIds = [id];
      }
      if (!isSelectedControlled) {
        this.internalSelected.value = nextIds;
      }
      if (typeof onSelect === 'function') onSelect(node, nextIds);
    };

    /** @param {any} node */
    const toggleCheck = (node) => {
      if (!node || node.disabled) return;
      const id = String(node.id);
      const nextIds = checkedSet.has(id)
        ? currentChecked.filter((x) => x !== id)
        : [...currentChecked, id];
      if (!isCheckedControlled) {
        this.internalChecked.value = nextIds;
      }
      if (typeof onCheck === 'function') onCheck(nextIds, node);
    };

    /**
     * @param {any} e
     * @param {any} node
     */
    const handleRowKeyDown = (e, node) => {
      if (node.disabled) return;
      if (
        e?.currentTarget &&
        e.target !== e.currentTarget &&
        isInteractiveTreeDescendant(e.target, e.currentTarget)
      ) {
        return;
      }
      const id = String(node.id);
      const enabledEntries = visibleEntries.filter((x) => !x.disabled);
      const pos = enabledEntries.findIndex((x) => String(x.node.id) === id);
      const entry = pos >= 0 ? enabledEntries[pos] : null;
      const key = e.key;

      if (key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (pos >= 0 && pos + 1 < enabledEntries.length) {
          focusNodeRow(String(enabledEntries[pos + 1].node.id));
        }
        return;
      }
      if (key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (pos > 0) {
          focusNodeRow(String(enabledEntries[pos - 1].node.id));
        }
        return;
      }
      if (key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        if (!entry || !entry.hasChildren) return;
        if (!entry.expanded) {
          toggleExpand(node);
        } else {
          const firstChild = (node.children || []).find((/** @type {any} */ c) => c && typeof c === 'object' && !c.disabled);
          if (firstChild) {
            focusNodeRow(String(firstChild.id));
          }
        }
        return;
      }
      if (key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        if (!entry) return;
        if (entry.hasChildren && entry.expanded) {
          toggleExpand(node);
        } else if (entry.parentId !== null) {
          const visited = new Set([id]);
          let ancestorId = entry.parentId;
          while (ancestorId !== null && !visited.has(ancestorId)) {
            visited.add(ancestorId);
            const parentEntry = visibleEntries.find((x) => String(x.node.id) === ancestorId);
            if (!parentEntry) break;
            if (!parentEntry.disabled) {
              focusNodeRow(ancestorId);
              break;
            }
            ancestorId = parentEntry.parentId;
          }
        }
        return;
      }
      if (key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        if (enabledEntries.length > 0) {
          focusNodeRow(String(enabledEntries[0].node.id));
        }
        return;
      }
      if (key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        if (enabledEntries.length > 0) {
          focusNodeRow(String(enabledEntries[enabledEntries.length - 1].node.id));
        }
        return;
      }
      if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
        e.preventDefault();
        e.stopPropagation();
        if (checkable && (key === ' ' || key === 'Spacebar' || selectionMode === 'none')) {
          toggleCheck(node);
        } else if (selectionMode !== 'none') {
          selectNode(node);
        } else if (entry?.hasChildren) {
          toggleExpand(node);
        }
      }
    };

    /**
     * Recursively render a tree node and its expanded children.
     * @param {any} node
     * @param {number} depth
     * @param {Set<any>} [ancestors]
     */
    const renderTreeNode = (node, depth, ancestors = new Set()) => {
      if (!node || typeof node !== 'object') return null;
      const id = String(node.id);
      if (ancestors.has(node) || ancestors.has(id)) return null;
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(node);
      nextAncestors.add(id);
      const hasChildren = Array.isArray(node.children) && node.children.length > 0;
      const isExpanded = hasChildren && expandedSet.has(id);
      const isSelected = selectionMode !== 'none' && selectedSet.has(id);
      const isChecked = checkable && checkedSet.has(id);
      const isDisabled = Boolean(node.disabled);
      const isFocused = !isDisabled && activeFocusId === id;

      return h(
        'div',
        {
          key: id,
          'data-tree-node-id': id,
          class: 'nc-tree-node',
          role: 'treeitem',
          'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : undefined,
          'aria-selected': selectionMode !== 'none' ? (isSelected ? 'true' : 'false') : undefined,
          'aria-checked': checkable ? (isChecked ? 'true' : 'false') : undefined,
          'aria-disabled': isDisabled ? 'true' : undefined,
          'aria-level': depth + 1,
          tabindex: isDisabled ? undefined : isFocused ? 0 : -1,
          onFocus: (/** @type {any} */ e) => {
            if (e && e.target !== e.currentTarget) return;
            if (!isDisabled) this.focusedId.value = id;
          },
          onKeyDown: (/** @type {any} */ e) => handleRowKeyDown(e, node),
        },
        h(
          'div',
          {
            class: cx(
              'nc-tree-node-row',
              isSelected && 'nc-tree-node-selected',
              isDisabled && 'nc-tree-node-disabled',
            ),
            style: { paddingLeft: `${depth * indent + 4}px` },
            onClick: () => {
              if (isDisabled) return;
              this.focusedId.value = id;
              if (selectionMode !== 'none') {
                selectNode(node);
              }
              if (expandOnClick && hasChildren) {
                toggleExpand(node);
              }
            },
          },
          hasChildren
            ? h(
                NcButton,
                {
                  variant: 'ghost',
                  status: 'secondary',
                  size: 'sm',
                  iconOnly: true,
                  class: 'nc-tree-expand-btn',
                  tabindex: -1,
                  disabled: isDisabled,
                  'aria-label': isExpanded ? 'Collapse' : 'Expand',
                  onClick: (/** @type {any} */ e) => {
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                    toggleExpand(node);
                  },
                },
                h(NcIcon, {
                  name: 'chevron-down',
                  size: '16px',
                  class: cx('nc-tree-chevron', isExpanded && 'nc-tree-chevron-open'),
                }),
              )
            : h('span', { class: 'nc-tree-node-leaf-spacer', 'aria-hidden': 'true' }),
          checkable
            ? h(NcCheckbox, {
                size: 'sm',
                checked: isChecked,
                disabled: isDisabled,
                tabindex: -1,
                'aria-hidden': 'true',
                onClick: (/** @type {any} */ e) => {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                },
                onChange: () => toggleCheck(node),
              })
            : null,
          node.icon ? h(NcIcon, { name: node.icon, size: '16px' }) : null,
          h(
            'span',
            { class: 'nc-tree-node-label' },
            typeof renderNode === 'function'
              ? renderNode(node, { depth, expanded: isExpanded, selected: isSelected, hasChildren })
              : node.label,
          ),
        ),
        isExpanded
          ? h(
              'div',
              { class: 'nc-tree-node-children', role: 'group' },
              ...node.children.map((/** @type {any} */ child) => renderTreeNode(child, depth + 1, nextAncestors)),
            )
          : null,
      );
    };

    return h(
      'nc-tree',
      {
        ...rest,
        ref: this.treeRef,
        role: 'tree',
        'aria-label': rest['aria-label'] ?? ariaLabel,
        'aria-multiselectable': selectionMode === 'multiple' ? 'true' : undefined,
        class: cx('nc-tree', cls, className),
      },
      ...resolvedNodes.map((node) => renderTreeNode(node, 0, new Set())),
    );
  }
}
