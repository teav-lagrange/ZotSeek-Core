/** Probe state belongs to this pane. Only a successful, current probe can be added. */
import { sanitizeServerModelId, inferServerPrefixes, addServerModel } from '../core/model-registry';
import { ServerEmbeddingClient, type ServerClientConfig } from '../core/server-embedding-client';
import { assertLoopbackUrl } from '../core/loopback-url';
import { populateModelMenu, renderManageModels } from './model-preferences';
import { docAlive, type PreferenceEvents } from './preferences-events';

const XUL = 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';

interface ProbeState {
  generation: number;
  testing: boolean;
  connected: boolean;
  probe: { baseUrl: string; modelName: string; dims: number; apiKey?: string } | null;
}

/**
 * Heuristic: does this model name look like a dedicated embedding model?
 * The OpenAI-compatible /v1/models route cannot distinguish chat from
 * embedding models, so this is a soft warning, not a gate.
 */
function looksLikeEmbeddingModel(name: string): boolean {
  return /embed|bge|e5|gte|minilm|nomic|mxbai|arctic|snowflake|jina/i.test(name);
}

function serverSectionEls(doc: any) {
  return {
    url: doc.getElementById('zotseek-server-url') as HTMLInputElement | null,
    test: doc.getElementById('zotseek-server-test') as any,
    status: doc.getElementById('zotseek-server-status') as HTMLElement | null,
    modelRow: doc.getElementById('zotseek-server-model-row') as HTMLElement | null,
    modelMenu: doc.getElementById('zotseek-server-model-menu') as any,
    add: doc.getElementById('zotseek-server-add') as any,
    advanced: doc.getElementById('zotseek-server-advanced') as HTMLElement | null,
    queryPrefix: doc.getElementById('zotseek-server-queryPrefix') as HTMLInputElement | null,
    docPrefix: doc.getElementById('zotseek-server-docPrefix') as HTMLInputElement | null,
    apiKey: doc.getElementById('zotseek-server-apiKey') as HTMLInputElement | null,
  };
}

function setServerStatus(doc: any, text: string): void {
  const el = serverSectionEls(doc).status;
  if (el) el.textContent = text;
}

type ServerClient = Pick<ServerEmbeddingClient, 'listModels' | 'probe'>;
type Connect = (config: ServerClientConfig) => ServerClient;

/** A changed connection invalidates both the model list and any probe. */
function invalidateServerProbe(doc: Document, state: ProbeState): void {
  state.generation++;
  state.testing = false;
  state.connected = false;
  state.probe = null;
  setServerStatus(doc, '');
  const els = serverSectionEls(doc);
  if (els.add) els.add.disabled = true;
  if (els.modelRow) els.modelRow.style.display = 'none';
  if (els.advanced) els.advanced.style.display = 'none';
}

function connection(els: ReturnType<typeof serverSectionEls>) {
  const baseUrl = assertLoopbackUrl((els.url?.value || '').trim()).origin;
  return { baseUrl, apiKey: els.apiKey?.value.trim() || undefined };
}

async function testServerConnection(doc: Document, state: ProbeState, connect: Connect): Promise<void> {
  if (state.testing) return;
  invalidateServerProbe(doc, state);
  const gen = state.generation;
  const els = serverSectionEls(doc);
  state.testing = true;
  try {
    const client = connect({ ...connection(els), serverModelName: '' });
    setServerStatus(doc, 'Connecting...');
    const models = await client.listModels();
    if (gen !== state.generation || !docAlive(doc)) return;
    if (models.length === 0) {
      setServerStatus(doc, 'Connected, but the server lists no models. Load a model in the server first.');
      return;
    }
    const popup = els.modelMenu?.querySelector('menupopup');
    if (popup) {
      popup.replaceChildren();
      // Placeholder first: an unselected XUL menulist sizes itself to nothing (no label to
      // measure), collapsing to a few px wide. Selecting this placeholder is a safe no-op:
      // probeServerModel returns early when the selected value is falsy.
      const placeholder = doc.createElementNS(XUL, 'menuitem');
      placeholder.setAttribute('value', '');
      placeholder.setAttribute('label', 'Choose a model...');
      popup.appendChild(placeholder);
      for (const name of models) {
        const mi = doc.createElementNS(XUL, 'menuitem');
        mi.setAttribute('value', name);
        mi.setAttribute('label', name);
        popup.appendChild(mi);
      }
      if (els.modelMenu) els.modelMenu.selectedIndex = 0;
    }
    state.connected = true;
    if (els.modelRow) els.modelRow.style.display = 'flex';
    if (els.advanced) els.advanced.style.display = 'block';
    setServerStatus(doc, `Connected. ${models.length} model(s) available: pick one to test it.`);
  } catch (e: any) {
    if (gen !== state.generation || !docAlive(doc)) return;
    if (e?.status === 401 || e?.status === 403) {
      setServerStatus(doc, `HTTP ${e.status}. Check the API key and test the connection again.`);
    } else {
      setServerStatus(doc, `Failed: ${e?.message || e}`);
    }
  } finally {
    if (gen === state.generation) state.testing = false;
  }
}

async function probeServerModel(doc: Document, state: ProbeState, connect: Connect): Promise<void> {
  if (!state.connected) return;
  const gen = ++state.generation;
  const els = serverSectionEls(doc);
  const name = els.modelMenu?.selectedItem?.getAttribute('value');
  const raw = (els.url?.value || '').trim();
  state.probe = null;
  if (els.add) els.add.disabled = true;
  if (!name || !raw) return;
  // Pre-fill inferred task prefixes (editable before Add)
  const inferred = inferServerPrefixes(name);
  if (els.queryPrefix) els.queryPrefix.value = inferred.queryPrefix;
  if (els.docPrefix) els.docPrefix.value = inferred.docPrefix;
  try {
    const { baseUrl, apiKey } = connection(els);
    setServerStatus(doc, `Testing ${name}...`);
    const dims = await connect({ baseUrl, serverModelName: name, apiKey }).probe();
    if (gen !== state.generation) return; // superseded by a newer probe or URL/key edit
    if (!docAlive(doc)) return;
    if (dims <= 0) { setServerStatus(doc, `Failed: ${name} returned no embedding.`); return; }
    state.probe = { baseUrl, modelName: name, dims, apiKey };
    if (els.add) els.add.disabled = false;
    let statusMsg = `${name}: ${dims} dimensions. Review the prefixes below, then Add model.`;
    if (!looksLikeEmbeddingModel(name)) {
      statusMsg += ' Note: this looks like a chat model, not an embedding model; search quality will likely be poor.';
    }
    setServerStatus(doc, statusMsg);
  } catch (e: any) {
    if (gen !== state.generation) return; // superseded; don't overwrite newer status
    if (docAlive(doc)) setServerStatus(doc, `Failed: ${e?.message || e}`);
  }
}

async function addProbedServerModel(doc: any, state: ProbeState): Promise<void> {
  const els = serverSectionEls(doc);
  if (!state.probe) return;
  addServerModel({
    id: sanitizeServerModelId(state.probe.modelName),
    label: `${state.probe.modelName} (server)`,
    baseUrl: state.probe.baseUrl,
    serverModelName: state.probe.modelName,
    dimensions: state.probe.dims,
    queryPrefix: els.queryPrefix?.value ?? '',
    docPrefix: els.docPrefix?.value ?? '',
    apiKey: state.probe.apiKey,
  });
  setServerStatus(doc, 'Added. Select it in the Embedding Model menu above to start using it.');
  if (docAlive(doc)) {
    await populateModelMenu(doc);
    await renderManageModels(doc);
  }
}

export function initServerSection(
  doc: Document, events: PreferenceEvents, connect: Connect = config => new ServerEmbeddingClient(config),
): void {
  const state: ProbeState = { generation: 0, probe: null, testing: false, connected: false };
  const els = serverSectionEls(doc);
  events.on(els.test, 'command', () => { void testServerConnection(doc, state, connect); });
  events.on(els.modelMenu, 'command', () => { void probeServerModel(doc, state, connect); });
  events.on(els.add, 'command', () => { void addProbedServerModel(doc, state); });
  // Editing the URL or API key invalidates any completed/in-flight probe: the persisted
  // baseUrl/apiKey must match what was actually verified, not whatever is in the field at
  // Add time. Prefix fields intentionally stay editable post-probe.
  events.on(els.url, 'input', () => {
    // Do not carry a credential over to a different local service.
    if (els.apiKey) els.apiKey.value = '';
    invalidateServerProbe(doc, state);
  });
  events.on(els.apiKey, 'input', () => { invalidateServerProbe(doc, state); });
}
