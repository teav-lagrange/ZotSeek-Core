import { test } from 'node:test';
import assert from 'node:assert/strict';
import { highlightSnippet, snippetTerms } from '../src/ui/snippet-highlights';

test('whole Unicode words, combining accents, apostrophes and compounds', () => {
  const terms = snippetTerms(['«école»', 'ÉTAT', 'santé', 'santé-travail', '中国']);
  assert.equal(highlightSnippet("l’E\u0301cole écoles état santé-travail 中国", terms),
    'l’<mark>École</mark> écoles <mark>état</mark> <mark>santé-travail</mark> <mark>中国</mark>');
});

test('markup and entities cannot be matched again or injected', () => {
  assert.equal(highlightSnippet('AT&T <b>mark</b> a.b acb', snippetTerms(['AT&T','amp','mark','a.b'])),
    '<mark>AT&amp;T</mark> &lt;b&gt;<mark>mark</mark>&lt;/b&gt; <mark>a.b</mark> acb');
});
