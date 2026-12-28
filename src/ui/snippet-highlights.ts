// Common words not worth highlighting in snippets (English query stopwords).
const SNIPPET_STOPWORDS = new Set<string>([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
  'with', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this',
  'that', 'these', 'those', 'from', 'how', 'do', 'does', 'did', 'can', 'we',
  'they', 'their', 'them', 'about', 'into', 'than', 'then', 'but', 'not',
]);

export function snippetTerms(terms: string[]): string[] {
  const clean = terms.map(term => term.normalize('NFC').toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ''));
  return [...new Set(clean.filter(s => s.length > 1 && !SNIPPET_STOPWORDS.has(s)))]
    .sort((a,b) => b.length - a.length);
}

const entities: Record<string,string> = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' };
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, c => entities[c]);
}

/** Match original text once. Never search HTML entities or generated tags. */
export function highlightSnippet(input: string, terms: string[]): string {
  const text = input.normalize('NFC');
  if (!terms.length) return escapeHtml(text);
  const pattern = terms.map(t => t.replace(/[.*+?^$|()[\]{}\\]/g, '\\$&')).join('|');
  const edge = '[\\p{L}\\p{M}\\p{N}_]';
  const re = new RegExp('(?<!' + edge + ')(?:' + pattern + ')(?!' + edge + ')', 'giu');
  let html = '', last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index!;
    html += escapeHtml(text.slice(last, start)) + '<mark>' + escapeHtml(match[0]) + '</mark>';
    last = start + match[0].length;
  }
  return html + escapeHtml(text.slice(last));
}
