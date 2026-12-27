import { Component } from '../core/index.js';
import type {
  Signal,
  ReadonlySignal,
  VNode,
  VNodeChild,
  ResolvePlugin,
  InjectionToken,
} from '../core/index.js';

export type RcStatus = 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info';
export type RcAlertStatus = 'info' | 'success' | 'warning' | 'danger';
export type RcSize = 'sm' | 'md' | 'lg';
export type RcDialogSize = 'sm' | 'md' | 'lg' | 'xl';

export interface RcBaseProps {
  key?: string | number | null;
  class?: string;
  className?: string;
  style?: string | Record<string, string | number | null | undefined>;
}

// ---------------------------------------------------------------------------
// Services & Plugin
// ---------------------------------------------------------------------------

export interface RcThemeService {
  theme: Signal<string>;
  setTheme(name: string): void;
  toggleTheme(): void;
}

export interface RcDialogOpenOptions {
  title?: string;
  content?:
    | VNodeChild
    | ((ctx: { close: (result?: unknown) => void }) => VNodeChild);
  footer?:
    | VNodeChild
    | ((ctx: { close: (result?: unknown) => void }) => VNodeChild);
  size?: RcDialogSize;
  onClose?: (result?: unknown) => void;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
}

export interface RcDialogConfirmOptions {
  title?: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  status?: RcStatus;
  size?: RcDialogSize;
}

export interface RcDialogRef {
  id: string;
  close(result?: unknown): void;
}

export interface RcDialogEntry {
  id: string;
  title: string;
  content: unknown;
  footer: unknown;
  size: RcDialogSize;
  closeOnBackdrop: boolean;
  closeOnEscape: boolean;
  close(result?: unknown): void;
}

export interface RcDialogService {
  open(options?: RcDialogOpenOptions): RcDialogRef;
  confirm(options?: RcDialogConfirmOptions): Promise<boolean>;
  closeAll(): void;
  dialogs: Signal<RcDialogEntry[]>;
}

export interface RcToastShowOptions {
  message: string;
  title?: string;
  status?: RcAlertStatus;
  durationMs?: number;
}

export interface RcToastEntry {
  id: string;
  message: string;
  title: string;
  status: RcAlertStatus;
  durationMs: number;
  createdAt: number;
}

export interface RcToastService {
  show(options: string | RcToastShowOptions): string;
  dismiss(id: string): void;
  clear(): void;
  toasts: Signal<RcToastEntry[]>;
}

export interface ResolveUIOptions {
  theme?: string;
  stylesHref?: string | null;
}

export declare const THEME_TOKEN: InjectionToken<RcThemeService>;
export declare const DIALOG_TOKEN: InjectionToken<RcDialogService>;
export declare const TOAST_TOKEN: InjectionToken<RcToastService>;

export declare function applyThemeClass(themeName: string): void;
export declare function createThemeService(
  initialTheme?: string,
  options?: { applyDom?: boolean },
): RcThemeService;
export declare function createDialogService(): RcDialogService;
export declare function createToastService(): RcToastService;

export declare function nulweldUI(options?: ResolveUIOptions): ResolvePlugin<ResolveUIOptions>;

// ---------------------------------------------------------------------------
// Basic Components (basic-components.js)
// ---------------------------------------------------------------------------

export interface RcLayoutProps extends RcBaseProps {
  title?: VNodeChild;
  sidebar?: VNodeChild;
  navbar?: VNodeChild;
  navbarColor?: 'default' | 'primary';
  sidebarOpen?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export interface RcNavbarProps extends RcBaseProps {
  color?: 'default' | 'primary';
  position?: 'static' | 'sticky' | 'fixed';
  children?: any;
  [key: string]: any;
}

export interface RcNavbarBrandProps extends RcBaseProps {
  as?: 'a' | 'div' | 'span';
  href?: string;
  children?: any;
  [key: string]: any;
}

export interface RcNavbarSlotProps extends RcBaseProps {
  children?: any;
  [key: string]: any;
}

export interface RcButtonProps extends RcBaseProps {
  variant?: 'filled' | 'outline' | 'ghost';
  status?: RcStatus;
  size?: RcSize;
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

export interface RcBadgeProps extends RcBaseProps {
  status?: 'default' | RcStatus | ReadonlySignal<'default' | RcStatus>;
  variant?: 'filled' | 'outline';
  size?: 'sm' | 'md';
  children?: any;
  [key: string]: any;
}

export interface RcCardProps extends RcBaseProps {
  title?: VNodeChild;
  subtitle?: VNodeChild;
  headerActions?: VNodeChild;
  footer?: VNodeChild;
  status?: 'primary' | 'success' | 'warning' | 'danger' | 'info';
  padding?: boolean;
  bordered?: boolean;
  shadow?: boolean;
  size?: RcSize;
  children?: any;
  [key: string]: any;
}

export interface RcAlertProps extends RcBaseProps {
  status?: RcAlertStatus;
  variant?: 'subtle' | 'filled' | 'outline';
  title?: VNodeChild;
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

export interface RcChipProps extends RcBaseProps {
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

export interface RcSpinnerProps extends RcBaseProps {
  size?: RcSize;
  status?: 'primary' | 'info' | 'success' | 'warning' | 'danger' | 'basic';
  label?: string | ReadonlySignal<string>;
  message?: VNodeChild | ReadonlySignal<VNodeChild>;
  children?: any;
  [key: string]: any;
}

export interface RcProgressBarProps extends RcBaseProps {
  value?: number | ReadonlySignal<number>;
  status?: 'primary' | 'info' | 'success' | 'warning' | 'danger';
  variant?: 'linear' | 'circular';
  size?: RcSize;
  showValue?: boolean;
  indeterminate?: boolean | ReadonlySignal<boolean>;
  striped?: boolean;
  label?: VNodeChild | ReadonlySignal<VNodeChild>;
  children?: any;
  [key: string]: any;
}

export interface RcIconProps extends RcBaseProps {
  name: string | ReadonlySignal<string>;
  status?: 'basic' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info' | ReadonlySignal<string>;
  size?: 'sm' | 'md' | 'lg' | string | number | ReadonlySignal<string | number>;
  [key: string]: any;
}

export interface RcTooltipProps extends RcBaseProps {
  text: VNodeChild | ReadonlySignal<VNodeChild>;
  position?: 'top' | 'bottom' | 'left' | 'right';
  disabled?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export declare const RC_ICON_NAMES: readonly string[];
export declare function getProductionProgressStatus(
  value: number,
): 'danger' | 'warning' | 'primary' | 'success';

export declare function RcLayout(props?: RcLayoutProps): VNode;
export declare function RcNavbar(props?: RcNavbarProps): VNode;
export declare function RcNavbarBrand(props?: RcNavbarBrandProps): VNode;
export declare function RcNavbarSpacer(props?: RcNavbarSlotProps): VNode;
export declare function RcNavbarActions(props?: RcNavbarSlotProps): VNode;
export declare function RcNavbarRow(props?: RcNavbarSlotProps): VNode;
export declare function RcButton(props?: RcButtonProps): VNode;
export declare function RcBadge(props?: RcBadgeProps): VNode;
export declare function RcCard(props?: RcCardProps): VNode;
export declare class RcAlert extends Component<RcAlertProps> {
  constructor(props?: RcAlertProps);
}
export declare function RcChip(props?: RcChipProps): VNode;
export declare function RcSpinner(props?: RcSpinnerProps): VNode;
export declare function RcProgressBar(props?: RcProgressBarProps): VNode;
export declare function RcIcon(props: RcIconProps): VNode;
export declare class RcTooltip extends Component<RcTooltipProps> {
  constructor(props: RcTooltipProps);
}

// ---------------------------------------------------------------------------
// Form, Navigation, Data & Overlay Components (form-data-components.js)
// ---------------------------------------------------------------------------

export interface RcFieldProps extends RcBaseProps {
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

export interface RcInputProps extends RcBaseProps {
  id?: string;
  name?: string;
  type?: string;
  multiline?: boolean;
  rows?: number;
  value?: string | number | ReadonlySignal<string | number>;
  placeholder?: string;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: RcSize;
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

export interface RcSelectOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  iconClass?: string;
}

export interface RcSelectProps extends RcBaseProps {
  id?: string;
  name?: string;
  value?:
    | string
    | number
    | ReadonlyArray<string | number>
    | ReadonlySignal<string | number | ReadonlyArray<string | number>>;
  options?: readonly RcSelectOption[] | ReadonlySignal<readonly RcSelectOption[]>;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  multiple?: boolean;
  loading?: boolean | ReadonlySignal<boolean>;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: RcSize;
  disabled?: boolean | ReadonlySignal<boolean>;
  required?: boolean;
  onChange?: (value: any, event?: Event) => void;
  onSearch?: (query: string) => void;
  children?: any;
  [key: string]: any;
}

export interface RcOptionProps extends RcBaseProps {
  value: string | number;
  label?: string;
  disabled?: boolean;
  iconClass?: string;
  children?: any;
}

export interface RcCheckboxProps extends RcBaseProps {
  checked?: boolean | ReadonlySignal<boolean>;
  defaultChecked?: boolean;
  indeterminate?: boolean | ReadonlySignal<boolean>;
  label?: VNodeChild;
  labelPosition?: 'right' | 'left';
  disabled?: boolean | ReadonlySignal<boolean>;
  required?: boolean;
  status?: 'default' | 'success' | 'warning' | 'danger';
  size?: RcSize;
  id?: string;
  name?: string;
  ariaLabel?: string;
  onChange?: (checked: boolean, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface RcToggleProps extends RcBaseProps {
  checked?: boolean | ReadonlySignal<boolean>;
  label?: VNodeChild;
  labelPosition?: 'right' | 'left';
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: RcSize;
  id?: string;
  name?: string;
  onChange?: (checked: boolean, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface RcRadioOption {
  value: string | number;
  label: VNodeChild;
  disabled?: boolean;
}

export interface RcRadioGroupProps extends RcBaseProps {
  name?: string;
  value?: string | number | ReadonlySignal<string | number>;
  options?: readonly RcRadioOption[] | ReadonlySignal<readonly RcRadioOption[]>;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: 'sm' | 'md';
  onChange?: (value: string | number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface RcRadioButtonProps extends RcBaseProps {
  value?: string | number;
  checked?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: 'sm' | 'md';
  label?: VNodeChild;
  onChange?: (value: string | number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface RcSliderProps extends RcBaseProps {
  id?: string;
  name?: string;
  value?: number | ReadonlySignal<number>;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean | ReadonlySignal<boolean>;
  size?: RcSize;
  showValue?: boolean;
  showTicks?: boolean;
  unit?: string;
  status?: 'default' | 'primary' | 'success' | 'warning' | 'danger';
  onChange?: (value: number, event: Event) => void;
  onInput?: (value: number, event: Event) => void;
  children?: any;
  [key: string]: any;
}

export interface RcTabItem {
  id: string;
  label: VNodeChild;
  content: VNodeChild | (() => VNodeChild);
  disabled?: boolean;
  status?: 'basic' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  icon?: string;
}

export interface RcTabsProps extends RcBaseProps {
  id?: string;
  tabs?: readonly RcTabItem[] | ReadonlySignal<readonly RcTabItem[]>;
  activeId?: string | ReadonlySignal<string>;
  size?: RcSize;
  onChange?: (id: string) => void;
  children?: any;
  [key: string]: any;
}

export interface RcTabProps extends RcBaseProps {
  id?: string;
  label: VNodeChild;
  disabled?: boolean;
  status?: 'basic' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  icon?: string;
  children?: any;
}

export interface RcAccordionItemData {
  id?: string;
  title?: VNodeChild;
  content: VNodeChild | (() => VNodeChild);
  expanded?: boolean;
  disabled?: boolean;
}

export interface RcAccordionProps extends RcBaseProps {
  id?: string;
  items?: readonly RcAccordionItemData[] | ReadonlySignal<readonly RcAccordionItemData[]>;
  multiple?: boolean;
  variant?: 'default' | 'filled';
  children?: any;
  [key: string]: any;
}

export interface RcAccordionItemProps extends RcBaseProps {
  id?: string;
  title?: VNodeChild;
  expanded?: boolean | ReadonlySignal<boolean>;
  disabled?: boolean | ReadonlySignal<boolean>;
  onExpandedChange?: (expanded: boolean) => void;
  children?: any;
  [key: string]: any;
}

export interface RcTableColumn<T = Record<string, any>> {
  key: string;
  label: VNodeChild;
  sortable?: boolean;
  align?: 'left' | 'center' | 'right';
  render?: (row: T, index: number) => VNodeChild;
}

export interface RcTableProps<T = Record<string, any>> extends RcBaseProps {
  columns?: readonly RcTableColumn<T>[] | ReadonlySignal<readonly RcTableColumn<T>[]>;
  rows?: readonly T[] | ReadonlySignal<readonly T[]>;
  rowKey?: string | ((row: T, index: number) => string | number);
  sortKey?: string | ReadonlySignal<string>;
  sortDir?: 'asc' | 'desc' | ReadonlySignal<'asc' | 'desc'>;
  onSort?: (key: string, dir: 'asc' | 'desc') => void;
  emptyText?: VNodeChild;
  onRowClick?: (row: T) => void;
  children?: any;
  [key: string]: any;
}

export interface RcPageEvent {
  pageIndex: number;
  pageSize: number;
  previousPageIndex: number;
  length: number;
}

export interface RcPaginatorProps extends RcBaseProps {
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
  onPageChange?: (event: RcPageEvent) => void;
  children?: any;
  [key: string]: any;
}

export interface RcDialogHostProps {
  key?: string | number | null;
  service?: RcDialogService;
}

export interface RcToastHostProps {
  key?: string | number | null;
  position?:
    | 'top-right'
    | 'top-left'
    | 'top-center'
    | 'bottom-right'
    | 'bottom-left'
    | 'bottom-center';
  service?: RcToastService;
}

export interface RcMenuItemData {
  label?: VNodeChild;
  icon?: string | VNodeChild;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: (event: MouseEvent) => void;
}

export interface RcMenuProps extends RcBaseProps {
  trigger: VNodeChild;
  items?: readonly RcMenuItemData[] | ReadonlySignal<readonly RcMenuItemData[]>;
  align?: 'start' | 'end';
  minWidth?: number | string;
  disabled?: boolean | ReadonlySignal<boolean>;
  children?: any;
  [key: string]: any;
}

export interface RcMenuItemProps extends RcBaseProps {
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

export declare class RcField extends Component<RcFieldProps> {
  constructor(props?: RcFieldProps);
}
export declare class RcInput extends Component<RcInputProps> {
  constructor(props?: RcInputProps);
}
export declare class RcSelect extends Component<RcSelectProps> {
  constructor(props?: RcSelectProps);
}
export declare function RcOption(props: RcOptionProps): VNode | null;
export declare class RcCheckbox extends Component<RcCheckboxProps> {
  constructor(props?: RcCheckboxProps);
}
export declare function RcToggle(props?: RcToggleProps): VNode;
export declare class RcRadioGroup extends Component<RcRadioGroupProps> {
  constructor(props?: RcRadioGroupProps);
}
export declare class RcRadioButton extends Component<RcRadioButtonProps> {
  constructor(props?: RcRadioButtonProps);
}
export declare class RcSlider extends Component<RcSliderProps> {
  constructor(props?: RcSliderProps);
}
export declare class RcTabs extends Component<RcTabsProps> {
  constructor(props?: RcTabsProps);
}
export declare function RcTab(props: RcTabProps): VNode | null;
export declare class RcAccordion extends Component<RcAccordionProps> {
  constructor(props?: RcAccordionProps);
}
export declare class RcAccordionItem extends Component<RcAccordionItemProps> {
  constructor(props?: RcAccordionItemProps);
}
export declare function RcTable<T = Record<string, any>>(props?: RcTableProps<T>): VNode;
export declare function RcPaginator(props?: RcPaginatorProps): VNode;
export declare function RcDialogHost(props?: RcDialogHostProps): VNode | null;
export declare function RcToastHost(props?: RcToastHostProps): VNode | null;
export declare class RcMenu extends Component<RcMenuProps> {
  constructor(props: RcMenuProps);
}
export declare function RcMenuItem(props?: RcMenuItemProps): VNode;
export declare function RcMenuSeparator(props?: RcBaseProps): VNode;

// ---------------------------------------------------------------------------
// Advanced Form & High-Volume Data Components (30/30 @nulweld/styles Parity)
// ---------------------------------------------------------------------------

export interface RcAutocompleteOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  icon?: string;
  description?: string;
}

export interface RcAutocompleteProps extends RcBaseProps {
  id?: string;
  name?: string;
  value?: string | ReadonlySignal<string>;
  defaultValue?: string;
  options?:
    | readonly (string | RcAutocompleteOption)[]
    | ReadonlySignal<readonly (string | RcAutocompleteOption)[]>;
  placeholder?: string;
  size?: RcSize;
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
  filterFn?: ((option: RcAutocompleteOption, query: string) => boolean) | null;
  renderOption?: (
    option: RcAutocompleteOption,
    ctx: { active: boolean; selected: boolean },
  ) => VNodeChild;
  onInput?: (query: string, event: Event) => void;
  onChange?: (value: string, option?: RcAutocompleteOption) => void;
  onSelect?: (option: RcAutocompleteOption) => void;
  onSearch?: (query: string) => void;
  onClear?: () => void;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  [key: string]: any;
}

export interface RcDatepickerProps extends RcBaseProps {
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
  size?: RcSize;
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

export interface RcUploadFile {
  id: string;
  name: string;
  size: number;
  type?: string;
  file?: File;
  error?: string;
}

export interface RcFileUploadProps extends RcBaseProps {
  files?: readonly RcUploadFile[] | ReadonlySignal<readonly RcUploadFile[]>;
  accept?: string;
  multiple?: boolean;
  maxFileSize?: number;
  maxFiles?: number;
  disabled?: boolean | ReadonlySignal<boolean>;
  error?: boolean | string | ReadonlySignal<boolean | string>;
  title?: VNodeChild;
  browseLabel?: string;
  hint?: VNodeChild;
  removeAriaLabel?: (file: RcUploadFile) => string;
  validateFile?: (file: File) => string | null;
  onChange?: (files: RcUploadFile[]) => void;
  onFilesAdded?: (added: RcUploadFile[]) => void;
  onFileRemove?: (file: RcUploadFile) => void;
  onError?: (errors: Array<{ file: File; reason: string }>) => void;
  [key: string]: any;
}

export interface RcInfiniteScrollProps extends RcBaseProps {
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

export interface RcTreeNode<T = unknown> {
  id: string;
  label: VNodeChild;
  icon?: string;
  disabled?: boolean;
  children?: readonly RcTreeNode<T>[];
  data?: T;
}

export interface RcTreeProps<T = unknown> extends RcBaseProps {
  nodes: readonly RcTreeNode<T>[] | ReadonlySignal<readonly RcTreeNode<T>[]>;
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
    node: RcTreeNode<T>,
    ctx: { depth: number; expanded: boolean; selected: boolean; hasChildren: boolean },
  ) => VNodeChild;
  onToggle?: (id: string, expanded: boolean, node: RcTreeNode<T>) => void;
  onExpandedChange?: (ids: string[]) => void;
  onSelect?: (node: RcTreeNode<T>, selectedIds: string[]) => void;
  onCheck?: (checkedIds: string[], node: RcTreeNode<T>) => void;
  [key: string]: any;
}

export interface RcVirtualScrollProps<T = any> extends RcBaseProps {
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

export declare class RcAutocomplete extends Component<RcAutocompleteProps> {
  constructor(props?: RcAutocompleteProps);
}
export declare class RcDatepicker extends Component<RcDatepickerProps> {
  constructor(props?: RcDatepickerProps);
}
export declare class RcFileUpload extends Component<RcFileUploadProps> {
  constructor(props?: RcFileUploadProps);
}
export declare class RcInfiniteScroll extends Component<RcInfiniteScrollProps> {
  constructor(props: RcInfiniteScrollProps);
}
export declare class RcTree<T = unknown> extends Component<RcTreeProps<T>> {
  constructor(props: RcTreeProps<T>);
}
export declare class RcVirtualScroll<T = any> extends Component<RcVirtualScrollProps<T>> {
  constructor(props: RcVirtualScrollProps<T>);
}

// ============================================================================
// Nulweld-Native Components (Nc*)
// ============================================================================

export type NcDrawerPlacement = 'right' | 'left' | 'top' | 'bottom';
export type NcDrawerSize = 'sm' | 'md' | 'lg' | 'full';

export interface NcDrawerProps extends RcBaseProps {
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

export interface NcBreadcrumbProps extends RcBaseProps {
  items: readonly NcBreadcrumbItem[] | ReadonlySignal<readonly NcBreadcrumbItem[]>;
  separator?: VNodeChild;
  maxItems?: number;
  ariaLabel?: string;
  onNavigate?: (item: NcBreadcrumbItem, index: number, event: MouseEvent) => void;
  [key: string]: any;
}

export type NcPopoverPlacement = 'top' | 'bottom' | 'left' | 'right';
export type NcPopoverTriggerMode = 'click' | 'hover';

export interface NcPopoverProps extends RcBaseProps {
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

export interface NcSkeletonProps extends RcBaseProps {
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

export interface NcAvatarProps extends RcBaseProps {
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

export interface NcAvatarGroupProps extends RcBaseProps {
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

export interface NcStepperProps extends RcBaseProps {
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

export interface NcDividerProps extends RcBaseProps {
  orientation?: 'horizontal' | 'vertical' | ReadonlySignal<'horizontal' | 'vertical'>;
  variant?: 'solid' | 'dashed' | 'dotted' | ReadonlySignal<'solid' | 'dashed' | 'dotted'>;
  label?: VNodeChild;
  labelAlign?: 'start' | 'center' | 'end' | ReadonlySignal<'start' | 'center' | 'end'>;
  spacing?: 'sm' | 'md' | 'lg' | ReadonlySignal<'sm' | 'md' | 'lg'>;
  children?: any;
  [key: string]: any;
}

export interface NcEmptyStateProps extends RcBaseProps {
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
