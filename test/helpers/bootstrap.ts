import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ZoteroStub } from './zotero-stub';

const bootstrap = readFileSync('bootstrap.js', 'utf8');

/** A fresh sandbox per upgrade. The host, its registration and its SQLite
 * connection outlive each bootstrap and are shared between instances. */
export function bootstrapScope(z: ZoteroStub, load: () => unknown) {
  const scope = runInNewContext(bootstrap + '\n({ startup, shutdown })', {
    Zotero: z, APP_SHUTDOWN: 2, ADDON_ENABLE: 3,
    ChromeUtils: { importESModule: () => ({ AddonManager: {
      getAddonByID: async () => ({ isActive: true, userDisabled: false }),
    } }) },
    Components: {
      classes: { '@mozilla.org/addons/addon-manager-startup;1': {
        getService: () => ({ registerChrome: () => ({ destruct() {} }) }),
      } },
      interfaces: {},
    },
    Services: {
      io: { newURI: (uri: string) => uri },
      scriptloader: {
        loadSubScriptWithOptions(_uri: string, { target }: any) { target.addon = load(); },
      },
    },
  });
  const data = { id: 'test', version: 'test', rootURI: 'test:///' };
  return {
    start: (reason = 3): Promise<void> => scope.startup(data, reason),
    stop: (reason = 4): Promise<void> => scope.shutdown(data, reason),
  };
}
