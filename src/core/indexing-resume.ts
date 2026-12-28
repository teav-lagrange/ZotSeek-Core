/** Recover the original indexing scope without replaying a destructive rebuild. */
import { indexingEngine, PENDING_INDEX_SCOPE, RESUME_THRESHOLD } from './indexing-engine';
import { canRunRepair } from './index-integrity';
import { getActiveModelId } from './model-registry';
import type { IVectorStore } from './storage-factory';
import type { Logger } from '../utils/logger';
import type { ZoteroAPI } from '../utils/zotero-api';
import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import { collectCollectionItems } from '../utils/collection-items';
import { collectNoteBackfillItems, type NoteBackfillDeps } from '../utils/note-backfill';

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
  repair: (modelId: string) => Promise<void>;
  index: (items: any[], scope: ItemScope) => Promise<void>;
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

export function clearPendingScope(): void {
  try { getZotero()?.Prefs.clear(PENDING_INDEX_SCOPE, true); } catch { /* best effort */ }
}

export function rememberScope(scope: BulkScope | undefined, count: number, logger: Pick<Logger, 'debug'>): void {
  if (!scope || count < RESUME_THRESHOLD) return;
  try {
    getZotero()?.Prefs.set(PENDING_INDEX_SCOPE, JSON.stringify(scope), true);
  } catch (e: any) {
    logger.debug(`Could not persist resume scope: ${e?.message || e}`);
  }
}

function pendingScope(): BulkScope | null {
  let raw: string;
  try { raw = getZotero()?.Prefs.get(PENDING_INDEX_SCOPE, true); } catch { return null; }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (validScope(value)) return value;
  } catch { /* Drop malformed and unrecognized markers before resolving any items. */ }
  clearPendingScope();
  return null;
}

async function resumeRepair(ctx: ResumeContext, modelId: string): Promise<void> {
  if (!canRunRepair(modelId, getActiveModelId())) {
    ctx.logger.info(`Dropping repair resume marker for inactive model ${modelId}`);
    return clearPendingScope();
  }
  const store = await ctx.ready();
  if (!store) return;
  const count = await store.countIndexedItems(modelId);
  if (!count || !ctx.confirm(getString('repair-title'), getString('repair-resumeMessage', { count }))) {
    return clearPendingScope();
  }
  await ctx.repair(modelId);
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

async function resumeItems(ctx: ResumeContext, scope: ItemScope): Promise<void> {
  const store = await ctx.ready();
  if (!store) return;
  let resolved;
  try {
    resolved = await resolveScope(ctx, scope, store);
  } catch (e: any) {
    ctx.logger.debug(`Could not rebuild pending scope: ${e?.message || e}`);
    return clearPendingScope();
  }
  const regular = resolved.items.filter((item: any) => item?.isRegularItem?.());
  const { targets } = await indexingEngine.select(store, regular, scope.type === 'notes-backfill' ? 'backfill' : 'bulk');
  if (!targets.length) return clearPendingScope();
  const message = getString('resume-message', { count: targets.length, scope: resolved.label });
  if (!ctx.confirm(getString('resume-title'), message)) return clearPendingScope();
  ctx.logger.info(`Resuming bulk index for ${targets.length} items (${resolved.label})`);
  await ctx.index(targets, scope);
}

export async function checkAndOfferResume(ctx: ResumeContext): Promise<void> {
  const scope = pendingScope();
  if (!scope) return;
  if (scope.type === 'repair') return resumeRepair(ctx, scope.modelId);
  return resumeItems(ctx, scope);
}
