// @ts-check
/**
 * @nulweld/ui — RcTree (`<rc-tree>`).
 * 1:1 Resolve Components hierarchical tree view with WAI-ARIA roving tabindex,
 * single/multiple selection, optional checkboxes, custom node rendering, and keyboard navigation.
 * Zero external dependencies; browser-safe.
 */

import { h, useState, useRef } from '../../core/index.js';
import { cx, unwrap, isSignalLike, collectElements } from './shared.js';
import { RcIcon } from './icon.js';
import { RcButton } from './button.js';
import { RcCheckbox } from './checkbox.js';

/**
 * Flatten currently visible tree nodes in visual order for keyboard navigation.
 * @param {readonly any[]} nodes
 * @param {Set<string>} expandedSet
 * @param {number} depth
 * @param {string | null} parentId
 * @param {Array<{ node: any, depth: number, parentId: string | null, hasChildren: boolean, expanded: boolean, disabled: boolean }>} out
 */
function flattenVisible(nodes, expandedSet, depth, parentId, out) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const id = String(node.id);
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
      flattenVisible(node.children, expandedSet, depth + 1, id, out);
    }
  }
}

/**
 * 1:1 Resolve `<rc-tree>` hierarchical data view.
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
export function RcTree(props = {}) {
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
  } = props;

  const treeRef = useRef(/** @type {any} */ (null));
  const resolvedNodes = Array.isArray(unwrap(nodes)) ? unwrap(nodes) : [];
  const indent = Number.isFinite(Number(indentPx)) ? Math.max(0, Number(indentPx)) : 20;

  // Expanded state
  const isExpandedControlled =
    expandedIds !== undefined &&
    (isSignalLike(expandedIds) || typeof onExpandedChange === 'function' || typeof onToggle === 'function');
  const [internalExpanded, setInternalExpanded] = useState(() => {
    const init = expandedIds !== undefined ? unwrap(expandedIds) : defaultExpandedIds;
    return Array.isArray(init) ? init.map(String) : [];
  });
  const currentExpanded = isExpandedControlled
    ? (Array.isArray(unwrap(expandedIds)) ? unwrap(expandedIds).map(String) : [])
    : internalExpanded;
  const expandedSet = new Set(currentExpanded);

  // Selected state
  const isSelectedControlled =
    selectedIds !== undefined && (isSignalLike(selectedIds) || typeof onSelect === 'function');
  const [internalSelected, setInternalSelected] = useState(() => {
    const init = selectedIds !== undefined ? unwrap(selectedIds) : defaultSelectedIds;
    return Array.isArray(init) ? init.map(String) : [];
  });
  const currentSelected = isSelectedControlled
    ? (Array.isArray(unwrap(selectedIds)) ? unwrap(selectedIds).map(String) : [])
    : internalSelected;
  const selectedSet = new Set(currentSelected);

  // Checked state
  const isCheckedControlled =
    checkedIds !== undefined && (isSignalLike(checkedIds) || typeof onCheck === 'function');
  const [internalChecked, setInternalChecked] = useState(() => {
    const init = checkedIds !== undefined ? unwrap(checkedIds) : defaultCheckedIds;
    return Array.isArray(init) ? init.map(String) : [];
  });
  const currentChecked = isCheckedControlled
    ? (Array.isArray(unwrap(checkedIds)) ? unwrap(checkedIds).map(String) : [])
    : internalChecked;
  const checkedSet = new Set(currentChecked);

  // Build visible flat list
  /** @type {Array<{ node: any, depth: number, parentId: string | null, hasChildren: boolean, expanded: boolean, disabled: boolean }>} */
  const visibleEntries = [];
  flattenVisible(resolvedNodes, expandedSet, 0, null, visibleEntries);

  const firstEnabledVisibleId =
    visibleEntries.find((e) => !e.disabled && selectedSet.has(String(e.node.id)))?.node.id ??
    visibleEntries.find((e) => !e.disabled)?.node.id ??
    null;

  const [focusedId, setFocusedId] = useState(
    /** @type {string | null} */ (firstEnabledVisibleId !== null ? String(firstEnabledVisibleId) : null),
  );

  // Keep active roving tabstop valid whenever visible tree changes
  const activeFocusId =
    focusedId !== null && visibleEntries.some((e) => String(e.node.id) === focusedId && !e.disabled)
      ? focusedId
      : firstEnabledVisibleId !== null
        ? String(firstEnabledVisibleId)
        : null;

  /** @param {string} targetId */
  function focusNodeRow(targetId) {
    setFocusedId(targetId);
    const root = treeRef.current;
    if (!root) return;
    const row = collectElements(root, (el) => el.getAttribute('data-tree-node-id') === targetId)[0];
    if (row && typeof row.focus === 'function') {
      row.focus();
    }
  }

  /** @param {any} node */
  function toggleExpand(node) {
    if (!node || node.disabled) return;
    const id = String(node.id);
    const nextExpanded = !expandedSet.has(id);
    const nextIds = nextExpanded
      ? [...currentExpanded, id]
      : currentExpanded.filter((x) => x !== id);
    if (!isExpandedControlled) {
      setInternalExpanded(nextIds);
    }
    if (typeof onToggle === 'function') onToggle(id, nextExpanded, node);
    if (typeof onExpandedChange === 'function') onExpandedChange(nextIds);
  }

  /** @param {any} node */
  function selectNode(node) {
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
      setInternalSelected(nextIds);
    }
    if (typeof onSelect === 'function') onSelect(node, nextIds);
  }

  /** @param {any} node */
  function toggleCheck(node) {
    if (!node || node.disabled) return;
    const id = String(node.id);
    const nextIds = checkedSet.has(id)
      ? currentChecked.filter((x) => x !== id)
      : [...currentChecked, id];
    if (!isCheckedControlled) {
      setInternalChecked(nextIds);
    }
    if (typeof onCheck === 'function') onCheck(nextIds, node);
  }

  /**
   * @param {any} e
   * @param {any} node
   */
  function handleRowKeyDown(e, node) {
    if (node.disabled) return;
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
        const firstChild = (node.children || []).find((/** @type {any} */ c) => c && !c.disabled);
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
        let ancestorId = entry.parentId;
        while (ancestorId !== null) {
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
  }

  /**
   * Recursively render a tree node and its expanded children.
   * @param {any} node
   * @param {number} depth
   */
  function renderTreeNode(node, depth) {
    const id = String(node.id);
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
        class: 'rc-tree-node',
        role: 'treeitem',
        'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : undefined,
        'aria-selected': selectionMode !== 'none' ? (isSelected ? 'true' : 'false') : undefined,
        'aria-checked': checkable ? (isChecked ? 'true' : 'false') : undefined,
        'aria-disabled': isDisabled ? 'true' : undefined,
        'aria-level': depth + 1,
        tabindex: isDisabled ? undefined : isFocused ? 0 : -1,
        onFocus: (/** @type {any} */ e) => {
          if (e && e.target !== e.currentTarget) return;
          if (!isDisabled) setFocusedId(id);
        },
        onKeyDown: (/** @type {any} */ e) => handleRowKeyDown(e, node),
      },
      h(
        'div',
        {
          class: cx(
            'rc-tree-node-row',
            isSelected && 'rc-tree-node-selected',
            isDisabled && 'rc-tree-node-disabled',
          ),
          style: { paddingLeft: `${depth * indent + 4}px` },
          onClick: () => {
            if (isDisabled) return;
            setFocusedId(id);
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
              RcButton,
              {
                variant: 'ghost',
                status: 'secondary',
                size: 'sm',
                iconOnly: true,
                class: 'rc-tree-expand-btn',
                tabindex: -1,
                disabled: isDisabled,
                'aria-label': isExpanded ? 'Collapse' : 'Expand',
                onClick: (/** @type {any} */ e) => {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                  toggleExpand(node);
                },
              },
              h(RcIcon, {
                name: 'chevron-down',
                size: '16px',
                class: cx('rc-tree-chevron', isExpanded && 'rc-tree-chevron-open'),
              }),
            )
          : h('span', { class: 'rc-tree-node-leaf-spacer', 'aria-hidden': 'true' }),
        checkable
          ? h(RcCheckbox, {
              size: 'sm',
              checked: isChecked,
              disabled: isDisabled,
              tabindex: -1,
              'aria-label': typeof node.label === 'string' ? node.label : `Check ${id}`,
              onClick: (/** @type {any} */ e) => {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
              },
              onChange: () => toggleCheck(node),
            })
          : null,
        node.icon ? h(RcIcon, { name: node.icon, size: '16px' }) : null,
        h(
          'span',
          { class: 'rc-tree-node-label' },
          typeof renderNode === 'function'
            ? renderNode(node, { depth, expanded: isExpanded, selected: isSelected, hasChildren })
            : node.label,
        ),
      ),
      isExpanded
        ? h(
            'div',
            { class: 'rc-tree-node-children', role: 'group' },
            ...node.children.map((/** @type {any} */ child) => renderTreeNode(child, depth + 1)),
          )
        : null,
    );
  }

  return h(
    'rc-tree',
    {
      ...rest,
      ref: treeRef,
      role: 'tree',
      'aria-label': rest['aria-label'] ?? ariaLabel,
      'aria-multiselectable': selectionMode === 'multiple' ? 'true' : undefined,
      class: cx('rc-tree', cls, className),
    },
    ...resolvedNodes.map((node) => renderTreeNode(node, 0)),
  );
}
