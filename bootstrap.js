/**
 * ZotSeek - Semantic Search for Zotero - Bootstrap
 * Based on Zotero's official Make It Red example and BetterNotes plugin.
 */

var chromeHandle;
var instance;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  Zotero.debug("[ZotSeek Bootstrap] Waiting for initialization...");
  await Zotero.initializationPromise;
  Zotero.debug("[ZotSeek Bootstrap] Zotero initialized");

  if (Zotero.ZotSeek != null) {
    Zotero.logError(new Error("ZotSeek is already registered"));
    return;
  }

  // Register chrome content and locale
  Zotero.debug("[ZotSeek Bootstrap] Registering chrome content...");
  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "zotseek", rootURI + "content/"],
    ["locale", "zotseek", "en-US", rootURI + "locale/en-US/"],
    ["locale", "zotseek", "zh-CN", rootURI + "locale/zh-CN/"],
  ]);
  Zotero.debug("[ZotSeek Bootstrap] Chrome content and locale registered");

  // Create context for the plugin script
  // _globalThis allows the script to access this context
  const ctx = {
    rootURI,
    Zotero,
    // Provide document for fake browser environment
    document: Zotero.getMainWindow()?.document,
  };
  ctx._globalThis = ctx;

  // Load the main script
  Zotero.debug("[ZotSeek Bootstrap] Loading main script...");
  try {
    // Firefox 153 (Zotero 11) refuses file: and jar:file: URLs here unless
    // allowUnsafeURL is passed; earlier versions ignore the option.
    Services.scriptloader.loadSubScriptWithOptions(
      `${rootURI}content/scripts/index.js`,
      { target: ctx, allowUnsafeURL: true }
    );
    Zotero.debug("[ZotSeek Bootstrap] Main script loaded");
  } catch (e) {
    Zotero.debug("[ZotSeek Bootstrap] ERROR loading script: " + e);
    Zotero.logError(e);
    return;
  }

  if (!ctx.addon || Zotero.ZotSeek != null) {
    Zotero.logError(new Error("Cannot register the ZotSeek instance"));
    return;
  }
  instance = ctx.addon;
  Zotero.ZotSeek = instance;
  instance.setInfo({ id, version, rootURI });
  await instance.hooks.onStartup();
  Zotero.debug("[ZotSeek Bootstrap] Startup complete");
}

function onMainWindowLoad({ window: win }) {
  instance?.hooks.onMainWindowLoad(win);
}

function onMainWindowUnload({ window: win }) {
  instance?.hooks.onMainWindowUnload(win);
}

// Zotero 11+: called for every library view, after its toolbar exists
function onLibraryViewLoad({ window: win, libraryView }) {
  instance?.hooks.onLibraryViewLoad(win, libraryView);
}

function onLibraryViewUnload({ window: win, libraryView }) {
  instance?.hooks.onLibraryViewUnload(win, libraryView);
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  try {
    await instance?.hooks.onShutdown();
  } finally {
    if (instance && Zotero.ZotSeek === instance) delete Zotero.ZotSeek;
    instance = null;
    chromeHandle?.destruct();
    chromeHandle = null;
  }
}

// Global prefs (Zotero.Prefs with global=true) and legacy plugin defaults
// live in separate namespaces. Leave defaults to Zotero's plugin manager.
function clearZotSeekPreferences() {
  for (const prefix of ["zotseek.", "extensions.zotero.zotseek."]) {
    try {
      for (const name of Services.prefs.getChildList(prefix)) {
        try {
          if (Services.prefs.prefHasUserValue(name)) Services.prefs.clearUserPref(name);
        } catch {
          // Preference errors can include the stored query or API key.
          Zotero.logError(new Error("Could not clear a ZotSeek preference"));
        }
      }
    } catch {
      Zotero.logError(new Error("Could not enumerate preferences under " + prefix));
    }
  }
}

async function uninstall(data, reason) {
  if (reason !== ADDON_UNINSTALL) return;

  // Clear credentials and history even if the data directory is unavailable.
  clearZotSeekPreferences();
  try {
    const dbPath = PathUtils.join(Zotero.DataDirectory.dir, "zotseek.sqlite");
    try {
      await Zotero.DB?.queryAsync("DETACH DATABASE zotseek");
    } catch {
      // Shutdown may already have detached the index.
    }
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      await IOUtils.remove(dbPath + suffix, { ignoreAbsent: true });
    }
  } catch (error) {
    Zotero.logError(error);
  }
}
