/**
 * ZotSeek - Semantic Search for Zotero - Bootstrap
 * Based on Zotero's official Make It Red example and BetterNotes plugin.
 */

var chromeHandle;
var instance;
var pendingStartup;
var pendingShutdown;
var quitObserver;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  Zotero.debug("[ZotSeek Bootstrap] Waiting for initialization...");
  // Disable can run before the bundle even exists.
  const token = pendingStartup = {};
  await Zotero.initializationPromise;
  if (pendingStartup !== token) return;
  // Upgrades load a fresh bootstrap scope. Both scopes use the same Zotero
  // connection, even after the bounded disable callback has returned.
  const closing = Zotero.zotseekIndexGeneration?.pluginClosed;
  if (closing) {
    try {
      await closing;
    } catch {
      // The failed close was already reported. Only a host restart releases
      // the startup guard after an unverified outcome.
      return;
    }
    if (pendingStartup !== token) return;
  }
  // Zotero loads locales asynchronously on enable. A disable may already
  // have finished *before* this startup callback was even dispatched.
  if (reason === ADDON_ENABLE) {
    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const addon = await AddonManager.getAddonByID(id);
    if (pendingStartup !== token || !addon?.isActive || addon.userDisabled) return;
  }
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
    ["locale", "zotseek", "fr-FR", rootURI + "locale/fr-FR/"],
    ["locale", "zotseek", "zh-CN", rootURI + "locale/zh-CN/"],
  ]);
  Zotero.debug("[ZotSeek Bootstrap] Chrome content and locale registered");

  // Create context for the plugin script
  // _globalThis allows the script to access this context
  const ctx = {
    rootURI,
    Zotero,
    Services,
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
  // APP_SHUTDOWN can arrive after the progress window's unload event.
  // Wait for a granted quit, since a quit request can still be cancelled.
  quitObserver = { observe: instance.hooks.onAppQuit };
  Services.obs.addObserver(quitObserver, "quit-application-granted");
  await instance.hooks.onStartup();
  if (pendingStartup === token) Zotero.debug("[ZotSeek Bootstrap] Startup complete");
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

function shareShutdown(shutdown) {
  const shared = Zotero.zotseekIndexGeneration ??= { value: 0 };
  const closed = Promise.resolve(shutdown).then(result => result?.indexClosed);
  shared.pluginClosed = closed;
  const release = () => {
    if (shared.pluginClosed === closed) delete shared.pluginClosed;
  };
  closed.then(release, error => {
    Zotero.logError(error);
    ZotSeekIndex.showLifecycleNotice('blocked');
  });
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  pendingStartup = null;
  if (quitObserver) {
    Services.obs.removeObserver(quitObserver, "quit-application-granted");
    quitObserver = null;
  }
  if (reason === APP_SHUTDOWN) {
    await instance?.hooks.onAppQuit();
    return;
  }

  // Stop forwarding window events while the instance drains its writes.
  const stopping = instance;
  const chrome = chromeHandle;
  instance = null;
  chromeHandle = null;
  try {
    if (stopping) {
      pendingShutdown = stopping.hooks.onShutdown();
      if (Zotero.ZotSeek === stopping) {
        shareShutdown(pendingShutdown);
        // Zotero 11's onDisabled removes this ID's Fluent resources after
        // shutdown returns. Waiting for SQLite here can remove the next
        // enable's translations. onShutdown has already sealed the writer
        // and removed the UI. Restart and uninstall still await the index.
        if (reason === ADDON_DISABLE) return;
      }
      await pendingShutdown;
    }
  } finally {
    if (stopping && Zotero.ZotSeek === stopping) delete Zotero.ZotSeek;
    chrome?.destruct();
  }
}

// Global prefs (Zotero.Prefs with global=true) and legacy plugin defaults
// live in separate namespaces. Leave defaults to Zotero's plugin manager.
function clearZotSeekPreferences() {
  let cleared = true;
  for (const prefix of ["zotseek.", "extensions.zotero.zotseek."]) {
    try {
      for (const name of Services.prefs.getChildList(prefix)) {
        try {
          if (Services.prefs.prefHasUserValue(name)) Services.prefs.clearUserPref(name);
        } catch {
          cleared = false;
          // Preference errors can include the stored query or API key.
          Zotero.logError(new Error("Could not clear a ZotSeek preference"));
        }
      }
    } catch {
      cleared = false;
      Zotero.logError(new Error("Could not enumerate preferences under " + prefix));
    }
  }
  return cleared;
}

async function uninstall(data, reason) {
  if (reason !== ADDON_UNINSTALL) return;

  // Clear credentials and history even if the data directory is unavailable.
  if (clearZotSeekPreferences()) {
    Zotero.debug('[ZotSeek Bootstrap] Uninstall preferences cleared');
  } else {
    Zotero.debug('[ZotSeek Bootstrap] Uninstall preference cleanup incomplete');
    ZotSeekIndex.showLifecycleNotice('preferences');
  }
  try {
    // A disable can still be draining when an upgrade creates a new scope.
    await Zotero.zotseekIndexGeneration?.pluginClosed;
    const result = await pendingShutdown;
    await result?.indexClosed;
    // The build includes the same ownership checks used when opening the index.
    await ZotSeekIndex.removeOwnedIndex();
    Zotero.debug('[ZotSeek Bootstrap] Uninstall index cleanup complete');
  } catch (error) {
    Zotero.debug('[ZotSeek Bootstrap] Uninstall index cleanup incomplete');
    Zotero.logError(error);
    ZotSeekIndex.showLifecycleNotice('files');
  }
}
