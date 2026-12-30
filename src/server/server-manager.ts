/**
 * Registers/unregisters ZotSeek's local HTTP endpoints (MCP + REST) on
 * Zotero.Server, gated by the opt-in pref `zotseek.mcpServer.enabled`
 * (default false). A pref observer toggles registration live, so changing
 * the checkbox in preferences needs no restart.
 *
 * Module-level functions (pitfall #6); uses the Zotero global directly.
 */
import { getZoteroServerPort } from '../utils/zotero-helper';
import { Logger } from '../utils/logger';
import { ZotSeekMCPEndpoint, MCP_PATH } from './mcp-endpoint';
import {
  ZotSeekSearchEndpoint,
  ZotSeekSimilarEndpoint,
  ZotSeekStatsEndpoint,
  REST_PATHS,
} from './rest-endpoints';
import { ZotSeekOpenEndpoint, OPEN_PATH } from './open-endpoint';

declare const Zotero: any;

const logger = new Logger('ZotSeekServer');

export const MCP_SERVER_PREF = 'zotseek.mcpServer.enabled';

let registered = false;
let observerSymbol: symbol | null = null;

const routes = [
  [MCP_PATH, ZotSeekMCPEndpoint],
  [REST_PATHS.search, ZotSeekSearchEndpoint],
  [REST_PATHS.similar, ZotSeekSimilarEndpoint],
  [REST_PATHS.stats, ZotSeekStatsEndpoint],
  [OPEN_PATH, ZotSeekOpenEndpoint],
] as const;

export function registerEndpoints(): void {
  if (registered) return;
  if (!Zotero.Server?.Endpoints) {
    logger.warn('Zotero.Server.Endpoints not available; cannot register');
    return;
  }
  const endpoints = Zotero.Server.Endpoints;
  if (routes.some(([path]) => path in endpoints)) {
    logger.warn('A ZotSeek route is already owned by another handler. HTTP endpoints disabled.');
    return;
  }
  for (const [path, handler] of routes) endpoints[path] = handler;
  registered = true;
  const port = getZoteroServerPort();
  if (port) {
    logger.info(`Local endpoints registered on http://127.0.0.1:${port} (MCP: ${MCP_PATH})`);
  } else {
    logger.warn(
      'Zotero HTTP port unavailable. If the HTTP server is disabled, choose Enable and Restart ' +
      'in Settings → Advanced. The library API can stay off.'
    );
  }
}

export function unregisterEndpoints(): void {
  if (!registered) return;
  for (const [path, handler] of routes) {
    try {
      const endpoints = Zotero.Server?.Endpoints;
      if (endpoints?.[path] === handler) delete endpoints[path];
    } catch {
      // ignore — endpoint may already be gone
    }
  }
  registered = false;
  logger.info('Local endpoints unregistered');
}

export function isRegistered(): boolean {
  return registered;
}

export function initServerManager(): void {
  try {
    if (Zotero.Prefs.get(MCP_SERVER_PREF, true) === true) {
      registerEndpoints();
    }
    let observer: symbol;
    observer = Zotero.Prefs.registerObserver(
      MCP_SERVER_PREF,
      (value: any) => {
        if (!observerSymbol || observerSymbol !== observer) return;
        if (value === true) {
          registerEndpoints();
        } else {
          unregisterEndpoints();
        }
      },
      true
    );
    observerSymbol = observer;
  } catch (e: any) {
    logger.warn(`Server manager init failed: ${e?.message || e}`);
  }
}

export function shutdownServerManager(): void {
  try {
    const observer = observerSymbol;
    observerSymbol = null;
    if (observer) Zotero.Prefs.unregisterObserver(observer);
  } catch {
    // ignore
  }
  unregisterEndpoints();
}
