/**
 * Pure markdown/HTML helpers for the chat UI.
 * Safe to import from browser modules and from Node tests.
 */

/**
 * Escape HTML special characters. Never falls back to identity.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
  if (str == null || str === false) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Allow only http(s) absolute URLs and path-absolute same-origin paths.
 * Rejects javascript:, data:, vbscript:, protocol-relative //, etc.
 * @param {string} href
 * @returns {boolean}
 */
export function isSafeHref(href) {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  // Path-absolute, same origin (no scheme). Disallow //evil.com
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    // Block control chars and whitespace in path
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return false;
    // Block backslashes: browsers parse \ as / for http(s) URLs, so
    // '/\evil.com' resolves to https://evil.com/ — a cross-origin hop
    // dressed as a same-origin path.
    if (trimmed.includes('\\')) return false;
    return true;
  }
  // Absolute http(s) only
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol === 'mailto:') {
    const address = trimmed.replace(/^mailto:/i, '');
    if (!address || /[\u0000-\u001f\u007f\s]/.test(address)) return false;
    if (/javascript:/i.test(address)) return false;
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // Reject credentials in URL (user:pass@host)
  if (url.username || url.password) return false;
  return true;
}

/**
 * Render a markdown [label](href) as safe HTML.
 * Unsafe schemes become plain escaped text of the original markdown.
 * @param {string} label - already HTML-escaped label text
 * @param {string} href - raw href (may be entity-encoded from prior escapeHtml pass)
 * @returns {string}
 */
export function formatSafeMarkdownLink(label, href) {
  // reverse the most common entity encodings that escapeHtml applied to the URL
  const rawHref = String(href || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");

  if (!isSafeHref(rawHref)) {
    // Keep readable plain text; do not emit an anchor
    return `[${label}](${escapeHtml(rawHref)})`;
  }

  // Re-escape href for attribute context
  const safeAttr = escapeHtml(rawHref);
  return `<a href="${safeAttr}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

/**
 * Apply link transform to already-escaped markdown HTML source.
 * @param {string} html
 * @returns {string}
 */
export function applySafeMarkdownLinks(html) {
  return String(html).replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) =>
    formatSafeMarkdownLink(label, href)
  );
}

let inlineNonce = 0;

function inlineMarkdown(text) {
  const codes = [];
  const nonce = `\u0000c${inlineNonce++}\u0000`;
  let html = escapeHtml(text).replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `${nonce}${codes.length - 1}${nonce}`;
  });
  html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
  html = applySafeMarkdownLinks(html);
  const token = new RegExp(`${nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)${nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g');
  return html.replace(token, (_, index) => `<code>${codes[Number(index)]}</code>`);
}

function renderFence(lang, code) {
  const clean = String(lang || '').trim();
  const safeLang = /^[A-Za-z0-9_+#.-]{1,32}$/.test(clean) ? clean : '';
  const label = escapeHtml(safeLang || 'text');
  const klass = safeLang ? ` class="language-${safeLang}"` : '';
  return `<div class="md-codeblock"><div class="md-codeblock-header"><span class="md-code-lang">${label}</span><button type="button" class="md-code-copy" data-code-copy>Copy</button></div><pre class="md-code-scroll"><code${klass}>${escapeHtml(code)}</code></pre></div>`;
}

function splitTableRow(line) {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').map(cell => cell.trim());
}

function isTableStart(lines, index) {
  const header = lines[index];
  const separator = lines[index + 1];
  if (!header || !separator || !header.includes('|')) return false;
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(separator);
}

function isBlockLine(lines, index) {
  const line = lines[index];
  if (!line) return false;
  return /^```/.test(line)
    || /^(#{1,4})\s+\S/.test(line)
    || /^>\s?/.test(line)
    || /^[-*]\s+\S/.test(line)
    || /^\d+\.\s+\S/.test(line)
    || isTableStart(lines, index);
}

/**
 * Render a markdown subset to HTML.
 * Fenced code is removed before inline transforms, then escaped on its own,
 * so bold, italic, lists, and line breaks never rewrite code.
 * @param {unknown} text
 * @returns {string}
 */
export function renderMarkdown(text) {
  if (text == null || text === false) return '';
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let index = 0;
  while (index < lines.length) {
    const indexAtStart = index;
    const line = lines[index];
    // Any run of 3+ backticks opens a fence. The first token is the language;
    // the rest of the info string is ignored. A shorter closer must not match,
    // and a longer one must, or CommonMark nested fences never advance.
    const fence = line.match(/^(`{3,})\s*([^\s`]*)/);
    if (fence) {
      const fenceLen = fence[1].length;
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
      const code = [];
      index += 1;
      while (index < lines.length && !closeRe.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      out.push(renderFence(fence[2], code.join('\n')));
      continue;
    }
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    if (isTableStart(lines, index)) {
      const header = splitTableRow(lines[index]);
      index += 2;
      const body = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim() !== '') {
        body.push(splitTableRow(lines[index]));
        index += 1;
      }
      const head = header.map(cell => `<th>${inlineMarkdown(cell)}</th>`).join('');
      const rows = body.map(row => `<tr>${row.map(cell => `<td>${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="md-table-scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`);
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^>\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${quote.map(part => inlineMarkdown(part)).join('<br>')}</blockquote>`);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^[-*]\s+/.test(lines[index])) {
        items.push(`<li>${inlineMarkdown(lines[index].replace(/^[-*]\s+/, ''))}</li>`);
        index += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\d+\.\s+/.test(lines[index])) {
        items.push(`<li>${inlineMarkdown(lines[index].replace(/^\d+\.\s+/, ''))}</li>`);
        index += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim() !== '' && !isBlockLine(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (paragraph.length > 0) {
      out.push(`<p>${paragraph.map(part => inlineMarkdown(part)).join('<br>')}</p>`);
    }
    // No branch advanced. Consume this line as escaped text so the loop is
    // guaranteed to terminate for every input, including a fence-shaped line
    // that no opener recognized.
    if (index === indexAtStart) {
      out.push(`<p>${inlineMarkdown(lines[index])}</p>`);
      index += 1;
    }
  }
  return out.join('');
}
