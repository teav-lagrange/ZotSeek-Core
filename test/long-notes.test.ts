import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkNotesEx } from '../src/utils/chunker';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { textExtractor } from '../src/core/text-extractor';

const note = (text: string) => ({ key: 'NOTE0001', text });
const body = 'motif '.repeat(1799) + 'motif';

test('note chunks include the title in the limit and preserve an oversized sentence with Unicode', () => {
  for (const text of ['a'.repeat(7997), 'a'.repeat(7998), 'a'.repeat(7996) + '😀tail', body + '\n\nEND']) {
    const { chunks, wasTruncated } = chunkNotesEx('T', [note(text)], {maxTokens:2000, maxChars:10000});
    assert.equal(wasTruncated, false);
    assert.equal(chunks.length, text.endsWith('END') ? 3 : text.length === 7997 ? 1 : 2);
    assert.equal(chunks.map(c => c.text.slice(3)).join('').replace(/\s/g,''), text.replace(/\s/g,''));
    for (const c of chunks) {
      assert.equal(c.noteKey, 'NOTE0001');
      assert.ok(c.text.length <= 8000);
      assert.doesNotMatch(c.text, /[\ud800-\udfff]/u);
      assert.equal(c.pageNumber, undefined);
    }
  }
});

test('one budget across notes distinguishes an exact fit from omitted note content', () => {
  const split = (texts: string[]) => chunkNotesEx('T', texts.map(note), {maxChunks:2});
  assert.equal(split([body]).wasTruncated, false);
  assert.equal(split([body,' ']).wasTruncated, false);
  assert.equal(split([body,'tail']).wasTruncated, true);
  assert.equal(split([body.repeat(2)]).wasTruncated, true);
  assert.equal(split([body.repeat(2)]).chunks.length, 2);
});

test('stored notes match actual local pipeline inputs and the cap sets item coverage', async () => {
  const {store,zotero:z,db} = await openTestStore({'zotseek.indexNotes':true,'zotseek.maxTokens':2000});
  z.Libraries.get = () => ({libraryType:'user'});
  const model = getActiveModelId();
  const inputs: string[] = [];
  let text = body;
  const item = {id: 42, key:'ARTICLE1', libraryID:1, getDisplayTitle:()=>'T', getField:()=>'Summary', getNotes:()=>[9]};
  z.Items.get = () => item;
  z.Items.getAsync = async () => ({key:'NOTE0001',getNote:()=>text});
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => false,
    async embedDocuments() { throw Error('unexpected server call'); },
    async embed(input) {
      inputs.push(input);
      return {embedding:[input.charCodeAt(input.length-1), 1], modelId:model, processingTimeMs:1};
    },
    async setModel() { throw Error('unexpected model switch'); },
  });
  const run = () => engine.run(() => engine.process(store, {info(){},warn(){}}, [item], model,
    {kind:'auto',mode:'abstract'}, () => {}));
  await run();
  const rows = await store.getItemChunksByIdentity('user',item.key);
  assert.deepEqual(rows.map(r => r.chunkText), inputs);
  assert.ok(inputs.every(text => text.length <= 8000));
  assert.equal(rows.filter(r=>r.noteKey === 'NOTE0001').length, 2);
  assert.ok(inputs.at(-1)?.endsWith('motif'));
  text = body.slice(0,-1) + 'x';
  assert.equal((await run()).reused, 2);
  assert.ok(inputs.at(-1)?.endsWith('motix'));
  z.prefs.set('zotseek.maxChunksPerPaper', 1);
  assert.deepEqual((await run()).truncated, ['T']);
  assert.equal(db.prepare('SELECT was_truncated FROM zotseek.item_models').all()[0].was_truncated,1);
  const clipped = await textExtractor.extractChunksFromItem(item as any, 'abstract');
  text = clipped!.chunks.at(-1)!.text.slice(3);
  assert.equal((await run()).recorded, 1);
  assert.equal(db.prepare('SELECT was_truncated FROM zotseek.item_models').all()[0].was_truncated,0);
});
