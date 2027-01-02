/** Recover the original indexing scope without replaying a destructive rebuild. */
import { indexingEngine, PENDING_INDEX_SCOPE, RESUME_THRESHOLD } from './indexing-engine';
import { freezeRequest, describeRequest, type FrozenRequest } from './indexing-v34';
import { canRunRepair } from './index-integrity';
import { getActiveModelId } from './model-registry';
import type { StableIdentity } from './identity-resolver';
import type { IVectorStore } from './storage-factory';
import { nativeLog, type Logger } from '../utils/logger';
import type { ZoteroAPI } from '../utils/zotero-api';
import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import { collectCollectionItems } from '../utils/collection-items';
import { collectNoteBackfillItems, type NoteBackfillDeps } from '../utils/note-backfill';

declare const Services: { prefs: { savePrefFile(file: null): void } };

export type BulkScope =
  | { type: 'library'; libraryId: number }
  | { type: 'all-libraries' }
  | { type: 'collection'; libraryId: number; collectionId: number }
  | { type: 'collections'; collections: Array<{ libraryId: number; collectionId: number }> }
  // Backfill of note text into items that are ALREADY indexed. The libraries
  // are resolved from zotseek.indexScope when the run starts and travel with
  // the marker, so a resumed run covers the libraries it began with even if
  // the preference changed in between.
  | { type: 'notes-backfill'; libraryIds: number[] }
  // Verify and Repair Index for one model. Candidates are re-listed from the
  // store on resume; the run stops if the active model is no longer this one.
  | { type: 'repair'; modelId: string };

type ItemScope = Exclude<BulkScope, { type: 'repair' }>;
interface ResumeContext {
  ready(): Promise<IVectorStore | null>;
  api: Pick<ZoteroAPI, 'getLibraryItems' | 'getAllLibraryItems' | 'getCollectionItems'>;
  backfill: (store: IVectorStore) => NoteBackfillDeps;
  confirm: (title: string, message: string) => boolean;
  repair: (modelId: string, request: FrozenRequest, selection?: StableIdentity[]) => Promise<void>;
  index: (items: any[], scope: ItemScope, request: FrozenRequest) => Promise<void>;
  logger: Pick<Logger, 'info' | 'debug'>;
}

function validId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validCollection(value: any): boolean {
  return validId(value?.collectionId) && validId(value?.libraryId);
}

function validScope(value: any): value is BulkScope {
  switch (value?.type) {
    case 'all-libraries': return true;
    case 'library': return validId(value.libraryId);
    case 'collection': return validCollection(value);
    case 'collections': return Array.isArray(value.collections) && value.collections.every(validCollection);
    case 'notes-backfill': return Array.isArray(value.libraryIds) && value.libraryIds.every(validId);
    case 'repair': return typeof value.modelId === 'string' && value.modelId.length > 0;
    default: return false;
  }
}

function ownsMarker(raw: string, pref = PENDING_INDEX_SCOPE): boolean {
  try { return getZotero()?.Prefs.get(pref, true) === raw; }
  catch { return false; }
}

// Gecko batches preference writes. Persist the two scope transitions even
// if the process quits before the next scheduled save. Never flush per item.
function flushMarker(): void {
  try {
    if (typeof Services !== 'undefined') Services.prefs.savePrefFile(null);
  } catch {
    nativeLog.warn('Could not save the indexing resume preference to disk');
  }
}

function clearPendingScope(raw: string, pref = PENDING_INDEX_SCOPE): void {
  if (indexingEngine.stopped || !ownsMarker(raw, pref)) return;
  try {
    getZotero()?.Prefs.clear(pref, true);
    flushMarker();
  } catch { /* best effort */ }
}

function pendingScope(): { scope: BulkScope; raw: string } | null {
  const raw = getZotero()?.Prefs.get(PENDING_INDEX_SCOPE, true);
  if (!raw) return null;
  try {
    const scope = JSON.parse(raw);
    if (validScope(scope)) return { scope, raw };
  } catch { /* Drop malformed and unrecognized markers before resolving any items. */ }
  clearPendingScope(raw);
  return null;
}

/** One preference holds a single intention. Leave an unrelated job intact.
 * A resumed run can finish with fewer than 25 remaining items. */
export function rememberScope(
  scope: BulkScope | undefined, count: number, logger: Pick<Logger, 'debug'>,
): () => void {
  const noop = () => {};
  if (indexingEngine.stopped || !scope) return noop;
  try {
    const current = pendingScope();
    const raw = JSON.stringify(scope);
    if (current) {
      if (JSON.stringify(current.scope) !== raw) return noop;
      return () => clearPendingScope(current.raw);
    }
    if (count < RESUME_THRESHOLD) return noop;
    getZotero()?.Prefs.set(PENDING_INDEX_SCOPE, raw, true);
    flushMarker();
    return () => clearPendingScope(raw);
  } catch (e: any) {
    logger.debug(`Could not persist resume scope: ${e?.message || e}`);
    return noop;
  }
}

// Repair has its own intent. A suspended notes backfill must not suppress it.
export const PENDING_REPAIR_SCOPE = 'zotseek.v34.repair.pendingScope';
type RepairIntent = {
  type: 'repair';
  modelId: string;
  mode: 'abstract' | 'full';
  includeChildNotes: boolean;
  selection?: StableIdentity[];
};

function parseRepair(raw: string): RepairIntent | undefined {
  try {
    const value = JSON.parse(raw);
    const ids = value?.selection;
    if (value?.type !== 'repair' || !value.modelId?.trim() ||
        !['abstract', 'full'].includes(value.mode) || typeof value.includeChildNotes !== 'boolean') return;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || !ids.every(id =>
      /^(user|group:[1-9][0-9]*)$/.test(id?.libraryKey) && typeof id?.itemKey === 'string' && id.itemKey.trim()))) return;
    return {
      type: 'repair', modelId: value.modelId, mode: value.mode, includeChildNotes: value.includeChildNotes,
      selection: ids?.map(({ libraryKey, itemKey }: StableIdentity) => ({ libraryKey, itemKey })),
    };
  } catch { return; }
}

export function rememberRepair(
  request: FrozenRequest, selection?: StableIdentity[], confirmReplacement?: () => boolean,
): (() => void) | null {
  const { modelId, mode, includeChildNotes } = request;
  if (mode === 'intermediate') throw new Error('Unsupported repair mode');
  const intent: RepairIntent = { type: 'repair', modelId, mode, includeChildNotes, selection };
  const raw = JSON.stringify(intent);
  const prefs = getZotero().Prefs;
  const previous = prefs.get(PENDING_REPAIR_SCOPE, true);
  if (previous && JSON.stringify(parseRepair(previous)) !== raw) {
    if (!confirmReplacement?.() || !ownsMarker(previous, PENDING_REPAIR_SCOPE)) return null;
  }
  if (previous !== raw) {
    prefs.set(PENDING_REPAIR_SCOPE, raw, true);
    flushMarker();
  }
  return () => clearPendingScope(raw, PENDING_REPAIR_SCOPE);
}

/** Return false if this intent is suspended and a separate bulk job may still resume. */
async function resumeRepair(ctx: ResumeContext, modelId: string, raw: string, intent?: RepairIntent): Promise<boolean> {
  const pref = intent ? PENDING_REPAIR_SCOPE : PENDING_INDEX_SCOPE;
  if (!canRunRepair(modelId, getActiveModelId())) {
    // Older v34 markers recorded only a model. Never transfer an intent to another model.
    if (!intent) clearPendingScope(raw);
    return false;
  }
  const current = freezeRequest(modelId);
  if (intent?.includeChildNotes && !current.includeChildNotes) return false;
  const request = intent ? Object.freeze({ ...current, mode: intent.mode, includeChildNotes: intent.includeChildNotes }) : current;
  const store = await ctx.ready();
  if (!store) return false;
  const scope = { complete: true };
  const count = intent?.selection
    ? (await store.listIndexedIdentities(modelId, true, scope, intent.selection)).length
    : await store.countIndexedItems(modelId, true, scope);
  if (indexingEngine.stopped || !ownsMarker(raw, pref) || !scope.complete ||
      !canRunRepair(modelId, getActiveModelId())) return false;
  const message = getString(intent?.selection ? 'repair-selected' : 'repair-entire') + '\n' +
    describeRequest(request) + '\n\n' + getString('repair-resumeMessage', { count });
  if (!count || !ctx.confirm(getString('repair-title'), message)) {
    clearPendingScope(raw, pref);
    return true;
  }
  if (indexingEngine.stopped || !ownsMarker(raw, pref) || !canRunRepair(modelId, getActiveModelId()) ||
      (request.includeChildNotes && !getZotero().Prefs.get('zotseek.indexNotes', true))) return false;
  // Upgrade an old model-only marker only after explicit confirmation.
  if (!intent) {
    if (!rememberRepair(request)) return false;
    clearPendingScope(raw);
  }
  await ctx.repair(modelId, request, intent?.selection);
  return true;
}

async function resolveScope(ctx: ResumeContext, scope: ItemScope, store: IVectorStore) {
  const Z = getZotero();
  const api = ctx.api;
  switch (scope.type) {
    case 'notes-backfill':
      return {
        items: await collectNoteBackfillItems(api, scope.libraryIds, ctx.backfill(store)),
        label: getString('resume-scopeNotes'),
      };
    case 'all-libraries':
      return { items: await api.getAllLibraryItems(), label: getString('resume-scopeLibrary') };
    case 'library':
      return {
        items: await api.getLibraryItems(scope.libraryId),
        label: getString(scope.libraryId === Z.Libraries.userLibraryID ? 'resume-scopeUserLibrary' : 'resume-scopeLibrary'),
      };
    case 'collections':
      return {
        items: await collectCollectionItems(api, scope.collections),
        label: getString('resume-scopeCollections', { count: scope.collections.length }),
      };
    case 'collection': {
      const items = await api.getCollectionItems(scope.collectionId, scope.libraryId);
      const collection = await Z.Collections.getAsync(scope.collectionId);
      return { items, label: getString('resume-scopeCollection', { name: collection?.name || '?' }) };
    }
  }
}

async function resumeItems(ctx: ResumeContext, scope: ItemScope, raw: string): Promise<void> {
  const backfill = scope.type === 'notes-backfill';
  if (backfill && !getZotero()?.Prefs.get('zotseek.indexNotes', true)) return;
  const store = await ctx.ready();
  if (!store) return;
  let resolved;
  try {
    resolved = await resolveScope(ctx, scope, store);
  } catch (e: any) {
    ctx.logger.debug(`Could not rebuild pending scope: ${e?.message || e}`);
    return;
  }
  const regular = resolved.items.filter((item: any) => item?.isRegularItem?.());
  const { targets } = await indexingEngine.select(store, regular, scope.type === 'notes-backfill' ? 'backfill' : 'bulk');
  if (indexingEngine.stopped || !ownsMarker(raw)) return;
  if (!targets.length) return clearPendingScope(raw);
  const request = freezeRequest(getActiveModelId());
  if (backfill && !request.includeChildNotes) return;
  const message = describeRequest(request) + '\n\n' +
    getString('resume-message', { count: targets.length, scope: resolved.label });
  if (!ctx.confirm(getString('resume-title'), message)) return clearPendingScope(raw);
  ctx.logger.info(`Resuming bulk index for ${targets.length} items (${resolved.label})`);
  if (backfill && !getZotero()?.Prefs.get('zotseek.indexNotes', true)) return;
  await ctx.index(targets, scope, request);
}

export async function checkAndOfferResume(ctx: ResumeContext): Promise<void> {
  let pending;
  try { pending = getZotero()?.Prefs.get(PENDING_REPAIR_SCOPE, true); } catch { return; }
  if (pending) {
    const intent = parseRepair(pending);
    if (!intent) clearPendingScope(pending, PENDING_REPAIR_SCOPE);
    else if (await resumeRepair(ctx, intent.modelId, pending, intent)) return;
  }
  let marker;
  try { marker = pendingScope(); } catch { return; }
  if (!marker || indexingEngine.stopped) return;
  const { scope, raw } = marker;
  if (scope.type === 'repair') {
    if (!pending) await resumeRepair(ctx, scope.modelId, raw);
    return;
  }
  return resumeItems(ctx, scope, raw);
}
