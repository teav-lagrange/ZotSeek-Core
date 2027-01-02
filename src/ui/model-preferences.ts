/** Local and registered models, downloads, coverage and model switching. */
import { getString } from '../utils/locale';
import { getAllModels, getActiveModelId, getModel, removeServerModel, type ModelConfig } from '../core/model-registry';
import { isModelOnDisk, ensureModelDownloaded, removeModelFiles } from '../core/model-download';
import { getVectorStore } from '../core/storage-factory';
import { indexingEngine } from '../core/indexing-engine';
import { docAlive, type PreferenceEvents } from './preferences-events';

declare const Services: any;
type RefreshStats = (modelId?: string) => Promise<void>;

/** Re-entrancy guard: prevents two rapid model-change events from racing. */
let modelSwitchInProgress = false;

function confirmDownload(model: ModelConfig): boolean {
  return Services.prompt.confirm(null, getString('model-download'),
    getString('model-downloadPrompt', { model: model.label, size: model.approxSizeMB ?? 0 }));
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
      ? getString('model-server', { url: m.baseUrl ?? '' })
      : (m.bundled ? getString('model-bundled') : (onDisk ? getString('model-downloaded') : getString('model-downloadSize', { size: m.approxSizeMB ?? 0 })));
    const mi = doc.createXULElement('menuitem');
    mi.setAttribute('value', m.id);
    mi.setAttribute('label', `${m.label} · ${m.dimensions}d${m.multilingual ? ' · ' + getString('model-multilingual') : ''} · ${status}`);
    popup.appendChild(mi);
  }
  const active = getActiveModelId();
  const items = popup.querySelectorAll('menuitem');
  for (let i = 0; i < items.length; i++) {
    if (items[i].getAttribute('value') === active) { menu.selectedIndex = i; break; }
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
      ? `${m.label} · ${m.dimensions}d · ${getString('model-server', { url: m.baseUrl ?? '' })}`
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
      statsEl.textContent = getString('model-stats', { items: st.items, chunks: st.chunks, mb: mb >= 1 ? Math.round(mb) : '<1' });
    } else {
      statsEl.textContent = getString('indexing-missing');
    }
    const btn = doc.createElement('button') as any;
    const removable = !m.bundled && m.id !== active;
    btn.textContent = getString('model-remove');
    btn.disabled = !removable;
    if (!removable) {
      btn.title = m.bundled
        ? getString('model-keepBuiltIn')
        : getString('model-keepActive');
    }
    btn.addEventListener('click', async () => {
      const yes = Services.prompt.confirm(null, getString('model-removeTitle'),
        m.runtime === 'server'
          ? getString('model-removeServer', { model: m.label })
          : getString('model-removeLocal', { model: m.label }));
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
    reason.textContent = removable ? '' : getString(m.bundled ? 'model-bundled' : 'model-active');
    reason.style.cssText = 'font-size:11px;opacity:.6;white-space:nowrap;';
    host.append(label, statsEl, reason, btn);
  }
  const note = doc.createElement('div');
  note.textContent = getString('model-removeHint');
  note.style.cssText = 'font-size:11px;opacity:.6;margin-top:8px;grid-column: 1 / -1;';
  host.appendChild(note);
}

export async function refreshModelPreferences(doc: Document): Promise<void> {
  await populateModelMenu(doc);
  if (docAlive(doc)) await renderManageModels(doc);
}

async function prepareModel(model: ModelConfig, status: (text: string) => void): Promise<boolean> {
  if (model.runtime === 'server' || model.bundled || await isModelOnDisk(model)) return true;
  if (!confirmDownload(model)) return false;
  status(getString('model-downloadStart', { model: model.label }));
  await ensureModelDownloaded(model, (done, total) => {
    status(getString('model-downloadFile', { model: model.label, done, total }));
  });
  return true;
}

async function selectModel(doc: Document, model: ModelConfig, refreshStats: RefreshStats): Promise<void> {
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
    if (docAlive(doc)) await Promise.all([refreshModelPreferences(doc), refreshStats(model.id)]);
  } catch (e: any) {
    status(getString('action-error', { error: e?.message || String(e) }));
  } finally {
    modelSwitchInProgress = false;
  }
}

export function bindModelMenu(doc: Document, events: PreferenceEvents, refreshStats: RefreshStats): void {
  const menu = doc.getElementById('zotseek-pref-embeddingModel') as any;
  events.on(menu, 'command', async () => {
    const id = menu.selectedItem?.getAttribute('value');
    const model = id && getModel(id);
    if (model) await selectModel(doc, model, refreshStats);
  });
}
