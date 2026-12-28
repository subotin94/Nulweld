// @ts-check
/**
 * @nulweld/components — NcFileUpload (`<nc-file-upload>`).
 * Nulweld Components drag-and-drop & click-to-browse file uploader with
 * drag-depth flicker protection, accept/maxFileSize/maxFiles/custom validation,
 * and accessible file list management.
 * Zero external dependencies; browser-safe.
 */

import { h, Component, signal, getContext } from '../../core/index.js';
import { cx, unwrap, isSignalLike, nextInstanceId, FieldContext } from './shared.js';
import { NcIcon } from './icon.js';
import { NcButton } from './button.js';

/**
 * Format byte counts into human-readable sizes.
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Check if a File matches a comma-separated HTML `accept` string (MIME, `type/*`, `.ext`).
 * @param {{ name?: string, type?: string }} file
 * @param {string | undefined} accept
 * @returns {boolean}
 */
function matchesAccept(file, accept) {
  if (!accept || typeof accept !== 'string') return true;
  const rules = accept
    .split(',')
    .map((r) => r.split(';')[0].trim().toLowerCase())
    .filter(Boolean);
  if (rules.length === 0) return true;

  const fileName = String(file?.name ?? '').toLowerCase();
  const fileType = String(file?.type ?? '').split(';')[0].trim().toLowerCase();

  for (const rule of rules) {
    if (rule === '*/*') return true;
    if (rule.startsWith('.')) {
      if (fileName.endsWith(rule)) return true;
    } else if (rule.endsWith('/*')) {
      const prefix = rule.slice(0, -1); // e.g. "image/"
      if (fileType.startsWith(prefix)) return true;
    } else if (fileType === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Build a deterministic structural signature for a non-signal `files` array prop so parent
 * re-renders passing fresh inline array/object literals with identical entries do not clobber
 * uncontrolled internal file-list edits.
 * @param {unknown} raw
 * @returns {string}
 */
function buildFileListSignature(raw) {
  if (!Array.isArray(raw)) return 'non-array';
  return JSON.stringify(
    raw.map((item) =>
      item && typeof item === 'object'
        ? [
            item.id !== undefined ? String(item.id) : '',
            String(item.name ?? ''),
            Number(item.size ?? 0),
            String(item.type ?? ''),
            item.error ?? null,
          ]
        : String(item ?? ''),
    ),
  );
}

/**
 * Nulweld `<nc-file-upload>` dropzone + selected file list.
 *
 * @param {{
 *   files?: ReadonlyArray<{ id: string, name: string, size: number, type?: string, file?: any, error?: string }> | { value: any, peek: () => any },
 *   accept?: string,
 *   multiple?: boolean,
 *   maxFileSize?: number,
 *   maxFiles?: number,
 *   disabled?: boolean | { value: boolean, peek: () => boolean },
 *   error?: boolean | string,
 *   title?: any,
 *   browseLabel?: string,
 *   hint?: any,
 *   removeAriaLabel?: (file: any) => string,
 *   validateFile?: (file: any) => string | null,
 *   onChange?: (files: any[]) => void,
 *   onFilesAdded?: (added: any[]) => void,
 *   onFileRemove?: (file: any) => void,
 *   onError?: (errors: Array<{ file: any, reason: string }>) => void,
 *   class?: string,
 *   className?: string,
 *   [key: string]: any
 * }} [props]
 */
export class NcFileUpload extends Component {
  /** @type {{ current: any }} */
  inputRef = { current: null };
  dragDepth = 0;
  internalFiles = signal(/** @type {any[]} */ ([]));
  isDragging = signal(false);
  lastError = signal(/** @type {string | null} */ (null));
  /** @type {string | null} */
  _lastFilesSig = null;

  onInit() {
    const rawFiles = (this.props || {}).files;
    if (rawFiles !== undefined && !isSignalLike(rawFiles)) {
      this._lastFilesSig = buildFileListSignature(rawFiles);
    }
    const initial = unwrap(rawFiles);
    if (Array.isArray(initial)) {
      this.internalFiles.value = [...initial];
    }
  }

  /** @param {Record<string, { previousValue: unknown, currentValue: unknown }>} changes */
  onChanges(changes) {
    if (!changes?.files) return;
    const next = changes.files.currentValue;
    if (next === undefined || isSignalLike(next)) {
      this._lastFilesSig = null;
      return;
    }
    const nextSig = buildFileListSignature(next);
    if (nextSig !== this._lastFilesSig) {
      this._lastFilesSig = nextSig;
      this.internalFiles.value = Array.isArray(next) ? [...next] : [];
    }
  }

  render() {
    const {
      files,
      accept,
      multiple = true,
      maxFileSize,
      maxFiles,
      disabled = false,
      error = false,
      title = 'Drag and drop files here or',
      browseLabel = 'browse',
      hint,
      removeAriaLabel = (f) => `Remove ${f?.name || 'file'}`,
      validateFile,
      onChange,
      onFilesAdded,
      onFileRemove,
      onError,
      class: cls,
      className,
      ...rest
    } = this.props || {};

    const field = getContext(FieldContext);

    const isDisabled = Boolean(unwrap(disabled));
    const isSignalFiles = isSignalLike(files);
    const isControlled = files !== undefined && (isSignalFiles || typeof onChange === 'function');
    const isDragging = this.isDragging.value;
    const lastError = this.lastError.value;

    const resolvedFiles = isControlled
      ? Array.isArray(unwrap(files))
        ? unwrap(files)
        : []
      : this.internalFiles.value;

    const resolvedError = unwrap(error);
    const hasZoneError = Boolean(resolvedError || field?.invalid || field?.error || lastError);

    const openPicker = () => {
      if (isDisabled) return;
      if (this.inputRef.current && typeof this.inputRef.current.click === 'function') {
        this.inputRef.current.click();
      }
    };

    /** @param {any} rawFileList */
    const processFiles = (rawFileList) => {
      if (isDisabled || !rawFileList) return;
      const incoming = Array.from(rawFileList);
      if (incoming.length === 0) return;

      const candidates = multiple ? incoming : incoming.slice(0, 1);
      const maxBytes = Number(maxFileSize);
      const hasMaxSize = Number.isFinite(maxBytes) && maxBytes > 0;
      const maxCount = Number(maxFiles);
      const hasMaxFiles = Number.isFinite(maxCount) && maxCount > 0;

      const baseList = multiple ? [...resolvedFiles] : [];
      /** @type {any[]} */
      const added = [];
      /** @type {Array<{ file: any, reason: string }>} */
      const errors = [];

      for (const file of candidates) {
        if (!matchesAccept(file, accept)) {
          errors.push({ file, reason: `File type not accepted (${accept})` });
          continue;
        }
        if (hasMaxSize && Number(file?.size ?? 0) > maxBytes) {
          errors.push({ file, reason: `File exceeds maximum size of ${formatFileSize(maxBytes)}` });
          continue;
        }
        if (typeof validateFile === 'function') {
          const customErr = validateFile(file);
          if (customErr) {
            errors.push({ file, reason: String(customErr) });
            continue;
          }
        }
        if (hasMaxFiles && baseList.length + added.length >= maxCount) {
          errors.push({ file, reason: `Maximum of ${maxCount} file${maxCount === 1 ? '' : 's'} allowed` });
          continue;
        }
        added.push({
          id: nextInstanceId('nc-file'),
          name: String(file?.name ?? 'untitled'),
          size: Number(file?.size ?? 0),
          type: String(file?.type ?? ''),
          file,
        });
      }

      if (errors.length > 0) {
        this.lastError.value = errors[0].reason;
        if (typeof onError === 'function') onError(errors);
      } else if (added.length > 0) {
        this.lastError.value = null;
      }

      if (added.length > 0) {
        const nextList = [...baseList, ...added];
        if (!isControlled) {
          this.internalFiles.value = nextList;
        }
        if (typeof onFilesAdded === 'function') onFilesAdded(added);
        if (typeof onChange === 'function') onChange(nextList);
      }
    };

    /** @param {any} item */
    const handleRemove = (item) => {
      if (isDisabled) return;
      const nextList = resolvedFiles.filter((f) => f.id !== item.id);
      this.lastError.value = null;
      if (!isControlled) {
        this.internalFiles.value = nextList;
      }
      if (typeof onFileRemove === 'function') onFileRemove(item);
      if (typeof onChange === 'function') onChange(nextList);
    };

    return h(
      'nc-file-upload',
      {
        ...rest,
        class: cx('nc-file-upload', cls, className),
      },
      h('input', {
        ref: this.inputRef,
        type: 'file',
        class: 'nc-file-upload-input',
        accept,
        multiple,
        disabled: isDisabled,
        tabindex: -1,
        'aria-hidden': 'true',
        onChange: (/** @type {any} */ e) => {
          const list = e?.target?.files;
          if (list && list.length > 0) {
            processFiles(list);
          }
          if (e?.target) {
            try {
              e.target.value = '';
            } catch {
              // Ignore read-only value in mock DOMs
            }
          }
        },
      }),
      h(
        'div',
        {
          role: 'button',
          tabindex: isDisabled ? -1 : 0,
          'aria-disabled': isDisabled ? 'true' : undefined,
          'aria-invalid': hasZoneError ? 'true' : undefined,
          'aria-labelledby': field?.labelId,
          'aria-describedby': field?.describedById,
          class: cx(
            'nc-file-upload-zone',
            isDragging && !isDisabled && 'nc-file-upload-zone-active',
            isDisabled && 'nc-file-upload-zone-disabled',
            hasZoneError && 'nc-file-upload-zone-error',
          ),
          onClick: openPicker,
          onKeyDown: (/** @type {any} */ e) => {
            if (isDisabled) return;
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
              e.preventDefault();
              openPicker();
            }
          },
          onDragEnter: (/** @type {any} */ e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            if (isDisabled) return;
            this.dragDepth += 1;
            this.isDragging.value = true;
          },
          onDragOver: (/** @type {any} */ e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
          },
          onDragLeave: (/** @type {any} */ e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            this.dragDepth = Math.max(0, this.dragDepth - 1);
            if (this.dragDepth === 0) {
              this.isDragging.value = false;
            }
          },
          onDrop: (/** @type {any} */ e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            this.dragDepth = 0;
            this.isDragging.value = false;
            if (isDisabled) return;
            const dropped = e?.dataTransfer?.files;
            if (dropped) {
              processFiles(dropped);
            }
          },
        },
        h(
          'span',
          { class: 'nc-file-upload-icon', 'aria-hidden': 'true' },
          h(NcIcon, { name: 'upload', size: '36px' }),
        ),
        h(
          'div',
          { class: 'nc-file-upload-title' },
          title,
          browseLabel ? ' ' : null,
          browseLabel ? h('span', { class: 'nc-file-upload-browse' }, browseLabel) : null,
        ),
        hint ? h('div', { class: 'nc-file-upload-hint' }, hint) : null,
        (typeof resolvedError === 'string' && resolvedError) || lastError
          ? h(
              'div',
              { class: 'nc-file-upload-item-error-msg', role: 'alert' },
              typeof resolvedError === 'string' && resolvedError ? resolvedError : lastError,
            )
          : null,
      ),
      resolvedFiles.length > 0
        ? h(
            'ul',
            { class: 'nc-file-upload-list', role: 'list' },
            ...resolvedFiles.map((item) =>
              h(
                'li',
                {
                  key: item.id,
                  class: cx('nc-file-upload-item', item.error && 'nc-file-upload-item-error'),
                },
                h(
                  'span',
                  { class: 'nc-file-upload-item-icon', 'aria-hidden': 'true' },
                  h(NcIcon, { name: item.error ? 'alert-circle' : 'file-text', size: '18px' }),
                ),
                h(
                  'div',
                  { class: 'nc-file-upload-item-info' },
                  h('span', { class: 'nc-file-upload-item-name' }, item.name),
                  h('span', { class: 'nc-file-upload-item-size' }, formatFileSize(item.size)),
                  item.error
                    ? h('span', { class: 'nc-file-upload-item-error-msg', role: 'alert' }, item.error)
                    : null,
                ),
                h(
                  NcButton,
                  {
                    variant: 'ghost',
                    status: 'secondary',
                    size: 'sm',
                    iconOnly: true,
                    disabled: isDisabled,
                    'aria-label':
                      typeof removeAriaLabel === 'function' ? removeAriaLabel(item) : 'Remove file',
                    onClick: () => handleRemove(item),
                  },
                  h(NcIcon, { name: 'close', size: '14px' }),
                ),
              ),
            ),
          )
        : null,
    );
  }
}
