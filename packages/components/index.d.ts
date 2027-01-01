import { Component } from '../core/index.js';
import type {
  Signal,
  ReadonlySignal,
  VNode,
  VNodeChild,
  ResolvePlugin,
  InjectionToken,
} from '../core/index.js';

export type NcStatus = 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info';
export type NcAlertStatus = 'info' | 'success' | 'warning' | 'danger';
export type NcSize = 'sm' | 'md' | 'lg';
export type NcDialogSize = 'sm' | 'md' | 'lg' | 'xl';

export interface NcBaseProps {
  key?: string | number | null;
  class?: string;
  className?: string;
  style?: string | Record<string, string | number | null | undefined>;
}

// ---------------------------------------------------------------------------
// Services & Plugin
// ---------------------------------------------------------------------------

export interface NcThemeService {
  theme: Signal<string>;
  setTheme(name: string): void;
  toggleTheme(): void;
}

export interface NcDialogOpenOptions {
  title?: string;
  content?:
    | VNodeChild
    | ((ctx: { close: (result?: unknown) => void }) => VNodeChild);
  footer?:
    | VNodeChild
    | ((ctx: { close: (result?: unknown) => void }) => VNodeChild);
  size?: NcDialogSize;
  onClose?: (result?: unknown) => void;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
}

export interface NcDialogConfirmOptions {
  title?: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  status?: NcStatus;
  size?: NcDialogSize;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
}

export interface NcDialogRef {
  id: string;
  close(result?: unknown): void;
}

export interface NcDialogEntry {
  id: string;
  title: string;
  content: unknown;
  footer: unknown;
  size: NcDialogSize;
  closeOnBackdrop: boolean;
  closeOnEscape: boolean;
  close(result?: unknown): void;
}

export interface NcDialogService {
  open(options?: NcDialogOpenOptions): NcDialogRef;
  confirm(options?: NcDialogConfirmOptions): Promise<boolean>;
  closeAll(): void;
  dialogs: Signal<NcDialogEntry[]>;
}

export interface NcToastShowOptions {
  message: string;
  title?: string;
  status?: NcAlertStatus;
  durationMs?: number;
}

export interface NcToastEntry {
  id: string;
  message: string;
  title: string;
  status: NcAlertStatus;
  durationMs: number;
  createdAt: number;
}

export interface NcToastService {
  show(options: string | NcToastShowOptions): string;
  dismiss(id: string): void;
  pause(id: string): void;
  resume(id: string): void;
  clear(): void;
  toasts: Signal<NcToastEntry[]>;
}

export interface NulweldComponentsOptions {
  theme?: string;
  stylesHref?: string | null;
}

/** @deprecated Use `NulweldComponentsOptions` instead. */
export type NulweldUIOptions = NulweldComponentsOptions;

export declare const THEME_TOKEN: InjectionToken<NcThemeService>;
export declare const DIALOG_TOKEN: InjectionToken<NcDialogService>;
export declare const TOAST_TOKEN: InjectionToken<NcToastService>;

export declare function applyThemeClass(themeName: string): void;
export declare function createThemeService(
  initialTheme?: string,
  options?: { applyDom?: boolean },
): NcThemeService;
export declare function createDialogService(): NcDialogService;
export declare function createToastService(): NcToastService;

export declare function nulweldComponents(
  options?: NulweldComponentsOptions,
): ResolvePlugin<NulweldComponentsOptions>;

/** @deprecated Use `nulweldComponents()` instead. */
export declare const nulweldUI: typeof nulweldComponents;

// ---------------------------------------------------------------------------
// Basic Components (basic-components.js)
// ---------------------------------------------------------------------------

export interface NcLayoutProps extends NcBaseProps {
  title?: VNodeChild;
  sidebar?: VNodeChild;
  navbar?: VNodeChild;
  navbarColor?: 'default' | 'primary';
  sidebarOpen?: boolean | ReadonlySignal<boolean>;
  embedded?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export interface NcNavbarProps extends NcBaseProps {
  color?: 'default' | 'primary';
  position?: 'static' | 'sticky' | 'fixed';
  children?: any;
  [key: string]: any;
}

export interface NcNavbarBrandProps extends NcBaseProps {
  as?: 'a' | 'div' | 'span';
  href?: string;
  children?: any;
  [key: string]: any;
}

export interface NcNavbarSlotProps extends NcBaseProps {
  children?: any;
  [key: string]: any;
}

export interface NcButtonProps extends NcBaseProps {
  variant?: 'filled' | 'outline' | 'ghost';
  status?: NcStatus;
  size?: NcSize;
  loading?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  iconOnly?: boolean;
  type?: 'button' | 'submit' | 'reset';
  as?: 'button' | 'a';
  href?: string;
  onClick?: (event: MouseEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface NcBadgeProps extends NcBaseProps {
  status?: 'default' | NcStatus | ReadonlySignal<'default' | NcStatus>;
  variant?: 'filled' | 'outline';
  size?: 'sm' | 'md';
  children?: any;
  [key: string]: any;
}

export interface NcCardProps extends NcBaseProps {
  title?: VNodeChild;
  subtitle?: VNodeChild;
  headerActions?: VNodeChild;
  footer?: VNodeChild;
  status?: 'primary' | 'success' | 'warning' | 'danger' | 'info';
  padding?: boolean;
  bordered?: boolean;
  shadow?: boolean;
  size?: NcSize;
  children?: any;
  [key: string]: any;
}

export interface NcAlertProps extends NcBaseProps {
  status?: NcAlertStatus;
  variant?: 'subtle' | 'filled' | 'outline';
  title?: VNodeChild;
  role?: string;
  closable?: boolean;
  dismissible?: boolean;
  dismissAriaLabel?: string;
  action?: VNodeChild;
  actionIcon?: string;
  onClose?: () => void;
  onDismiss?: () => void;
  onAction?: () => void;
  children?: any;
  [key: string]: any;
}

export interface NcChipProps extends NcBaseProps {
  status?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  size?: 'sm' | 'md';
  icon?: string;
  closeable?: boolean;
  selected?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  onClick?: (event: MouseEvent | KeyboardEvent) => void;
  onClose?: (event: MouseEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface NcSpinnerProps extends NcBaseProps {
  size?: NcSize;
  status?: 'primary' | 'info' | 'success' | 'warning' | 'danger' | 'basic';
  label?: string | ReadonlySignal<string>;
  message?: VNodeChild | ReadonlySignal<VNodeChild>;
  children?: any;
  [key: string]: any;
}

export interface NcProgressBarProps extends NcBaseProps {
  value?: number | ReadonlySignal<number>;
  status?: 'primary' | 'info' | 'success' | 'warning' | 'danger';
  variant?: 'linear' | 'circular';
  size?: NcSize;
  showValue?: boolean;
  indeterminate?: boolean | ReadonlySignal<boolean>;
  striped?: boolean;
  label?: VNodeChild | ReadonlySignal<VNodeChild>;
  children?: any;
  [key: string]: any;
}

export interface NcIconProps extends NcBaseProps {
  name: string | ReadonlySignal<string>;
  status?: 'basic' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info' | ReadonlySignal<string>;
  size?: 'sm' | 'md' | 'lg' | string | number | ReadonlySignal<string | number>;
  [key: string]: any;
}

export interface NcTooltipProps extends NcBaseProps {
  text: VNodeChild | ReadonlySignal<VNodeChild>;
  position?: 'top' | 'bottom' | 'left' | 'right';
  disabled?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export declare const NC_ICON_NAMES: readonly string[];
export declare function getProductionProgressStatus(
  value: number,
): 'danger' | 'warning' | 'primary' | 'success';

export declare function NcLayout(props?: NcLayoutProps): VNode;
export declare function NcNavbar(props?: NcNavbarProps): VNode;
export declare function NcNavbarBrand(props?: NcNavbarBrandProps): VNode;
export declare function NcNavbarSpacer(props?: NcNavbarSlotProps): VNode;
export declare function NcNavbarActions(props?: NcNavbarSlotProps): VNode;
export declare function NcNavbarRow(props?: NcNavbarSlotProps): VNode;
export declare function NcButton(props?: NcButtonProps): VNode;
export declare function NcBadge(props?: NcBadgeProps): VNode;
export declare function NcCard(props?: NcCardProps): VNode;
export declare class NcAlert extends Component<NcAlertProps> {
  constructor(props?: NcAlertProps);
}
export declare function NcChip(props?: NcChipProps): VNode;
export declare function NcSpinner(props?: NcSpinnerProps): VNode;
export declare function NcProgressBar(props?: NcProgressBarProps): VNode;
export declare function NcIcon(props: NcIconProps): VNode;
export declare class NcTooltip extends Component<NcTooltipProps> {
  constructor(props: NcTooltipProps);
}

// ---------------------------------------------------------------------------
// Form, Navigation, Data & Overlay Components (form-data-components.js)
// ---------------------------------------------------------------------------

export interface NcFieldProps extends NcBaseProps {
  label?: VNodeChild;
  forId?: string;
  hint?: VNodeChild;
  error?: VNodeChild;
  successHint?: VNodeChild;
  warningHint?: VNodeChild;
  required?: boolean;
  children?: any;
  [key: string]: any;
}

export interface NcInputProps extends NcBaseProps {
  id?: string;
  name?: string;
  type?: string;
  multiline?: boolean;
  rows?: number;
  value?: string | number | ReadonlySignal<string | number>;
  placeholder?: string;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: NcSize;
  disabled?: boolean | ReadonlySignal<boolean>;
  readonly?: boolean;
  required?: boolean;
  onInput?: (event: Event) => void;
  onChange?: (event: Event) => void;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface NcSelectOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  iconClass?: string;
}

export interface NcSelectProps extends NcBaseProps {
  id?: string;
  name?: string;
  value?:
    | string
    | number
    | ReadonlyArray<string | number>
    | ReadonlySignal<string | number | ReadonlyArray<string | number>>;
  options?: readonly NcSelectOption[] | ReadonlySignal<readonly NcSelectOption[]>;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  multiple?: boolean;
  loading?: boolean | ReadonlySignal<boolean>;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: NcSize;
  disabled?: boolean | ReadonlySignal<boolean>;
  required?: boolean;
  onChange?: (value: any, event?: Event) => void;
  onSearch?: (query: string) => void;
  onClick?: (event: MouseEvent) => void;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface NcOptionProps extends NcBaseProps {
  value: string | number;
  label?: string;
  disabled?: boolean;
  iconClass?: string;
  children?: any;
}

export interface NcCheckboxProps extends NcBaseProps {
  checked?: boolean | ReadonlySignal<boolean>;
  defaultChecked?: boolean;
  indeterminate?: boolean | ReadonlySignal<boolean>;
  label?: VNodeChild;
  labelPosition?: 'right' | 'left';
  disabled?: boolean | ReadonlySignal<boolean>;
  required?: boolean;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: NcSize;
  id?: string;
  name?: string;
  ariaLabel?: string;
  onChange?: (checked: boolean, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface NcToggleProps extends NcBaseProps {
  checked?: boolean | ReadonlySignal<boolean>;
  label?: VNodeChild;
  labelPosition?: 'right' | 'left';
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: NcSize;
  id?: string;
  name?: string;
  onChange?: (checked: boolean, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface NcRadioOption {
  value: string | number;
  label: VNodeChild;
  disabled?: boolean;
}

export interface NcRadioGroupProps extends NcBaseProps {
  name?: string;
  value?: string | number | ReadonlySignal<string | number>;
  options?: readonly NcRadioOption[] | ReadonlySignal<readonly NcRadioOption[]>;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: 'sm' | 'md';
  onChange?: (value: string | number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface NcRadioButtonProps extends NcBaseProps {
  value?: string | number;
  checked?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: 'sm' | 'md';
  label?: VNodeChild;
  onChange?: (value: string | number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface NcSliderProps extends NcBaseProps {
  id?: string;
  name?: string;
  value?: number | ReadonlySignal<number>;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: NcSize;
  showValue?: boolean;
  showTicks?: boolean;
  unit?: string;
  status?: 'default' | 'primary' | 'success' | 'warning' | 'danger';
  onChange?: (value: number, event: Event) => void;
  onInput?: (value: number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface NcTabItem {
  id: string;
  label: VNodeChild;
  content: VNodeChild | (() => VNodeChild);
  disabled?: boolean;
  status?: 'basic' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  icon?: string;
}

export interface NcTabsProps extends NcBaseProps {
  id?: string;
  tabs?: readonly NcTabItem[] | ReadonlySignal<readonly NcTabItem[]>;
  activeId?: string | ReadonlySignal<string>;
  size?: NcSize;
  onChange?: (id: string) => void;
  children?: any;
  [key: string]: any;
}

export interface NcTabProps extends NcBaseProps {
  id?: string;
  label: VNodeChild;
  disabled?: boolean;
  status?: 'basic' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  icon?: string;
  children?: any;
}

export interface NcAccordionItemData {
  id?: string;
  title?: VNodeChild;
  content: VNodeChild | (() => VNodeChild);
  expanded?: boolean;
  disabled?: boolean;
}

export interface NcAccordionProps extends NcBaseProps {
  id?: string;
  items?: readonly NcAccordionItemData[] | ReadonlySignal<readonly NcAccordionItemData[]>;
  multiple?: boolean;
  variant?: 'default' | 'filled';
  children?: any;
  [key: string]: any;
}

export interface NcAccordionItemProps extends NcBaseProps {
  id?: string;
  title?: VNodeChild;
  expanded?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  onExpandedChange?: (expanded: boolean) => void;
  children?: any;
  [key: string]: any;
}

export interface NcTableColumn<T = Record<string, any>> {
  key: string;
  label: VNodeChild;
  sortable?: boolean;
  align?: 'left' | 'center' | 'right';
  render?: (row: T, index: number) => VNodeChild;
}

export interface NcTableProps<T = Record<string, any>> extends NcBaseProps {
  columns?: readonly NcTableColumn<T>[] | ReadonlySignal<readonly NcTableColumn<T>[]>;
  rows?: readonly T[] | ReadonlySignal<readonly T[]>;
  rowKey?: string | ((row: T, index: number) => string | number);
  sortKey?: string | ReadonlySignal<string>;
  sortDir?: 'asc' | 'desc' | ReadonlySignal<'asc' | 'desc'>;
  onSort?: (key: string, dir: 'asc' | 'desc') => void;
  emptyText?: VNodeChild;
  stickyHeader?: boolean | ReadonlySignal<boolean>;
  maxHeight?: number | string | ReadonlySignal<number | string | undefined>;
  onRowClick?: (row: T) => void;
  children?: any;
  [key: string]: any;
}

export interface NcPageEvent {
  pageIndex: number;
  pageSize: number;
  previousPageIndex: number;
  length: number;
}

export interface NcPaginatorProps extends NcBaseProps {
  length?: number | ReadonlySignal<number>;
  pageSize?: number | ReadonlySignal<number>;
  pageIndex?: number | ReadonlySignal<number>;
  pageSizeOptions?: readonly number[];
  showFirstLast?: boolean;
  maxPageButtons?: number;
  navigationAriaLabel?: string;
  rowsPerPageLabel?: string;
  rowsPerPageAriaLabel?: string;
  firstPageAriaLabel?: string;
  previousPageAriaLabel?: string;
  nextPageAriaLabel?: string;
  lastPageAriaLabel?: string;
  pageAriaLabelFn?: (page: number) => string;
  rangeLabelFn?: (start: number, end: number, length: number) => string;
  onPageChange?: (event: NcPageEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface NcDialogHostProps {
  key?: string | number | null;
  service?: NcDialogService;
}

export interface NcToastHostProps {
  key?: string | number | null;
  position?:
    | 'top-right'
    | 'top-left'
    | 'top-center'
    | 'bottom-right'
    | 'bottom-left'
    | 'bottom-center';
  service?: NcToastService;
}

export interface NcMenuItemData {
  label?: VNodeChild;
  icon?: string | VNodeChild;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: (event: MouseEvent) => void;
}

export interface NcMenuProps extends NcBaseProps {
  trigger: VNodeChild;
  items?: readonly NcMenuItemData[] | ReadonlySignal<readonly NcMenuItemData[]>;
  align?: 'start' | 'end';
  minWidth?: number | string;
  disabled?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export interface NcMenuItemProps extends NcBaseProps {
  danger?: boolean;
  disabled?: boolean | ReadonlySignal<boolean>;
  icon?: string | VNodeChild;
  onClick?: (event: MouseEvent) => void;
  children?: any;
  [key: string]: any;
}

export declare function buildPages(
  currentIndex: number,
  pageCount: number,
  max?: number,
): Array<number | '...'>;

export declare class NcField extends Component<NcFieldProps> {
  constructor(props?: NcFieldProps);
}
export declare class NcInput extends Component<NcInputProps> {
  constructor(props?: NcInputProps);
}
export declare class NcSelect extends Component<NcSelectProps> {
  constructor(props?: NcSelectProps);
}
export declare function NcOption(props: NcOptionProps): VNode | null;
export declare class NcCheckbox extends Component<NcCheckboxProps> {
  constructor(props?: NcCheckboxProps);
}
export declare function NcToggle(props?: NcToggleProps): VNode;
export declare class NcRadioGroup extends Component<NcRadioGroupProps> {
  constructor(props?: NcRadioGroupProps);
}
export declare class NcRadioButton extends Component<NcRadioButtonProps> {
  constructor(props?: NcRadioButtonProps);
}
export declare class NcSlider extends Component<NcSliderProps> {
  constructor(props?: NcSliderProps);
}
export declare class NcTabs extends Component<NcTabsProps> {
  constructor(props?: NcTabsProps);
}
export declare function NcTab(props: NcTabProps): VNode | null;
export declare class NcAccordion extends Component<NcAccordionProps> {
  constructor(props?: NcAccordionProps);
}
export declare class NcAccordionItem extends Component<NcAccordionItemProps> {
  constructor(props?: NcAccordionItemProps);
}
export declare function NcTable<T = Record<string, any>>(props?: NcTableProps<T>): VNode;
export declare function NcPaginator(props?: NcPaginatorProps): VNode;
export declare function NcDialogHost(props?: NcDialogHostProps): VNode | null;
export declare function NcToastHost(props?: NcToastHostProps): VNode | null;
export declare class NcMenu extends Component<NcMenuProps> {
  constructor(props: NcMenuProps);
}
export declare function NcMenuItem(props?: NcMenuItemProps): VNode;
export declare function NcMenuSeparator(props?: NcBaseProps): VNode;

// ---------------------------------------------------------------------------
// Advanced Form & High-Volume Data Components (30/30 @nulweld/styles Parity)
// ---------------------------------------------------------------------------

export interface NcAutocompleteOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  icon?: string;
  description?: string;
}

export interface NcAutocompleteProps extends NcBaseProps {
  id?: string;
  name?: string;
  value?: string | ReadonlySignal<string>;
  defaultValue?: string;
  options?:
    | readonly (string | NcAutocompleteOption)[]
    | ReadonlySignal<readonly (string | NcAutocompleteOption)[]>;
  placeholder?: string;
  size?: NcSize;
  status?: 'default' | 'success' | 'warning' | 'danger';
  disabled?: boolean | ReadonlySignal<boolean>;
  readonly?: boolean;
  required?: boolean;
  loading?: boolean | ReadonlySignal<boolean>;
  loadingText?: string;
  emptyText?: VNodeChild;
  clearable?: boolean;
  clearAriaLabel?: string;
  openOnFocus?: boolean;
  minChars?: number;
  debounceMs?: number;
  filterFn?: ((option: NcAutocompleteOption, query: string) => boolean) | null;
  renderOption?: (
    option: NcAutocompleteOption,
    ctx: { active: boolean; selected: boolean },
  ) => VNodeChild;
  onInput?: (query: string, event: Event) => void;
  onChange?: (value: string, option?: NcAutocompleteOption) => void;
  onSelect?: (option: NcAutocompleteOption) => void;
  onSearch?: (query: string) => void;
  onClear?: () => void;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  [key: string]: any;
}

export interface NcDatepickerProps extends NcBaseProps {
  id?: string;
  name?: string;
  value?: Date | string | null | ReadonlySignal<Date | string | null>;
  defaultValue?: Date | string | null;
  mode?: 'date' | 'datetime' | 'time';
  min?: Date | string | ReadonlySignal<Date | string | undefined>;
  max?: Date | string | ReadonlySignal<Date | string | undefined>;
  disabledDate?: (date: Date) => boolean;
  minuteStep?: number;
  firstDayOfWeek?: 0 | 1;
  locale?: string;
  format?: (date: Date) => string;
  placeholder?: string;
  size?: NcSize;
  status?: 'default' | 'success' | 'warning' | 'danger';
  disabled?: boolean | ReadonlySignal<boolean>;
  required?: boolean;
  editable?: boolean;
  clearable?: boolean;
  showToday?: boolean;
  showFooter?: boolean;
  clearAriaLabel?: string;
  panelAriaLabel?: string;
  onChange?: (value: string | null, date: Date | null) => void;
  [key: string]: any;
}

export interface NcUploadFile {
  id: string;
  name: string;
  size: number;
  type?: string;
  file?: File;
  error?: string;
}

export interface NcFileUploadProps extends NcBaseProps {
  files?: readonly NcUploadFile[] | ReadonlySignal<readonly NcUploadFile[]>;
  accept?: string;
  multiple?: boolean;
  maxFileSize?: number;
  maxFiles?: number;
  disabled?: boolean | ReadonlySignal<boolean>;
  error?: boolean | string | ReadonlySignal<boolean | string>;
  title?: VNodeChild;
  browseLabel?: string;
  hint?: VNodeChild;
  removeAriaLabel?: (file: NcUploadFile) => string;
  validateFile?: (file: File) => string | null;
  onChange?: (files: NcUploadFile[]) => void;
  onFilesAdded?: (added: NcUploadFile[]) => void;
  onFileRemove?: (file: NcUploadFile) => void;
  onError?: (errors: Array<{ file: File; reason: string }>) => void;
  [key: string]: any;
}

export interface NcInfiniteScrollProps extends NcBaseProps {
  hasMore: boolean | ReadonlySignal<boolean>;
  loading?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  onLoadMore: () => void | Promise<void>;
  onError?: (error: unknown) => void;
  threshold?: number;
  scrollable?: boolean;
  height?: number | string;
  maxHeight?: number | string;
  loadingText?: VNodeChild;
  endText?: VNodeChild;
  showEnd?: boolean;
  loader?: VNodeChild;
  endContent?: VNodeChild;
  children?: any;
  [key: string]: any;
}

export interface NcTreeNode<T = unknown> {
  id: string;
  label: VNodeChild;
  icon?: string;
  disabled?: boolean;
  children?: readonly NcTreeNode<T>[];
  data?: T;
}

export interface NcTreeProps<T = unknown> extends NcBaseProps {
  nodes: readonly NcTreeNode<T>[] | ReadonlySignal<readonly NcTreeNode<T>[]>;
  expandedIds?: readonly string[] | ReadonlySignal<readonly string[]>;
  defaultExpandedIds?: readonly string[];
  selectedIds?: readonly string[] | ReadonlySignal<readonly string[]>;
  defaultSelectedIds?: readonly string[];
  selectionMode?: 'single' | 'multiple' | 'none';
  checkable?: boolean;
  checkedIds?: readonly string[] | ReadonlySignal<readonly string[]>;
  defaultCheckedIds?: readonly string[];
  expandOnClick?: boolean;
  indentPx?: number;
  ariaLabel?: string;
  renderNode?: (
    node: NcTreeNode<T>,
    ctx: { depth: number; expanded: boolean; selected: boolean; hasChildren: boolean },
  ) => VNodeChild;
  onToggle?: (id: string, expanded: boolean, node: NcTreeNode<T>) => void;
  onExpandedChange?: (ids: string[]) => void;
  onSelect?: (node: NcTreeNode<T>, selectedIds: string[]) => void;
  onCheck?: (checkedIds: string[], node: NcTreeNode<T>) => void;
  [key: string]: any;
}

export interface NcVirtualScrollProps<T = any> extends NcBaseProps {
  items: readonly T[] | ReadonlySignal<readonly T[]>;
  itemHeight: number;
  height?: number | string;
  overscan?: number;
  itemKey?: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => VNodeChild;
  emptyText?: VNodeChild;
  role?: string;
  ariaLabel?: string;
  onRangeChange?: (range: { startIndex: number; endIndex: number; total: number }) => void;
  onScroll?: (event: Event) => void;
  [key: string]: any;
}

export declare class NcAutocomplete extends Component<NcAutocompleteProps> {
  constructor(props?: NcAutocompleteProps);
}
export declare class NcDatepicker extends Component<NcDatepickerProps> {
  constructor(props?: NcDatepickerProps);
}
export declare class NcFileUpload extends Component<NcFileUploadProps> {
  constructor(props?: NcFileUploadProps);
}
export declare class NcInfiniteScroll extends Component<NcInfiniteScrollProps> {
  constructor(props: NcInfiniteScrollProps);
}
export declare class NcTree<T = unknown> extends Component<NcTreeProps<T>> {
  constructor(props: NcTreeProps<T>);
}
export declare class NcVirtualScroll<T = any> extends Component<NcVirtualScrollProps<T>> {
  constructor(props: NcVirtualScrollProps<T>);
}

// ============================================================================
// Extended Nulweld Components (Overlays, Navigation & Feedback)
// ============================================================================

export type NcDrawerPlacement = 'right' | 'left' | 'top' | 'bottom';
export type NcDrawerSize = 'sm' | 'md' | 'lg' | 'full';

export interface NcDrawerProps extends NcBaseProps {
  open?: boolean | ReadonlySignal<boolean>;
  placement?: NcDrawerPlacement | ReadonlySignal<NcDrawerPlacement>;
  size?: NcDrawerSize | ReadonlySignal<NcDrawerSize>;
  title?: VNodeChild;
  subtitle?: VNodeChild;
  footer?: VNodeChild | ((ctx: { close: () => void }) => VNodeChild);
  closable?: boolean;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  closeLabel?: string;
  onClose?: () => void;
  children?: any;
  [key: string]: any;
}

export interface NcBreadcrumbItem {
  id?: string | number;
  label: VNodeChild;
  href?: string;
  icon?: string;
  disabled?: boolean;
  onClick?: (event: MouseEvent) => void;
}

export interface NcBreadcrumbProps extends NcBaseProps {
  items: readonly NcBreadcrumbItem[] | ReadonlySignal<readonly NcBreadcrumbItem[]>;
  separator?: VNodeChild;
  maxItems?: number;
  ariaLabel?: string;
  onNavigate?: (item: NcBreadcrumbItem, index: number, event: MouseEvent) => void;
  [key: string]: any;
}

export type NcPopoverPlacement = 'top' | 'bottom' | 'left' | 'right';
export type NcPopoverTriggerMode = 'click' | 'hover';

export interface NcPopoverProps extends NcBaseProps {
  open?: boolean | ReadonlySignal<boolean>;
  defaultOpen?: boolean;
  trigger: VNodeChild;
  title?: VNodeChild;
  content?: VNodeChild | ((ctx: { close: () => void }) => VNodeChild);
  placement?: NcPopoverPlacement | ReadonlySignal<NcPopoverPlacement>;
  triggerMode?: NcPopoverTriggerMode;
  disabled?: boolean | ReadonlySignal<boolean>;
  closeOnOutsideClick?: boolean;
  closeOnEscape?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: any;
  [key: string]: any;
}

export type NcSkeletonVariant = 'text' | 'circle' | 'rect' | 'card';

export interface NcSkeletonProps extends NcBaseProps {
  variant?: NcSkeletonVariant | ReadonlySignal<NcSkeletonVariant>;
  width?: number | string | ReadonlySignal<number | string | undefined>;
  height?: number | string | ReadonlySignal<number | string | undefined>;
  lines?: number;
  animated?: boolean | ReadonlySignal<boolean>;
  loading?: boolean | ReadonlySignal<boolean>;
  ariaLabel?: string;
  children?: any;
  [key: string]: any;
}

export type NcAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export type NcAvatarShape = 'circle' | 'rounded' | 'square';
export type NcAvatarStatus = 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
export type NcAvatarPresence = 'online' | 'away' | 'busy' | 'offline';

export interface NcAvatarProps extends NcBaseProps {
  name?: string | ReadonlySignal<string>;
  src?: string | ReadonlySignal<string>;
  alt?: string;
  initials?: string;
  icon?: string;
  size?: NcAvatarSize | ReadonlySignal<NcAvatarSize>;
  shape?: NcAvatarShape | ReadonlySignal<NcAvatarShape>;
  status?: NcAvatarStatus | ReadonlySignal<NcAvatarStatus>;
  presence?: NcAvatarPresence | ReadonlySignal<NcAvatarPresence>;
  onClick?: (event: MouseEvent | KeyboardEvent) => void;
  [key: string]: any;
}

export interface NcAvatarGroupProps extends NcBaseProps {
  items?: readonly (NcAvatarProps & { id?: string | number })[] | ReadonlySignal<readonly (NcAvatarProps & { id?: string | number })[]>;
  max?: number;
  size?: NcAvatarSize | ReadonlySignal<NcAvatarSize>;
  shape?: NcAvatarShape | ReadonlySignal<NcAvatarShape>;
  ariaLabel?: string;
  children?: any;
  [key: string]: any;
}

export interface NcStepItem {
  id?: string | number;
  title: VNodeChild;
  description?: VNodeChild;
  icon?: string;
  status?: 'pending' | 'active' | 'completed' | 'error';
  disabled?: boolean;
}

export interface NcStepperProps extends NcBaseProps {
  steps: readonly NcStepItem[] | ReadonlySignal<readonly NcStepItem[]>;
  activeStep?: number | ReadonlySignal<number>;
  defaultActiveStep?: number;
  orientation?: 'horizontal' | 'vertical' | ReadonlySignal<'horizontal' | 'vertical'>;
  clickable?: boolean;
  linear?: boolean;
  ariaLabel?: string;
  onStepChange?: (index: number, step: NcStepItem) => void;
  [key: string]: any;
}

export interface NcDividerProps extends NcBaseProps {
  orientation?: 'horizontal' | 'vertical' | ReadonlySignal<'horizontal' | 'vertical'>;
  variant?: 'solid' | 'dashed' | 'dotted' | ReadonlySignal<'solid' | 'dashed' | 'dotted'>;
  label?: VNodeChild;
  labelAlign?: 'start' | 'center' | 'end' | ReadonlySignal<'start' | 'center' | 'end'>;
  spacing?: 'sm' | 'md' | 'lg' | ReadonlySignal<'sm' | 'md' | 'lg'>;
  children?: any;
  [key: string]: any;
}

export interface NcEmptyStateProps extends NcBaseProps {
  icon?: string | VNodeChild | false | null;
  title?: VNodeChild;
  description?: VNodeChild;
  status?: 'default' | 'primary' | 'info' | 'success' | 'warning' | 'danger' | ReadonlySignal<string>;
  compact?: boolean | ReadonlySignal<boolean>;
  actions?: VNodeChild;
  children?: any;
  [key: string]: any;
}

export declare function extractInitials(name: string): string;
export declare class NcDrawer extends Component<NcDrawerProps> {
  constructor(props?: NcDrawerProps);
}
export declare class NcBreadcrumb extends Component<NcBreadcrumbProps> {
  constructor(props: NcBreadcrumbProps);
}
export declare class NcPopover extends Component<NcPopoverProps> {
  constructor(props: NcPopoverProps);
}
export declare function NcSkeleton(props?: NcSkeletonProps): VNode;
export declare class NcAvatar extends Component<NcAvatarProps> {
  constructor(props?: NcAvatarProps);
}
export declare function NcAvatarGroup(props?: NcAvatarGroupProps): VNode;
export declare class NcStepper extends Component<NcStepperProps> {
  constructor(props: NcStepperProps);
}
export declare function NcDivider(props?: NcDividerProps): VNode;
export declare function NcEmptyState(props?: NcEmptyStateProps): VNode;
