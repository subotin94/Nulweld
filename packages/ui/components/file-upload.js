// @ts-check
/**
 * @nulweld/ui — RcFileUpload (`<rc-file-upload>`).
 * 1:1 Resolve Components drag-and-drop & click-to-browse file uploader with
 * drag-depth flicker protection, accept/maxFileSize/maxFiles/custom validation,
 * and accessible file list management.
 * Zero external dependencies; browser-safe.
 */

import { h, useContext, useState, useRef } from '../../core/index.js';
import { cx, unwrap, isSignalLike, nextInstanceId, FieldContext } from './shared.js';
import { RcIcon } from './icon.js';
import { RcButton } from './button.js';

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
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (rules.length === 0) return true;

  const fileName = String(file?.name ?? '').toLowerCase();
  const fileType = String(file?.type ?? '').toLowerCase();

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
 * 1:1 Resolve `<rc-file-upload>` dropzone + selected file list.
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
export function RcFileUpload(props = {}) {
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
  } = props;

  const field = useContext(FieldContext);
  const inputRef = useRef(/** @type {any} */ (null));
  const dragDepthRef = useRef(0);

  const isDisabled = Boolean(unwrap(disabled));
  const isSignalFiles = isSignalLike(files);
  const isControlled = files !== undefined && (isSignalFiles || typeof onChange === 'function');
  const [internalFiles, setInternalFiles] = useState(
    /** @type {any[]} */ (Array.isArray(unwrap(files)) ? [...unwrap(files)] : []),
  );
  const [isDragging, setIsDragging] = useState(false);
  const [lastError, setLastError] = useState(/** @type {string | null} */ (null));

  const resolvedFiles = isControlled
    ? Array.isArray(unwrap(files))
      ? unwrap(files)
      : []
    : internalFiles;

  const resolvedError = unwrap(error);
  const hasZoneError = Boolean(resolvedError || field?.invalid || field?.error || lastError);

  function openPicker() {
    if (isDisabled) return;
    if (inputRef.current && typeof inputRef.current.click === 'function') {
      inputRef.current.click();
    }
  }

  /** @param {any} rawFileList */
  function processFiles(rawFileList) {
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
        id: nextInstanceId('rc-file'),
        name: String(file?.name ?? 'untitled'),
        size: Number(file?.size ?? 0),
        type: String(file?.type ?? ''),
        file,
      });
    }

    if (errors.length > 0) {
      setLastError(errors[0].reason);
      if (typeof onError === 'function') onError(errors);
    } else if (added.length > 0) {
      setLastError(null);
    }

    if (added.length > 0) {
      const nextList = [...baseList, ...added];
      if (!isControlled) {
        setInternalFiles(nextList);
      }
      if (typeof onFilesAdded === 'function') onFilesAdded(added);
      if (typeof onChange === 'function') onChange(nextList);
    }
  }

  /** @param {any} item */
  function handleRemove(item) {
    if (isDisabled) return;
    const nextList = resolvedFiles.filter((f) => f.id !== item.id);
    setLastError(null);
    if (!isControlled) {
      setInternalFiles(nextList);
    }
    if (typeof onFileRemove === 'function') onFileRemove(item);
    if (typeof onChange === 'function') onChange(nextList);
  }

  return h(
    'rc-file-upload',
    {
      ...rest,
      class: cx('rc-file-upload', cls, className),
    },
    h('input', {
      ref: inputRef,
      type: 'file',
      class: 'rc-file-upload-input',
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
          'rc-file-upload-zone',
          isDragging && !isDisabled && 'rc-file-upload-zone-active',
          isDisabled && 'rc-file-upload-zone-disabled',
          hasZoneError && 'rc-file-upload-zone-error',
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
          dragDepthRef.current += 1;
          setIsDragging(true);
        },
        onDragOver: (/** @type {any} */ e) => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
        },
        onDragLeave: (/** @type {any} */ e) => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDragging(false);
          }
        },
        onDrop: (/** @type {any} */ e) => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
          dragDepthRef.current = 0;
          setIsDragging(false);
          if (isDisabled) return;
          const dropped = e?.dataTransfer?.files;
          if (dropped) {
            processFiles(dropped);
          }
        },
      },
      h(
        'span',
        { class: 'rc-file-upload-icon', 'aria-hidden': 'true' },
        h(RcIcon, { name: 'upload', size: '36px' }),
      ),
      h(
        'div',
        { class: 'rc-file-upload-title' },
        title,
        browseLabel ? ' ' : null,
        browseLabel ? h('span', { class: 'rc-file-upload-browse' }, browseLabel) : null,
      ),
      hint ? h('div', { class: 'rc-file-upload-hint' }, hint) : null,
      (typeof resolvedError === 'string' && resolvedError) || lastError
        ? h(
            'div',
            { class: 'rc-file-upload-item-error-msg', role: 'alert' },
            typeof resolvedError === 'string' && resolvedError ? resolvedError : lastError,
          )
        : null,
    ),
    resolvedFiles.length > 0
      ? h(
          'ul',
          { class: 'rc-file-upload-list', role: 'list' },
          ...resolvedFiles.map((item) =>
            h(
              'li',
              {
                key: item.id,
                class: cx('rc-file-upload-item', item.error && 'rc-file-upload-item-error'),
              },
              h(
                'span',
                { class: 'rc-file-upload-item-icon', 'aria-hidden': 'true' },
                h(RcIcon, { name: item.error ? 'alert-circle' : 'file-text', size: '18px' }),
              ),
              h(
                'div',
                { class: 'rc-file-upload-item-info' },
                h('span', { class: 'rc-file-upload-item-name' }, item.name),
                h('span', { class: 'rc-file-upload-item-size' }, formatFileSize(item.size)),
                item.error
                  ? h('span', { class: 'rc-file-upload-item-error-msg', role: 'alert' }, item.error)
                  : null,
              ),
              h(
                RcButton,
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
                h(RcIcon, { name: 'close', size: '14px' }),
              ),
            ),
          ),
        )
      : null,
  );
}
