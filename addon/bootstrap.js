/**
 * XiTags - bootstrap entry point.
 *
 * Zotero 7+ bootstrapped-plugin lifecycle, per
 * https://www.zotero.org/support/dev/zotero_7_for_developers
 * https://www.zotero.org/support/dev/zotero_8_for_developers
 * https://www.zotero.org/support/dev/zotero_10_for_developers
 *
 * IMPORTANT - the bootstrap sandbox (Zotero's xpcom/plugins.js `_loadScope`)
 * only exposes a whitelist of globals: Zotero, Services, ChromeUtils, IOUtils,
 * PathUtils, setTimeout, ... It does NOT expose `Components`, `Cc`, `Ci`,
 * `window` or `document`. Using any of those throws a ReferenceError, which
 * Zotero swallows (the plugin then looks enabled but does nothing). Only
 * whitelisted globals are used below.
 */

/* global Zotero, Services, ChromeUtils, APP_SHUTDOWN */

var chromeHandle;

// Chrome name used for chrome://xitags/... URLs. Keep in sync with content/xitags.js.
const XITAGS_CHROME_NAME = "xitags";

function install(data, reason) {}

function startup({ id, version, rootURI }, reason) {
	// Register chrome://xitags/ -> addon root, so the dialog XHTML and stylesheet
	// can be loaded via chrome:// URLs (required for loadSubScript/openDialog of XUL).
	//
	// Same pattern Zotero itself uses in xpcom/plugins.js: obtain the addon
	// manager startup service through XPCOMUtils, via ChromeUtils (sandbox-safe),
	// never through the unavailable `Components`.
	const { XPCOMUtils } = ChromeUtils.importESModule("resource://gre/modules/XPCOMUtils.sys.mjs");
	const lazy = {};
	XPCOMUtils.defineLazyServiceGetters(lazy, {
		aomStartup: ["@mozilla.org/addons/addon-manager-startup;1", "amIAddonManagerStartup"],
	});

	const manifestURI = Services.io.newURI(rootURI + "manifest.json");
	// Standard plugin layout: the chrome "content" package maps to chrome/content/,
	// so chrome://xitags/content/<file> resolves to addon/chrome/content/<file>.
	// (Same convention as other Zotero plugins.)
	chromeHandle = lazy.aomStartup.registerChrome(manifestURI, [
		["content", XITAGS_CHROME_NAME, rootURI + "chrome/content/"],
	]);

	// The bootstrap sandbox has no `window`/`document`. Our plugin code only
	// needs Zotero and a few Mozilla globals, which the sandbox already provides,
	// so it is loaded straight into this scope. Loaded by file path (rootURI),
	// not by chrome:// URL, as Zotero does for its own dialogs.
	Services.scriptloader.loadSubScript(`${rootURI}chrome/content/xitags.js`, this);

	// startup() is called once Zotero is ready, so onStartup can run directly.
	// It is async; Zotero awaits a returned promise.
	return Zotero.XiTags.hooks.onStartup();
}

function onMainWindowLoad({ window }, reason) {
	return Zotero.XiTags?.hooks.onMainWindowLoad(window);
}

function onMainWindowUnload({ window }, reason) {
	return Zotero.XiTags?.hooks.onMainWindowUnload(window);
}

function shutdown({ id, version, rootURI }, reason) {
	if (reason === APP_SHUTDOWN) {
		return;
	}

	Zotero.XiTags?.hooks.onShutdown();

	if (chromeHandle) {
		chromeHandle.destruct();
		chromeHandle = null;
	}

	// Drop our reference so a re-enable starts from a clean state.
	delete Zotero.XiTags;
}

function uninstall(data, reason) {}
