/** Local and registered models, downloads, coverage and model switching. */
import { getString } from '../utils/locale';
import { getAllModels, getActiveModelId, getModel, removeServerModel, type ModelConfig } from '../core/model-registry';
import { isModelOnDisk, ensureModelDownloaded, removeModelFiles } from '../core/model-download';
import { getVectorStore } from '../core/storage-factory';
import { indexingEngine } from '../core/indexing-engine';
import { docAlive, type PreferenceEvents } from './preferences-events';

declare const Services: any;
declare const Zotero: any;

/** Re-entrancy guard: prevents two rapid model-change events from racing. */
let modelSwitchInProgress = false;

function confirmDownload(model: ModelConfig): boolean {
  return Services.prompt.confirm(null, 'Download model',
    `Selecting ${model.label} downloads about ${model.approxSizeMB} MB once from huggingface.co `
    + `to your computer. None of your library is sent anywhere. Continue?`);
}

async function maybePromptReindex(doc: any, modelId: string): Promise<void> {
  const { covered, total } = await getVectorStore().getCoverage(modelId);
  if (total === 0 || covered >= total) return;
  const missing = total - covered;
  const yes = Services.prompt.confirm(null, 'Index remaining items',
    `This model covers ${covered} of ${total} items in the ZotSeek index. Try to index the remaining ${missing} `
    + `in the background now? You can keep using Zotero while it runs.`);
  if (yes) {
    const zs = (typeof Zotero !== 'undefined') ? (Zotero as any).ZotSeek : null;
    if (zs && zs.api && typeof zs.api.reindexForActiveModel === 'function') {
      await zs.api.reindexForActiveModel();
      // Guard: prefs window may have been closed while reindex ran
      if (docAlive(doc)) await renderCoverage(doc);
    } else {
      if (docAlive(doc)) {
        const statusEl = doc.getElementById('zotseek-embeddingModel-status');
        if (statusEl) statusEl.textContent = 'Could not start indexing; try reopening preferences.';
      }
    }
  }
}

export async function populateModelMenu(doc: any): Promise<void> {
  const menu = doc.getElementById('zotseek-pref-embeddingModel');
  if (!menu) return;
  const popup = menu.querySelector('menupopup');
  if (!popup) return;
  popup.replaceChildren();
  for (const m of getAllModels()) {
    const onDisk = m.runtime === 'server' ? true : (m.bundled || await isModelOnDisk(m));
    const status = m.runtime === 'server'
      ? `via ${m.baseUrl}`
      : (m.bundled ? 'Bundled' : (onDisk ? 'Downloaded' : `Download · ${m.approxSizeMB} MB`));
    const mi = doc.createXULElement('menuitem');
    mi.setAttribute('value', m.id);
    mi.setAttribute('label', `${m.label} · ${m.dimensions}d${m.multilingual ? ' · multilingual' : ''} · ${status}`);
    popup.appendChild(mi);
  }
  const active = getActiveModelId();
  const items = popup.querySelectorAll('menuitem');
  for (let i = 0; i < items.length; i++) {
    if (items[i].getAttribute('value') === active) { menu.selectedIndex = i; break; }
  }
}

async function renderCoverage(doc: any): Promise<void> {
  const active = getActiveModelId();
  const { covered, total } = await getVectorStore().getCoverage(active);
  const el = doc.getElementById('zotseek-embeddingModel-coverage');
  if (!el) return;
  el.replaceChildren();
  const text = doc.createElement('span');
  text.textContent = total === 0
    ? 'No items indexed yet.'
    : `${covered} of ${total} items in the ZotSeek index covered by the active model.`;
  el.appendChild(text);
  // When the active model has incomplete index coverage, offer a button
  // to index the missing items (without having to switch models to get the prompt).
  if (total > 0 && covered < total) {
    const zs = (typeof Zotero !== 'undefined') ? (Zotero as any).ZotSeek : null;
    const busy = !!(zs && zs.indexing);
    const btn = doc.createElement('button') as any;
    btn.style.cssText = 'margin-left:8px;';
    btn.textContent = busy ? 'Indexing in the background...' : `Index remaining ${total - covered}`;
    btn.disabled = busy;
    if (!busy) {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Indexing in the background...';
        try {
          if (zs && zs.api && typeof zs.api.reindexForActiveModel === 'function') {
            await zs.api.reindexForActiveModel();
          }
        } catch { /* progress + errors are surfaced by the indexing UI */ }
        if (docAlive(doc)) await renderCoverage(doc);
      });
    }
    el.appendChild(btn);
  }
}

export async function renderManageModels(doc: any): Promise<void> {
  const host = doc.getElementById('zotseek-manageModels');
  if (!host) return;
  host.replaceChildren();
  host.style.cssText = 'display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px 12px;align-items:center;';
  const active = getActiveModelId();
  const statsByModel = new Map(
    (await getVectorStore().getPerModelStats()).map(s => [s.modelId, s]));
  for (const m of getAllModels()) {
    if (m.runtime !== 'server') {
      const onDisk = m.bundled || await isModelOnDisk(m);
      if (!onDisk) continue;
    }
    const label = doc.createElement('span');
    const labelText = m.runtime === 'server'
      ? `${m.label} · ${m.dimensions}d · via server (${m.baseUrl})`
      : `${m.label} · ${m.dimensions}d`;
    label.textContent = labelText;
    label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    label.title = labelText;
    // Per-model index statistics (items / chunks / embedding storage).
    const st = statsByModel.get(m.id);
    const statsEl = doc.createElement('span');
    statsEl.style.cssText = 'font-size:11px;opacity:.6;white-space:nowrap;';
    if (st && st.chunks > 0) {
      const mb = st.storageBytes / 1024 / 1024;
      statsEl.textContent = `${st.items} items · ${st.chunks} chunks · ${mb >= 1 ? mb.toFixed(0) + ' MB' : '<1 MB'}`;
    } else {
      statsEl.textContent = 'not indexed';
    }
    const btn = doc.createElement('button') as any;
    const removable = !m.bundled && m.id !== active;
    btn.textContent = 'Remove';
    btn.disabled = !removable;
    if (!removable) {
      btn.title = m.bundled
        ? 'Built-in model, included with ZotSeek and cannot be removed'
        : 'Active model, switch to another model first to remove this one';
    }
    btn.addEventListener('click', async () => {
      const yes = Services.prompt.confirm(null, 'Remove model',
        m.runtime === 'server'
          ? `Remove ${m.label} from ZotSeek and delete its embeddings from your library? The server itself is not touched.`
          : `Remove ${m.label} files and its embeddings from your library?`);
      if (!yes) return;
      if (indexingEngine.busy) {
        Services.prompt.alert(null, 'ZotSeek', getString('indexing-alreadyInProgress'));
        return;
      }
      await indexingEngine.removeModel(m.id, async () => {
        if (m.runtime === 'server') removeServerModel(m.id);
        else await removeModelFiles(m);
      });
      if (docAlive(doc)) await renderManageModels(doc);
      if (docAlive(doc)) await populateModelMenu(doc);
    });
    const reason = doc.createElement('span');
    reason.textContent = removable ? '' : (m.bundled ? 'Built-in' : 'Active');
    reason.style.cssText = 'font-size:11px;opacity:.6;white-space:nowrap;';
    host.append(label, statsEl, reason, btn);
  }
  const note = doc.createElement('div');
  note.textContent = 'Remove deletes a downloaded model and its embeddings. The built-in model and the active model cannot be removed.';
  note.style.cssText = 'font-size:11px;opacity:.6;margin-top:8px;grid-column: 1 / -1;';
  host.appendChild(note);
}

export async function refreshModelPreferences(doc: Document): Promise<void> {
  await populateModelMenu(doc);
  if (docAlive(doc)) await renderCoverage(doc);
  if (docAlive(doc)) await renderManageModels(doc);
}

async function prepareModel(model: ModelConfig, status: (text: string) => void): Promise<boolean> {
  if (model.runtime === 'server' || model.bundled || await isModelOnDisk(model)) return true;
  if (!confirmDownload(model)) return false;
  status(`Downloading ${model.label}...`);
  await ensureModelDownloaded(model, (done, total) => {
    status(`Downloading ${model.label}: file ${done} of ${total}`);
  });
  return true;
}

async function selectModel(doc: Document, model: ModelConfig): Promise<void> {
  if (modelSwitchInProgress) return;
  modelSwitchInProgress = true;
  const status = (text: string) => {
    if (!docAlive(doc)) return;
    const label = doc.getElementById('zotseek-embeddingModel-status');
    if (label) label.textContent = text;
  };
  try {
    if (!await prepareModel(model, status)) {
      if (docAlive(doc)) await populateModelMenu(doc);
      return;
    }
    if (indexingEngine.busy) {
      if (docAlive(doc)) await populateModelMenu(doc);
      throw new Error(getString('indexing-alreadyInProgress'));
    }
    await indexingEngine.setModel(model.id);
    status('');
    if (docAlive(doc)) await refreshModelPreferences(doc);
    await maybePromptReindex(doc, model.id);
  } catch (e: any) {
    status(`Failed: ${e?.message || e}`);
  } finally {
    modelSwitchInProgress = false;
  }
}

export function bindModelMenu(doc: Document, events: PreferenceEvents): void {
  const menu = doc.getElementById('zotseek-pref-embeddingModel') as any;
  events.on(menu, 'command', async () => {
    const id = menu.selectedItem?.getAttribute('value');
    const model = id && getModel(id);
    if (model) await selectModel(doc, model);
  });
}
