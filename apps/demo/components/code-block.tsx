import { Component, Signal, inject } from '@nulweld/web';
import { I18N_TOKEN } from '@nulweld/i18n';
import { RcButton, RcIcon, TOAST_TOKEN } from '@nulweld/ui';

export type CodeLanguage = 'tsx' | 'ts' | 'scss' | 'bash' | 'json' | 'html';

interface CodeToken {
  readonly kind: 'plain' | 'kw' | 'str' | 'num' | 'cmt' | 'dec' | 'tag' | 'type' | 'fn' | 'prop';
  readonly text: string;
}

const TS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'class', 'extends', 'implements',
  'function', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'of', 'in', 'while', 'switch',
  'case', 'break', 'continue', 'new', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'typeof',
  'instanceof', 'true', 'false', 'null', 'undefined', 'void', 'readonly', 'private', 'public',
  'protected', 'get', 'set', 'this', 'super', 'static',
]);

const BASH_KEYWORDS = new Set([
  'npm', 'npx', 'node', 'nulweld', 'run', 'start', 'test', 'audit', 'build', 'dev', 'init', 'server',
]);

const SCSS_AT_KEYWORDS = new Set([
  '@use', '@import', '@mixin', '@include', '@if', '@else', '@media', '@layer', '@keyframes', '@content',
]);

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '-';
}

function isTsIdentPart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/**
 * Pure zero-dependency syntax tokenizer returning typed VNode token spans.
 * Renders strictly via virtual DOM text nodes and span elements.
 */
export function tokenizeCode(source: string, lang: CodeLanguage): CodeToken[] {
  const tokens: CodeToken[] = [];
  const push = (kind: CodeToken['kind'], text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      tokens[tokens.length - 1] = { kind, text: prev.text + text };
    } else {
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    // Line comments
    if ((lang === 'bash' && ch === '#') || (lang !== 'bash' && lang !== 'json' && ch === '/' && next === '/')) {
      const start = i;
      while (i < n && source[i] !== '\n') i++;
      push('cmt', source.slice(start, i));
      continue;
    }

    // Block comments /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < n) i += 2;
      push('cmt', source.slice(start, i));
      continue;
    }

    // HTML comments <!-- ... -->
    if (lang === 'html' && ch === '<' && source.slice(i, i + 4) === '<!--') {
      const start = i;
      const end = source.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      push('cmt', source.slice(start, i));
      continue;
    }

    // Strings & template literals
    if (ch === "'" || ch === '"' || (ch === '`' && lang !== 'json')) {
      const quote = ch;
      const start = i;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n) i++;
      const lit = source.slice(start, i);
      if (lang === 'json') {
        let look = i;
        while (look < n && (source[look] === ' ' || source[look] === '\t')) look++;
        push(source[look] === ':' ? 'prop' : 'str', lit);
      } else {
        push('str', lit);
      }
      continue;
    }

    // Decorators / SCSS @-rules
    if (ch === '@' && i + 1 < n && isIdentStart(source[i + 1])) {
      const start = i;
      i++;
      while (i < n && isIdentPart(source[i])) i++;
      const word = source.slice(start, i);
      if (lang === 'scss' && SCSS_AT_KEYWORDS.has(word)) {
        push('kw', word);
      } else {
        push('dec', word);
      }
      continue;
    }

    // CSS custom properties (--token-name)
    if (lang === 'scss' && ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < n && isIdentPart(source[i])) i++;
      push('prop', source.slice(start, i));
      continue;
    }

    // CLI flags (--template, --out)
    if (lang === 'bash' && ch === '-' && (next === '-' || isIdentStart(next))) {
      const start = i;
      i++;
      while (i < n && isIdentPart(source[i])) i++;
      push('prop', source.slice(start, i));
      continue;
    }

    // JSX / HTML tags (<Component, </div, <RcButton)
    if ((lang === 'tsx' || lang === 'html') && ch === '<') {
      const isClose = next === '/';
      const tagStart = isClose ? i + 2 : i + 1;
      if (tagStart < n && ((source[tagStart] >= 'a' && source[tagStart] <= 'z') || (source[tagStart] >= 'A' && source[tagStart] <= 'Z'))) {
        push('plain', isClose ? '</' : '<');
        let j = tagStart;
        while (j < n && (isTsIdentPart(source[j]) || source[j] === '-' || source[j] === '.')) j++;
        const tagName = source.slice(tagStart, j);
        push(tagName[0] >= 'A' && tagName[0] <= 'Z' ? 'type' : 'tag', tagName);
        i = j;
        continue;
      }
    }

    // Numbers
    if (isDigit(ch)) {
      const start = i;
      while (i < n && (isDigit(source[i]) || source[i] === '.' || source[i] === '_')) i++;
      if (lang === 'scss') {
        while (i < n && ((source[i] >= 'a' && source[i] <= 'z') || source[i] === '%')) i++;
      }
      push('num', source.slice(start, i));
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      const start = i;
      if (lang === 'scss' || lang === 'bash') {
        while (i < n && isIdentPart(source[i])) i++;
      } else {
        while (i < n && isTsIdentPart(source[i])) i++;
      }
      const word = source.slice(start, i);

      if (lang === 'bash') {
        push(BASH_KEYWORDS.has(word) ? 'kw' : 'plain', word);
      } else if (lang === 'scss') {
        if (word.startsWith('$')) push('dec', word);
        else if (source[i] === '(') push('fn', word);
        else push('plain', word);
      } else if (lang === 'json') {
        push(word === 'true' || word === 'false' || word === 'null' ? 'kw' : 'plain', word);
      } else {
        if (TS_KEYWORDS.has(word)) {
          push('kw', word);
        } else if (word[0] >= 'A' && word[0] <= 'Z' && word.length > 1) {
          push('type', word);
        } else if (source[i] === '(') {
          push('fn', word);
        } else {
          push('plain', word);
        }
      }
      continue;
    }

    push('plain', ch);
    i++;
  }

  return tokens;
}

export interface CodeBlockProps {
  readonly code: string;
  readonly language?: CodeLanguage;
  readonly title?: string;
  readonly compact?: boolean;
  readonly class?: string;
}

@Component()
export class CodeBlock extends Component<CodeBlockProps> {
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN, { optional: true }) ?? null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  @Signal() copied = false;

  onDestroy() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private handleCopy = () => {
    const { code, language = 'tsx', title } = this.props;
    const { t } = this.i18n;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(code).catch(() => {});
    }
    this.copied = true;
    if (this.toast) {
      this.toast.show({
        title: t('SITE.COPY_TOAST_TITLE'),
        message: title ? `${title} (${language.toUpperCase()})` : `${language.toUpperCase()} snippet`,
        status: 'success',
        durationMs: 2000,
      });
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.copied = false;
      this.timer = null;
    }, 1800);
  };

  render() {
    const {
      code,
      language = 'tsx',
      title,
      compact = false,
      class: extraClass,
    } = this.props;
    const { t } = this.i18n;
    const tokens = tokenizeCode(code, language);

    return (
      <div class={['nw-code', compact ? 'nw-code--compact' : '', extraClass || ''].filter(Boolean).join(' ')}>
        <div class="nw-code-header">
          <div class="nw-code-meta">
            <span class="nw-code-dots" aria-hidden="true">
              <span class="nw-code-dot" />
              <span class="nw-code-dot" />
              <span class="nw-code-dot" />
            </span>
            {title ? <span class="nw-code-title">{title}</span> : null}
            <span class="nw-code-lang">{language}</span>
          </div>
          <RcButton
            variant="ghost"
            status="secondary"
            size="sm"
            onClick={this.handleCopy}
            aria-label={`${t('SITE.COPY')} ${title || language}`}
          >
            <RcIcon name={this.copied ? 'checkmark' : 'copy'} size="14px" />
            <span>{this.copied ? t('SITE.COPIED') : t('SITE.COPY')}</span>
          </RcButton>
        </div>
        <pre class="nw-code-pre">
          <code class="nw-code-inner">
            {tokens.map((tok, idx) =>
              tok.kind === 'plain' ? (
                tok.text
              ) : (
                <span key={idx} class={`nw-tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
          </code>
        </pre>
      </div>
    );
  }
}
