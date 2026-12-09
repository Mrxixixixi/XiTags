// XiTags regression test - runs the real bootstrap.js and content/xitags.js
// inside a reproduction of Zotero's plugin bootstrap sandbox.
//
// Why this exists: Zotero gives a plugin a sandbox with only a WHITELIST of
// globals (Zotero, Services, ChromeUtils, IOUtils, ...). `Components`, `Cc`,
// `Ci`, `window` and `document` do NOT exist. Using one throws, and Zotero
// swallows the error - the plugin looks enabled but silently does nothing.
// A plain `node --check` cannot catch that, because it is valid syntax.
//
// Node has no Cu.Sandbox, so the whitelist is emulated: only the names Zotero
// lists are defined. Mozilla services are stubbed strictly - a stub provides
// only what the real API does, so a wrong member still throws.
//
//   node test/sandbox.test.mjs
// Exit code 0 = all assertions pass.

import { existsSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADDON = resolve(ROOT, "addon") + "/";
const ROOT_URI = "file://" + ADDON.replace(/\\/g, "/");
const PLUGIN_ID = "xitags@xixi.dev";

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
function ok(cond, msg) {
	if (cond) {
		passed++;
	}
	else {
		failed++;
		console.error("  FAIL: " + msg);
	}
}
function eq(actual, expected, msg) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) {
		passed++;
	}
	else {
		failed++;
		console.error(`  FAIL: ${msg}\n        expected ${e}\n        actual   ${a}`);
	}
}

// ---------------------------------------------------------------------------
// Recording stub for Zotero
// ---------------------------------------------------------------------------
const debugCalls = [];
const loggedErrors = [];
const registered = { columns: [], chrome: [], scripts: [] };
const chromeMap = new Map();

// `set` records what the plugin wrote, so a test can assert on a preference
// the plugin should (or should not) have set. `get` serves those written
// values back, like the real Zotero.Prefs: showColumnOnce() decides from
// columnShownOnce, so a read after a write has to see it.
const prefWrites = [];
const prefStore = {};
const Zotero = {
	debug: (...a) => debugCalls.push(a.map(String).join(" ")),
	// Zotero.logError / ItemTreeManager warnings. The real Zotero only logs these
	// and keeps going, so the plugin can look "enabled" while doing nothing.
	// Treat every one as a failure at the end of the test.
	logError: e => loggedErrors.push(String(e && e.message ? e.message : e)),
	warn: (...a) => loggedErrors.push(a.join(" ")),
	getMainWindows: () => [],
	Promise: { delay: () => Promise.resolve() },
	Prefs: {
		get: k => k in prefStore ? prefStore[k]
			: (/autoShowColumn$/.test(k) ? true : /columnWidth$/.test(k) ? 220 : /maxChips$/.test(k) ? 5 : undefined),
		set: (k, v) => { prefWrites.push([k, v]); prefStore[k] = v; },
	},
	ItemTreeManager: {
		// Mirrors Zotero's real validator (pluginAPIBase.mjs _validateObject):
		// strict `typeof` against the option type definition. The real one logs a
		// warning and returns false - which is exactly how a number `width`
		// silently killed the column - so this stub must be just as strict.
		registerColumn: opt => {
			const typeDef = {
				dataKey: "string", label: "string", pluginID: "string",
				enabledTreeIDs: { type: "array", optional: true },
				sortReverse: { type: "boolean", optional: true },
				flex: { type: "number", optional: true },
				width: { type: "string", optional: true },
				fixedWidth: { type: "boolean", optional: true },
				staticWidth: { type: "boolean", optional: true },
				noPadding: { type: "boolean", optional: true },
				minWidth: { type: "number", optional: true },
				showInColumnPicker: { type: "boolean", optional: true },
				columnPickerSubMenu: { type: "boolean", optional: true },
				dataProvider: { type: "function", optional: true },
				renderCell: { type: "function", optional: true },
				zoteroPersist: { type: "array", optional: true },
			};
			const key = opt.pluginID + "-" + opt.dataKey;
			// Deprecated keys: Zotero 10 accepts these but warns. Mirror that by
			// refusing them here so XiTags never reintroduces one.
			for (const k of ["defaultIn", "disableIn"]) {
				if (k in opt) {
					loggedErrors.push(`ItemTreeColumnManager: The '${k}' property is deprecated. Use 'enabledTreeIDs' instead.`);
					return false;
				}
			}
			// Unknown keys are rejected by the real validator ("Unknown option"),
			// so a typo like `enabledTreeId` cannot silently disable a feature.
			for (const k of Object.keys(opt)) {
				if (!(k in typeDef)) {
					loggedErrors.push(`ItemTreeColumnManager: Option must not have ["${k}"] - unknown option`);
					return false;
				}
			}
			for (const [k, req] of Object.entries(typeDef)) {
				const type = typeof req === "string" ? req : req.type;
				const optional = typeof req === "string" ? false : req.optional;
				const val = opt[k];
				if (val === undefined) {
					if (!optional) throw new Error(`Option must have ["${k}"]`);
					continue;
				}
				if (type === "array" ? !Array.isArray(val)
					: (type !== "any" && typeof val !== type)) {
					// Same message the real validator logs, then it returns false.
					const msg = `Option ["${k}"] must be ${type}, got ${typeof val}`;
					loggedErrors.push("ItemTreeColumnManager: " + msg);
					return false;
				}
			}
			registered.columns.push({ key, ...opt });
			return key;
		},
		unregisterColumn: key => {
			const i = registered.columns.findIndex(c => c.key === key);
			if (i < 0) return false;
			registered.columns.splice(i, 1);
			return true;
		},
	},
	Tags: {
		getColors: () => new Map(),
		compareTagsOrder: () => 0,
	},
};

// ---------------------------------------------------------------------------
// Strict Mozilla stubs (only what the real API provides)
// ---------------------------------------------------------------------------
const defineLazyServiceGetters = (obj, map) => {
	for (const [name, [contract]] of Object.entries(map)) {
		Object.defineProperty(obj, name, {
			enumerable: true,
			get() {
				if (contract !== "@mozilla.org/addons/addon-manager-startup;1") {
					throw new Error(`No such service: ${contract}`);
				}
				return {
					// Remember the mapping so chrome:// URLs used by the plugin can be
					// resolved the way Zotero's chrome registry does. A URL under a
					// package that was never registered fails in Zotero with
					// "No chrome package registered" - and is only a console warning.
					registerChrome: (manifestURI, entries) => {
						registered.chrome.push({ manifest: manifestURI.spec, entries });
						chromeMap.clear();
						for (const [type, name, path] of entries) {
							chromeMap.set(`${type}://${name}/`, path);
						}
						return { destruct() { registered.chrome = []; chromeMap.clear(); } };
					},
				};
			},
		});
	}
};
const XPCOMUtils = { defineLazyServiceGetters };

// Real chrome URL scheme is chrome://<package-name>/<type>/<path>, e.g.
// chrome://xitags/content/skin/xitags.css. The bootstrap registers
// [type, name, path] triples; a URL resolves only if that (type, name) pair
// was registered. Anything else fails in Zotero with
// "No chrome package registered" - a console warning only, so the plugin
// keeps running with missing styles/dialogs unless we check it here.
function resolveChrome(url) {
	const m = /^chrome:\/\/([a-zA-Z0-9_\-]+)\/([a-z]+)\/(.*)$/.exec(String(url));
	if (!m) return null;
	const [, name, type, rest] = m;
	if (!chromeMap.has(`${type}://${name}/`)) return null;
	return chromeMap.get(`${type}://${name}/`) + rest;
}
// resolveChrome() yields a file:// URL (the addon root is a file URI here);
// turn it into a real path so it can be checked on disk.
function chromeFileExists(url) {
	const resolved = resolveChrome(url);
	if (!resolved) return false;
	try {
		return existsSync(fileURLToPath(resolved));
	}
	catch {
		return false;
	}
}

const Services = {
	io: { newURI: spec => ({ spec }) },
	scriptloader: {
		loadSubScript: (uri, target) => {
			registered.scripts.push(uri);
			if (!uri.startsWith(ROOT_URI)) throw new Error("refusing non-addon uri " + uri);
			const src = readFileSync(ADDON + uri.slice(ROOT_URI.length), "utf8");
			// The real loadSubScript runs the file in `target`'s global scope.
			if (target !== sandboxGlobal) throw new Error("loadSubScript target must be the sandbox global");
			vm.runInContext(src, ctx, { filename: uri });
		},
	},
};
const ChromeUtils = {
	importESModule: uri => {
		if (uri !== "resource://gre/modules/XPCOMUtils.sys.mjs") {
			throw new Error(`No such module: ${uri}`);
		}
		return { XPCOMUtils };
	},
};

// ---------------------------------------------------------------------------
// The sandbox scope - a faithful copy of Zotero's `_loadScope` whitelist
// (chrome/content/zotero/xpcom/plugins.js, verified against Zotero 10.0.8)
// ---------------------------------------------------------------------------
const WANT_GLOBAL_PROPERTIES = [
	"atob", "btoa", "Blob", "crypto", "CSS", "ChromeUtils", "DOMParser", "fetch",
	"File", "FileReader", "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "XMLHttpRequest",
];
const sandbox = {};
for (const name of WANT_GLOBAL_PROPERTIES) {
	sandbox[name] = name === "CSS" ? { escape: s => String(s).replace(/[@.]/g, "\\$&") }
		: name === "ChromeUtils" ? ChromeUtils
		: typeof globalThis[name] === "undefined" ? undefined
		: globalThis[name];
}
Object.assign(sandbox, {
	// REASONS copied onto the scope
	ADDON_ENABLE: 3, ADDON_DISABLE: 4, ADDON_INSTALL: 5, ADDON_UNINSTALL: 6,
	ADDON_UPGRADE: 7, ADDON_DOWNGRADE: 8, APP_STARTUP: 1, APP_SHUTDOWN: 2,
	MAIN_WINDOW_LOAD: 9, MAIN_WINDOW_UNLOAD: 10,
	// Object.assign(scope, {...})
	Zotero, IOUtils: {}, PathUtils: {}, Services, setTimeout, clearTimeout,
});
// Deliberately NOT present, exactly like the real sandbox. If a test needs one
// of these, that is the bug: Components, Cc, Ci, Cu, window, document, rootURI.

const ctx = vm.createContext(sandbox);
// In a real Cu.Sandbox, `this` for bootstrap functions is the sandbox global.
const sandboxGlobal = vm.runInContext("globalThis", ctx);

// ---------------------------------------------------------------------------
// Minimal but strict DOM - only members the plugin actually uses
// ---------------------------------------------------------------------------
function makeElement(tag) {
	const classes = new Set();
	return {
		tagName: tag.toUpperCase(),
		style: {
			_props: {},
			setProperty(k, v) { this._props[k] = v; },
			getPropertyValue(k) { return this._props[k]; },
		},
		classList: {
			add: (...c) => c.forEach(x => classes.add(x)),
			remove: (...c) => c.forEach(x => classes.delete(x)),
			contains: c => classes.has(c),
			toggle: (c, force) => (force === undefined ? (classes.has(c) ? false : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
		},
		get className() { return Array.from(classes).join(" "); },
		set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
		dataset: {},
		_attrs: {},
		children: [],
		set textContent(v) { this._text = String(v); },
		get textContent() { return this._text ?? ""; },
		setAttribute(k, v) { this._attrs[k] = String(v); },
		getAttribute(k) { return this._attrs[k] ?? null; },
		appendChild(c) {
			// A real DocumentFragment inserts its CHILDREN and discards the wrapper.
			if (c.tagName === "#FRAGMENT") {
				for (const child of c.children) {
					this.children.push(child);
					child.parentElement = this;
				}
				c.children = [];
				return c;
			}
			this.children.push(c);
			c.parentElement = this;
			return c;
		},
		replaceChildren() { this.children = []; },
		remove() {
			// Real Node.remove(): detach from parent if attached; no-op otherwise.
			if (this.parentElement) {
				this.parentElement.children = this.parentElement.children.filter(c => c !== this);
				this.parentElement = null;
			}
			// The test tracks the stylesheet link via documentElement.appendChild;
			// detaching must also clear that handle, like a real document lookup would.
			if (this.id === "xitags-stylesheet") stylesheetLink = null;
		},
		closest(sel) {
			if (sel !== "[data-xitags-cell]") throw new Error("unsupported selector " + sel);
			let n = this;
			while (n) {
				if (n._attrs && "data-xitags-cell" in n._attrs) return n;
				n = n.parentElement;
			}
			return null;
		},
	};
}

// ---------------------------------------------------------------------------
// _callMethod - mirrors Zotero's bootstrap dispatcher, but surfaces errors
// ---------------------------------------------------------------------------
const thrown = [];
async function call(method, ...args) {
	let func;
	try {
		func = ctx[method] || vm.runInContext(`${method};`, ctx);
	}
	catch (e) {}
	if (!func) {
		thrown.push(`${method}: missing bootstrap method`);
		return;
	}
	try {
		const r = func.call(sandboxGlobal, ...args);
		if (r && r.then) await r;
	}
	catch (e) {
		// Zotero would swallow this via Zotero.logError. Record it so the
		// assertion below fails loudly instead.
		thrown.push(`${method}: ${e.constructor.name}: ${e.message} @ ${String(e.stack).split("\n")[1]?.trim()}`);
	}
}

const params = { id: PLUGIN_ID, version: "1.0.0", rootURI: ROOT_URI };

// ===========================================================================
// 1. Startup
// ===========================================================================
console.log("1. bootstrap.js loads in the sandbox");
try {
	vm.runInContext(readFileSync(ADDON + "bootstrap.js", "utf8"), ctx, { filename: "bootstrap.js" });
}
catch (e) {
	thrown.push(`bootstrap.js: ${e.constructor.name}: ${e.message}`);
}
eq(thrown, [], "bootstrap.js must not reference sandbox-absent globals at load time");

console.log("2. startup()");
await call("startup", params, 1);
eq(thrown, [], "startup() must not throw (a throw here is what made the column never appear)");
eq(registered.chrome.length, 1, "chrome://xitags/ must be registered");
eq(registered.chrome[0]?.entries, [["content", "xitags", ROOT_URI + "chrome/content/"]], "chrome mapping must point at chrome/content/ (standard plugin layout)");
eq(registered.scripts, [ROOT_URI + "chrome/content/xitags.js"], "xitags.js must be loaded from chrome/content/");
eq(typeof Zotero.XiTags, "object", "Zotero.XiTags must be defined after startup");
eq(registered.columns.length, 1, "exactly one column must be registered");
eq(registered.columns[0]?.key, PLUGIN_ID + "-tags", "column key must be namespaced with the plugin id");
eq(typeof registered.columns[0]?.renderCell, "function", "column must provide renderCell");
eq(typeof registered.columns[0]?.dataProvider, "function", "column must provide dataProvider");
eq(registered.columns[0]?.enabledTreeIDs, ["main"], "column must be enabled in the main tree");

const col = registered.columns[0];

// ===========================================================================
// 2. Main window binding
// ===========================================================================
console.log("3. onMainWindowLoad()");
const listeners = {};
let stylesheetLink = null;
// `win` is declared below; the getter keeps the declaration order untouched.
const fakeDocument = {
	createElement: makeElement,
	createElementNS: (_ns, tag) => makeElement(tag),
	createDocumentFragment: () => makeElement("#fragment"),
	getElementById: id => (id === "xitags-stylesheet" ? stylesheetLink : null),
	addEventListener: (type, fn, capture) => { (listeners[type] ||= []).push({ fn, capture }); },
	removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter(l => l.fn !== fn); },
	documentElement: { appendChild(el) { if (el.id === "xitags-stylesheet") stylesheetLink = el; } },
	get defaultView() { return win; },
};

const rows = {};
// One column object, returned by every call: showColumnOnce() unhides it in
// place (`col.hidden = false`), so the test has to see that write.
const treeColumns = [{ dataKey: "title", hidden: false }, { dataKey: col.key, hidden: false }];
let columnResets = 0;
let columnPrefs = {};
const itemsView = {
	// `_resetColumns` is counted: showColumnOnce() force-shows the column by
	// calling it, so the count tells a forced show from a column left alone.
	tree: { invalidate() {}, invalidateRow() {}, _resetColumns: async () => { columnResets++; } },
	_rowMap: { 42: 0 },
	getRow: index => rows[index],
	_getColumnPrefs: () => columnPrefs,
	_getColumns: () => treeColumns,
};
const win = {
	document: fakeDocument,
	openDialog: null, // set per test
	ZoteroPane: { itemsView },
};

await call("onMainWindowLoad", { window: win }, 9);
eq(thrown, [], "onMainWindowLoad() must not throw");
eq((listeners.click || []).length, 1, "exactly one click listener must be bound");
eq(listeners.click?.[0]?.capture, true, "click listener must use the capture phase");
ok(!!stylesheetLink, "stylesheet link must be added to the window");
eq(stylesheetLink?.href, "chrome://xitags/content/xitags.css", "stylesheet URL must use the registered package + path");
// Must resolve to a real file inside the addon, or Zotero logs
// "No chrome package registered" and the chips render unstyled.
ok(!!resolveChrome(stylesheetLink?.href), `stylesheet URL must be under a registered chrome package (got ${stylesheetLink?.href})`);
ok(chromeFileExists(stylesheetLink?.href), "stylesheet URL must resolve to a file that exists in the addon");

// --- stylesheet vs. Zotero's own rules ------------------------------------
// Zotero 10 ships this rule (chrome/content/zotero-platform/win/zotero.css):
//     .virtualized-table .cell.clickable { display:flex; justify-content:center; padding:0 }
// `.clickable` is the only hook that stops a cell click from selecting the row,
// so we must use it - but that rule would centre our chips and strip the
// padding. We override it with a more specific selector. These checks encode
// the two facts that must stay true for the override to win.
const xitagsCss = readFileSync(ADDON + "chrome/content/xitags.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
function cssRule(selector) {
	const re = new RegExp("(^|})\\s*" + selector.replace(/[.*+?^${}()|[\]\\#]/g, "\\$&") + "\\s*\\{([^}]*)\\}");
	const m = re.exec(xitagsCss);
	return m ? m[2] : null;
}
// (a) id(1) class(4)  >  Zotero's class(3) - wins on specificity, no !important.
function specificity(sel) {
	return [(sel.match(/#[\w-]+/g) || []).length, (sel.match(/\.[\w-]+|\[[^\]]+\]/g) || []).length];
}
const OVERRIDE = "#zotero-items-tree .virtualized-table .cell.clickable.xitags-cell";
const overrideDecl = cssRule(OVERRIDE);
ok(!!overrideDecl, `stylesheet must contain the scoped .clickable override (${OVERRIDE})`);
const [zi, zc] = specificity(".virtualized-table .cell.clickable");
const [oi, oc] = specificity(OVERRIDE);
ok(oi > zi || (oi === zi && oc > zc), `override specificity (${oi},${oc}) must beat Zotero's .cell.clickable (${zi},${zc})`);
ok(/justify-content\s*:\s*flex-start/.test(overrideDecl || ""), "override must left-align the chips (Zotero centres .clickable)");
ok(/(^|;)\s*padding\s*:\s*0 0 0 6px/.test(overrideDecl || ""), "override must restore the left padding Zotero's .clickable removes");
ok(!/!important/.test(overrideDecl || ""), "override must win on specificity alone, not !important");

// (a2) An UNTAGGED ITEM's cell must look clickable. `.xitags-cell-empty` sets
// `cursor: default` (rightly, for collection/spacer rows), so the `-add`
// variant has to win back `pointer` - and it can only win if it is at least
// as specific and comes later in the file.
const emptyDecl = cssRule(".xitags-cell-empty") || "";
ok(/(^|;)\s*cursor\s*:\s*default/.test(emptyDecl), "plain empty cells (non-item rows) must keep the default cursor");
const addDecl = cssRule(".xitags-cell-add") || "";
ok(/(^|;)\s*cursor\s*:\s*pointer/.test(addDecl), "untagged-item cells must show the pointer cursor");
ok(xitagsCss.indexOf(".xitags-cell-add {") > xitagsCss.indexOf(".xitags-cell-empty {"),
	".xitags-cell-add must come after .xitags-cell-empty so its cursor wins (equal specificity)");
// The untagged cell shows NO text. Its one child is an invisible filler that
// only exists so the click has something to land on, so it must fill the cell.
ok(cssRule(".xitags-add-hint") === null, "stylesheet must not style an 'Add tag' placeholder (the cell shows no text)");
const fillerDecl = cssRule(".xitags-cell-filler") || "";
ok(/flex\s*:\s*1 1 auto/.test(fillerDecl), "the untagged cell's filler must stretch across the cell, so the whole cell is clickable");
ok(cssRule(".xitags-cell-add:hover .xitags-add-hint") === null, "no placeholder hover rule: there is no placeholder");

// (a3) `hidden` must actually hide the dialog's flex boxes.
//
// PROVEN IN A REAL BROWSER ENGINE (Chromium, with this very stylesheet): an
// element with `hidden` AND an author `display: flex` rule stays VISIBLE
// (computed display "flex"), because an author rule outranks the platform's
// `hidden` handling (xul.css `[hidden="true"]{display:none}` is a plain UA
// rule, and for HTML elements [hidden] is only a presentation attribute).
// Without the rule below, the "no tags yet" note was always showing and the
// dropdown could never be hidden. So this rule is load-bearing.
const hiddenDecl = cssRule("#xitags-window [hidden]") || "";
ok(!!hiddenDecl, "stylesheet must contain '#xitags-window [hidden]' or hidden never hides a flex box");
ok(/(^|;)\s*display\s*:\s*none\s*!important/.test(hiddenDecl),
	"the [hidden] rule must be `display: none !important` to beat the boxes' own display:flex");
// The one box the dialog hides with `.hidden` has an author display rule, so
// it is covered by that same selector (it lives inside the window).
//
// (.xitags-suggest used to be here: the list of existing tags was a dropdown
// that hid. It is now always shown - see (a4) - so it is no longer a box that
// hides.)
for (const sel of [".xitags-empty"]) {
	const decl = cssRule(sel) || "";
	ok(/(^|;)\s*display\s*:\s*flex/.test(decl), `${sel} sets display:flex, so it needs the [hidden] rule to be hideable`);
}

// (a4) The list of existing tags under the add-tag input is ALWAYS shown.
// The user asked for it to stay visible. Nothing may hide it: not the
// markup, not the script.
{
	const xhtml = readFileSync(ADDON + "chrome/content/tagsDialog.xhtml", "utf8");
	const tag = xhtml.match(/<div\s+id="xitags-suggest"[^>]*>/)?.[0] || "";
	ok(!!tag, "the dialog markup must have the #xitags-suggest element");
	ok(!/\bhidden\b/.test(tag), "#xitags-suggest must not start hidden: the list is always shown");
	const classAttr = tag.match(/\bclass="([^"]*)"/)?.[1] || "";
	ok(classAttr.split(/\s+/).includes("xitags-suggest"),
		"#xitags-suggest must keep its .xitags-suggest class (its styles)");
	const dlgSrc = readFileSync(ADDON + "chrome/content/tagsDialog.js", "utf8");
	// ...with ONE exception, the `suggestExistingTags` preference being off:
	// then the user asked for no suggestions, and the whole section (heading
	// and list) is hidden, in _setSuggestSectionHidden and nowhere else.
	const hides = [...dlgSrc.matchAll(/(?:box|suggest)\.hidden\s*=\s*(true|hidden)/g)];
	eq(hides.length, 1, "tagsDialog.js must hide the suggestion box in exactly one place: when suggestExistingTags is off");
	const setter = dlgSrc.match(/_setSuggestSectionHidden\(hidden\)\s*\{[\s\S]*?\n\t\}/)?.[0] || "";
	ok(/box\.hidden\s*=\s*hidden/.test(setter) && /title\.hidden\s*=\s*hidden/.test(setter),
		"that one place must hide the heading together with the list (no heading over an empty box)");
}

// (a5) Nothing in the dialog is SQUEEZED by a short window; the content
// scrolls instead. This is a contract the user chose, and it is what keeps
// both tag lists usable now that the existing-tag list is always shown (at
// the minimum window size, 320px, everything does not fit).
//
// The squeeze came from flex-shrink: the tag list was `flex: 0 1 auto`, so
// when the content was taller than the window the flex layout pressed the
// lists down to whatever room was left (measured: 30px for a list that
// needed 62px, 27px for one that wanted 132px). Two rules remove it, and
// BOTH are needed: the children must refuse to shrink, and the container
// must be the one that scrolls. (Without the second, the content would
// simply be cut off at the window's bottom edge, with no way to reach the
// footer.)
{
	const container = cssRule("#xitags-container") || "";
	ok(/(^|;)\s*overflow-y\s*:\s*(auto|scroll)/.test(container),
		"#xitags-container must scroll (overflow-y: auto) when the content is taller than the window");
	const children = cssRule("#xitags-container > *") || "";
	ok(!!children, "stylesheet must contain the '#xitags-container > *' rule (no child may be squeezed)");
	ok(/(^|;)\s*flex-shrink\s*:\s*0\b/.test(children),
		"every child of the container must refuse to shrink (flex-shrink: 0), or a short window squeezes it");
	// The tag list states its own flex shorthand too; it must not say 1.
	const list = cssRule(".xitags-tag-list") || "";
	ok(/(^|;)\s*flex\s*:\s*0\s+0\s+auto/.test(list), "the tag list must be flex: 0 0 auto (it may neither grow nor be squeezed)");
	// The existing-tag list is capped (so it scrolls on its own with many
	// tags) and is never hidden by the stylesheet.
	const suggest = cssRule(".xitags-suggest") || "";
	ok(/(^|;)\s*max-height\s*:\s*132px/.test(suggest), "the existing-tag list keeps its cap (max-height: 132px)");
	ok(/(^|;)\s*overflow-y\s*:\s*auto/.test(suggest), "...and scrolls within it (overflow-y: auto)");
	// The on-item rows and the no-match note have their styles.
	const cssAll = xitagsCss;
	ok(/\.xitags-suggest-item\.xitags-suggest-on-item\s*\{[^}]*cursor\s*:\s*default/.test(cssAll),
		"a tag already on the item is not a click target (cursor: default)");
	ok(/\.xitags-suggest-note\s*\{/.test(cssAll), "the 'No matching tag' note has a style");
	ok(/\.xitags-suggest-mark\s*\{/.test(cssAll), "the on-item check mark has a style");
	// The list must be the offsetParent of its rows: _scrollRowIntoView works
	// from a row's offsetTop, which is its place in the list only then.
	ok(/(^|;)\s*position\s*:\s*relative/.test(suggest),
		".xitags-suggest must be position: relative, so a row's offsetTop is its place in the list");
	// ...and the helper must not use scrollIntoView, which also scrolls the
	// dialog's container (measured: ~40px of the whole content dragged along).
	ok(!/\.\s*scrollIntoView\s*\(/.test(readFileSync(ADDON + "chrome/content/tagsDialog.js", "utf8")),
		"tagsDialog.js must not call scrollIntoView (it scrolls every ancestor; _scrollRowIntoView scrolls the list only)");
}

// (b) Uncolored chips must be visible as a chip. The user's library had no tag
// colors at all, so this is the style most rows actually use. A tint alone is
// ~1.2:1 against a white row (invisible); the boundary comes from the border.
const plainDecl = cssRule(".xitags-chip-plain") || "";
const borderMix = parseInt(/border\s*:[^;]*currentColor\s*(\d+)%/.exec(plainDecl)?.[1] || "0", 10);
function relLum(hex) {
	const c = [0, 2, 4].map(i => parseInt(hex.slice(1 + i, 3 + i), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) {
	const [x, y] = [relLum(a), relLum(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
}
function mix(fg, bg, pct) {
	const g = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
	return "#" + g(fg).map((v, i) => Math.round(g(bg)[i] * (1 - pct) + v * pct).toString(16).padStart(2, "0")).join("");
}
// Zotero's light theme: white rows, #1a1a1a text.
const borderOnLight = mix("#1a1a1a", "#ffffff", borderMix / 100);
const borderContrast = contrast(borderOnLight, "#ffffff");
ok(borderContrast >= 3, `plain-chip border (${borderOnLight}, ${borderContrast.toFixed(2)}:1 on a light row) must reach the 3:1 UI-boundary minimum`);

// ===========================================================================
// 3. Cell rendering
// ===========================================================================
console.log("4. renderCell()");
const item = {
	id: 42,
	libraryID: 1,
	getTags: () => [{ tag: "alpha", type: 0 }, { tag: "beta", type: 1 }],
};
rows[0] = { ref: item, isObjectRow: true };
rows[1] = { ref: { name: "Some Collection" }, isObjectRow: true }; // non-item row
rows[2] = { ref: null, isObjectRow: false }; // spacer/header row
// Zotero does NOT call our renderCell with the item tree as `this`. Its
// ItemTreeManager wraps every plugin function in PluginAPIBase as
// `(...args) => val(...args)`, which drops the receiver, so inside our strict-mode
// function `this` is `undefined`. This harness's fake manager does not wrap
// functions, so the receiver is dropped by hand to match Zotero's call shape.
// (An earlier version read `this.getRow(index)` and every cell came out empty.)
const renderCell = (index, data) => col.renderCell.call(undefined, index, data, { className: "c-x" }, false, fakeDocument);
Zotero.Tags.getColors = () => new Map([["beta", { color: "#5FB236", position: 0 }]]);

const cell0 = renderCell(0, "alpha, beta");
ok(cell0.className.split(" ").includes("clickable"), "cell must be 'clickable' so clicks don't change selection");
ok(cell0.className.split(" ").includes("cell"), "cell must keep the item-tree 'cell' class");
ok(cell0.className.includes("c-x"), "cell must keep the column's class name");
eq(cell0.getAttribute("data-xitags-cell"), "true", "cell must be marked for the click handler");
eq(cell0.dataset.rowIndex, "0", "cell must record its row index");
eq(cell0.getAttribute("aria-label"), "alpha, beta", "aria-label must list all tags");

const chips = cell0.children;
eq(chips.length, 2, "two tags must produce two chips");
eq(chips.map(c => c.children[0].textContent), ["alpha", "beta"], "chip text must be the tag names");
eq(chips.map(c => c.className.split(" ").filter(x => /^xitags-chip-(colored|plain)$/.test(x))[0]),
	["xitags-chip-plain", "xitags-chip-colored"], "only the Zotero-colored tag gets a background color");
eq(chips[1].style.getPropertyValue("--xitags-bg"), "#5FB236", "colored chip background must be the Zotero tag color");
eq(chips[0].style.getPropertyValue("--xitags-bg"), undefined, "uncolored chip must not set a background");

// Overflow: more tags than maxChips -> "+N" chip
const manyTags = Array.from({ length: 8 }, (_, i) => ({ tag: "t" + i, type: 0 }));
rows[3] = { ref: { id: 43, libraryID: 1, getTags: () => manyTags }, isObjectRow: true };
const cell3 = renderCell(3, "");
const chips3 = cell3.children;
eq(chips3.length, 6, "8 tags with maxChips=5 must draw 5 chips + 1 overflow chip");
eq(chips3[5].children[0].textContent, "+3", "overflow chip must report the hidden count");
ok(chips3[5].className.includes("xitags-chip-more"), "overflow chip must carry the 'more' class");

// Non-item and empty rows must not throw and must be empty
const cell1 = renderCell(1, "");
eq(cell1.className.includes("xitags-cell-empty"), true, "non-item row must render an empty cell");
const cell2 = renderCell(2, "");
eq(cell2.className.includes("xitags-cell-empty"), true, "null-ref row must render an empty cell");

// --- an UNTAGGED ITEM must still be clickable -------------------------------
// The cell would otherwise be an invisible empty box with a default cursor, so
// the user has nothing to click to open the editor for an item without tags.
const untaggedItem = { id: 44, libraryID: 1, getTags: () => [] };
rows[4] = { ref: untaggedItem, isObjectRow: true };
const cell4 = renderCell(4, "");
eq(cell4.className.includes("xitags-cell-empty"), true, "untagged item: cell still counts as empty (no chips)");
eq(cell4.className.includes("xitags-cell-add"), true, "untagged item: cell must carry the clickable class (pointer cursor)");
eq(cell1.className.includes("xitags-cell-add"), false, "non-item row must NOT get the clickable class");
eq(cell2.className.includes("xitags-cell-add"), false, "spacer row must NOT get the clickable class");
// The untagged cell shows NO text: no "Add tag" pill, no tooltip, no label.
const fillers = cell4.children.filter(c => c.className.split(" ").includes("xitags-cell-filler"));
eq(fillers.length, 1, "untagged item: exactly one (invisible) filler child, so there is something to click");
eq(cell4.children.length, 1, "untagged item: the filler is the cell's ONLY child (no placeholder)");
eq(fillers[0]?.textContent, "", "untagged item: the filler must be empty - no text");
eq(cell4.textContent, "", "untagged item: the cell must show no text at all");
eq(cell4.getAttribute("aria-label"), null, "untagged item: no 'add tag' label (an empty value is announced by the column itself)");
// `title` is never set on this cell. (A real element reports "" for that, the
// harness reports undefined, so assert "falsy and not a string with text".")
ok(!cell4.title, "untagged item: no tooltip");
eq(cell1.children.length, 0, "non-item row must stay blank (no filler)");
eq(cell2.children.length, 0, "spacer row must stay blank (no filler)");
// The tagged cell must not have picked up the placeholder.
eq(cell0.children.filter(c => c.className.includes("xitags-add-hint")).length, 0, "tagged item must not show the placeholder");

console.log("5. dataProvider() never throws");
eq(col.dataProvider(null, "k"), "", "null item");
eq(col.dataProvider({}, "k"), "", "object without getTags");
eq(col.dataProvider({ getTags() { throw new Error("boom"); } }, "k"), "", "getTags that throws");
eq(col.dataProvider(item, "k"), "alpha, beta", "real item");

// ===========================================================================
// 4. Click -> modal
// ===========================================================================
console.log("6. click handling");
const clickFn = listeners.click[0].fn;
const fire = (target, button = 0) => {
	const ev = {
		button, target, stopped: false, prevented: false,
		stopPropagation() { this.stopped = true; },
		preventDefault() { this.prevented = true; },
	};
	clickFn(ev);
	return ev;
};

let opened = null;
win.openDialog = (url, name, features, io) => { opened = { url, name, features, io }; };

const ev = fire(chips[0].children[0]); // click deep inside a chip
ok(!!opened, "left-click on a chip must open the modal");
eq(opened?.io.itemID, 42, "modal must receive the clicked row's item");
eq(opened?.url, "chrome://xitags/content/tagsDialog.xhtml", "modal URL must use the registered package + path");
ok(!!resolveChrome(opened?.url), `modal URL must be under a registered chrome package (got ${opened?.url})`);
ok(chromeFileExists(opened?.url), "modal URL must resolve to a file that exists in the addon");
// The dialog's own stylesheet must also resolve, since it is loaded in a new window.
const dialogSrc = readFileSync(ADDON + "chrome/content/tagsDialog.xhtml", "utf8");
for (const m of dialogSrc.matchAll(/href="(chrome:\/\/xitags\/[^"]+)"/g)) {
	ok(chromeFileExists(m[1]), `tagsDialog.xhtml stylesheet ${m[1]} must resolve to a real file`);
}
ok(opened?.features.includes("modal"), "dialog must be modal");
eq([ev.stopped, ev.prevented], [true, true], "click must not fall through to row selection");

opened = null;
const outside = fire(makeElement("span"));
eq(opened, null, "click outside our column must not open the modal");
eq(outside.stopped, false, "click outside our column must not be intercepted");

opened = null;
fire(chips[0].children[0], 2);
eq(opened, null, "right-click must not open the modal");

opened = null;
const inner1 = makeElement("span");
cell1.appendChild(inner1);
fire(inner1);
eq(opened, null, "click on a non-item row must not open the modal");

// An item WITHOUT tags: a click anywhere in its cell - on the filler or on the
// bare cell - must open the editor for that item. (The cell shows no text.)
opened = null;
ok(cell4.children.length > 0, "untagged item: cell must contain something to click (precondition for the next check)");
const ev4 = fire(cell4.children[0] || cell4); // click on the invisible filler
ok(!!opened, "click on the untagged cell's filler must open the modal");
eq(opened?.io.itemID, 44, "untagged item: modal must receive THAT row's item");
eq([ev4.stopped, ev4.prevented], [true, true], "untagged item: click must not fall through to row selection");
opened = null;
fire(cell4); // click on the cell itself
eq(opened?.io.itemID, 44, "untagged item: clicking the bare cell must open the modal too");
// Non-item rows keep swallowing nothing: there is still nothing to edit there.
opened = null;
fire(cell1);
eq(opened, null, "non-item row: must stay non-editable");
// Rows that cannot be resolved must not open an editor for the wrong item.
opened = null;
fire(cell2);
eq(opened, null, "spacer row: must stay non-editable");

// ===========================================================================
// 6a. The column is force-shown at most ONCE, and then the user's
//     column-picker choice is final. (README: "If you hide it afterwards, it
//     stays hidden.")
// ===========================================================================
console.log("6a. column auto-show respects the column picker");
// The tag column as Zotero stores it: hidden only if the user unticked it.
const tagColumn = () => treeColumns.find(c => c.dataKey === col.key);
// One plugin start for `win`: what hooks.onMainWindowLoad does for a window.
const startOnce = async () => { await Zotero.XiTags.showColumnOnce(win); };
// The preference that a fresh install starts with (prefs.js default).
const freshInstall = () => { delete prefStore[Zotero.XiTags.PREFS.columnShownOnce]; };
const shownOnce = () => prefStore[Zotero.XiTags.PREFS.columnShownOnce];
const userHides = () => { columnPrefs = { [col.key]: { hidden: true } }; tagColumn().hidden = true; };
const resetsAfter = async () => { const before = columnResets; await startOnce(); return columnResets - before; };

// (a) A FRESH INSTALL: the column is visible by default, so nothing is
//     forced. The first run must still count as spent.
freshInstall();
columnPrefs = {}; tagColumn().hidden = false;
eq(await resetsAfter(), 0, "fresh install: the column is already visible, so nothing is force-shown");
eq(shownOnce(), true, "fresh install: the first run must still be recorded as spent");
eq(tagColumn().hidden, false, "fresh install: the column is visible");

// (b) ...so that when the user then hides it in the column picker, the next
//     start leaves it hidden. This is the bug: the first run used NOT to
//     count, and the user's first hide was undone on the next start.
userHides();
eq(await resetsAfter(), 0, "user hid the column after a fresh install: the next start must not force it back on");
eq(tagColumn().hidden, true, "...and it must stay hidden");
eq(shownOnce(), true, "...and the one forced show is still spent");

// (c) A column that is ALREADY HIDDEN on the very first run is force-shown
//     once (that is the point of autoShowColumn)...
freshInstall();
columnPrefs = { [col.key]: { hidden: true } }; tagColumn().hidden = true;
eq(await resetsAfter(), 1, "first run with the column hidden: it is force-shown once");
eq(tagColumn().hidden, false, "...and it is visible");
eq(shownOnce(), true, "...and that one show is recorded as spent");

// (d) ...and only once: hiding it again sticks.
userHides();
eq(await resetsAfter(), 0, "after the one forced show, a column the user hides must stay hidden");
eq(tagColumn().hidden, true, "...and it must stay hidden");

// (e) With the preference off, the column is never touched - and the "once"
//     is not spent, so turning the preference on later still gets its show.
freshInstall();
prefStore[Zotero.XiTags.PREFS.autoShowColumn] = false;
columnPrefs = { [col.key]: { hidden: true } }; tagColumn().hidden = true;
eq(await resetsAfter(), 0, "autoShowColumn off: a hidden column must not be force-shown");
eq(tagColumn().hidden, true, "...and it stays hidden");
eq(shownOnce(), undefined, "...and the forced show is not spent");
prefStore[Zotero.XiTags.PREFS.autoShowColumn] = true;
eq(await resetsAfter(), 1, "autoShowColumn turned on: the column is force-shown once");

// Leave the harness as the later sections expect: the column visible.
freshInstall();
columnPrefs = {}; tagColumn().hidden = false;

// ===========================================================================
// 4b. The modal is larger and resizable, and remembers its size
// ===========================================================================
console.log("6b. resizable modal");
// `opened` still holds the last successful open from section 6 (the click on
// chips[0]); the later clicks that must NOT open a dialog set it to null first.
win.openDialog = (url, name, features, io) => { opened = { url, name, features, io }; };
fire(chips[0].children[0]);
ok(!!opened, "left-click must still open the modal");
const features = String(opened?.features ?? "");
// A Firefox window can only be dragged by its edges when opened with `resizable`.
ok(features.split(",").includes("resizable"), `dialog must be opened resizable (features: ${features})`);
ok(features.split(",").includes("modal"), "dialog must stay modal after adding resizable");

// Firefox keys a window's saved size by its document + NAME. A per-item name
// would give every item its own size, so the name must not depend on the item.
const dialogName = String(opened?.name ?? "");
ok(dialogName !== "" && !dialogName.includes(String(item.id)), `dialog window name must be stable across items (got "${dialogName}")`);
const openedNames = new Set();
win.openDialog = (_url, name) => { openedNames.add(name); };
fire(chips[0].children[0]);
fire(cell3.children[0]); // a different item (id 43)
eq(openedNames.size, 1, "two different items must reuse one window name");

// The root is an XHTML window (root element `html`), as in Zotero's own
// resizable editor, with persisted size attributes. It must NOT be a <dialog>
// root: that fits itself to its content after load, which would discard the
// saved size. It must not be a XUL <window> + <vbox> either: XUL boxes are
// laid out by XUL's box system, not CSS flexbox, so a vbox styled with CSS
// `flex` never stretched to the window.
//
// Match the real ELEMENT, not just the first text occurrence: the comment at the
// top of the file talks about other roots, so a naive text search finds that.
const dialogMarkup = dialogSrc.replace(/<!--[\s\S]*?-->/g, "");
ok(/^<\?xml[\s\S]*?<html\b/.test(dialogMarkup) && !/<dialog[\s>]/.test(dialogMarkup), "tagsDialog.xhtml root must be an XHTML window (root element html), not <dialog>");
ok(!/<window\b/.test(dialogMarkup), "tagsDialog.xhtml must not use a XUL <window> root (XUL boxes do not take part in CSS flex layout)");
const rootTag = (dialogMarkup.match(/<html\b[\s\S]*?>/) || [""])[0];
const attr = name => (rootTag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i")) || [])[1];
ok(!!attr("windowtype"), "the window root must declare a stable windowtype");
const persisted = String(attr("persist") || "").split(/\s+/);
for (const a of ["width", "height"]) {
	ok(persisted.includes(a), `the window root must persist "${a}" so the size is remembered (persist="${attr("persist")}")`);
}
// First-open defaults: larger than the old fixed 460 x ~300 content-sized box.
const defW = parseInt(attr("width"), 10);
const defH = parseInt(attr("height"), 10);
ok(defW >= 640, `default width must be clearly larger than 460 (got ${defW})`);
ok(defH >= 480, `default height must be clearly larger than the old content-sized box (got ${defH})`);
ok(parseInt(attr("minwidth"), 10) >= 400 && parseInt(attr("minheight"), 10) >= 280, "the window root must set sane minimum dimensions");

// The sizing chain is CSS flexbox all the way down, using Zotero's utility
// classes (.vbox = flex column, .flex = flex:1). EVERY link needs them, and
// the root is the one that is easy to forget: an html element is a block box
// by default, and `flex: 1` on a body does nothing unless its parent is a
// flex container. Without these two classes on the root the content sits at
// its natural height at the top of the window however much it is resized.
const classesOf = tag => ((tag.match(/\bclass\s*=\s*"([^"]*)"/) || [])[1] || "").split(/\s+/);
const isFlexColumn = tag => { const c = classesOf(tag); return c.includes("vbox") && c.includes("flex"); };
ok(isFlexColumn(rootTag), `the root element must be a growing flex column (class="vbox flex"; got class="${classesOf(rootTag).join(" ")}")`);
const bodyTag = (dialogMarkup.match(/<body\b[\s\S]*?>/) || [""])[0];
ok(isFlexColumn(bodyTag), `the body must be a growing flex column (class="vbox flex"; got class="${classesOf(bodyTag).join(" ")}")`);
const containerTag = (dialogMarkup.match(/<div\b[^>]*id="xitags-container"[^>]*>/) || [""])[0];
ok(isFlexColumn(containerTag), `#xitags-container must be a growing flex column (class="vbox flex"; got class="${classesOf(containerTag).join(" ")}")`);

// The content must follow the window instead of staying at a fixed size.
const dlgCss = xitagsCss; // comments already stripped
const rootRule = (dlgCss.match(/html#xitags-window\s*\{([^}]*)\}/) || [])[1] || "";
ok(/(^|;)\s*height\s*:\s*100%/.test(rootRule), "the root element must take the window's height (html#xitags-window { height: 100% })");
const containerRule = (dlgCss.match(/#xitags-container\s*\{([^}]*)\}/) || [])[1] || "";
ok(/(^|;)\s*flex\s*:\s*1 1 auto/.test(containerRule), "#xitags-container must stretch to the window height (flex: 1 1 auto)");
// "Fill the parent" (100%) is right; a fixed LENGTH (px, em, ...) is what must
// be avoided. A percentage is not a length: match on the unit, not on digits.
ok(!/(^|;)\s*width\s*:\s*[^;"}]*(?:px|em|rem|pt|cm|mm|in)\b/.test(containerRule), "#xitags-container must not fix its width to a length");
ok(/(^|;)\s*min-height\s*:\s*0/.test(containerRule), "#xitags-container must let its children shrink (min-height: 0)");
// The content BOX follows the window (the four checks above), so the content
// can sit at the top of it. The tag list itself is sized by its TAGS: it must
// not grow with the window (that left one tag in a box tall enough for a
// dozen), and it is capped at about half the window, scrolling beyond that.
const listRule = (dlgCss.match(/\.xitags-tag-list\s*\{([^}]*)\}/) || [])[1] || "";
ok(!/(^|;)\s*flex\s*:\s*1/.test(listRule), ".xitags-tag-list must NOT grow with the window (its flex-grow must be 0)");
ok(/(^|;)\s*max-height\s*:\s*50vh/.test(listRule), ".xitags-tag-list must be capped at about half the window (max-height: 50vh)");
ok(/(^|;)\s*box-sizing\s*:\s*border-box/.test(listRule), ".xitags-tag-list's cap must cover its padding and border (box-sizing: border-box)");
ok(/(^|;)\s*overflow-y\s*:\s*auto/.test(listRule), ".xitags-tag-list must scroll once it reaches the cap (overflow-y: auto)");
// And the footer must not be pushed to the bottom of the window: it follows
// the content, so the window's spare height is left empty below it.
const footerRule = (dlgCss.match(/\.xitags-footer\s*\{([^}]*)\}/) || [])[1] || "";
ok(!/(^|;)\s*margin-top\s*:\s*auto/.test(footerRule), ".xitags-footer must NOT be pinned to the window's bottom (no margin-top: auto)");

// Closing: the window has no <dialog> binding's key handling, so Close and
// Escape must be wired explicitly, or the editor could not close.
const dialogJs = readFileSync(ADDON + "chrome/content/tagsDialog.js", "utf8");
ok(/getElementById\("xitags-close-button"\)/.test(dialogJs), "tagsDialog.js must wire the Close button");
ok(/key\s*!==?\s*"Escape"/.test(dialogJs), "tagsDialog.js must handle the Escape key");
ok(/<button[^>]*id="xitags-close-button"/.test(dialogMarkup), "tagsDialog.xhtml must contain the Close button");
// The dialog's code must reach the window as a global. Zotero's own
// HTML-rooted windows load it with a script element in <head>, in document
// order, after Zotero's core globals.
ok(/<script\s+src="chrome:\/\/zotero\/content\/include\.js"\s*\/?>/.test(dialogMarkup), "tagsDialog.xhtml must load Zotero's core globals (include.js)");
ok(/<script\s+src="chrome:\/\/xitags\/content\/tagsDialog\.js"\s*\/?>/.test(dialogMarkup), "tagsDialog.xhtml must load tagsDialog.js with a script element");
const includeAt = dialogMarkup.indexOf('src="chrome://zotero/content/include.js"');
const dialogScriptAt = dialogMarkup.indexOf('src="chrome://xitags/content/tagsDialog.js"');
// Script order: Zotero's core globals first. tagsDialog.js does not use them
// while loading (it only defines its object), but its methods do, and Zotero's
// own windows load include.js first as well.
ok(includeAt !== -1 && dialogScriptAt > includeAt, "include.js must load before tagsDialog.js");
ok(/^\s*var Zotero_XiTags_Dialog\s*=/m.test(dialogJs), "tagsDialog.js must declare Zotero_XiTags_Dialog as a top-level var, so it becomes a property of the window");

// How the dialog is STARTED. It must not be an onload attribute: in this
// document (root element `html`) that attribute never ran, so the editor
// opened with no code behind it. No HTML-rooted window in Zotero's engine uses
// one either; progressBar.js registers a listener from its script:
//
//     window.addEventListener("load", Zotero_ProgressBar.onLoad, false);
//
// The listener is registered by a script in the head, so it exists before the
// document is parsed and the `load` event fires after the whole document is.
ok(!/\bon(un)?load\s*=/.test(dialogMarkup), "tagsDialog.xhtml must not use an onload/onunload attribute (it does not run in an html-rooted window)");
// What the listeners DO is checked behaviourally below, where the script is
// loaded and the events are fired; here only that the registration exists.
ok(/window\.addEventListener\(\s*(["'])load\1\s*,/.test(dialogJs), "tagsDialog.js must register a window \"load\" listener");
ok(/window\.addEventListener\(\s*(["'])unload\1\s*,/.test(dialogJs), "tagsDialog.js must register a window \"unload\" listener");
// sizeToContent() would shrink the window back to its content on every open.
ok(!/window\.sizeToContent\(/.test(dialogJs), "tagsDialog.js must not call sizeToContent(): it discards the remembered size");

// restore the recording stub for the teardown section
win.openDialog = (url, name, f, io) => { opened = { url, name, features: f, io }; };

// Run the dialog's own script in a simulated window. A plain <window> gives up
// the <dialog> binding's built-in Close/Escape handling, so those paths now
// live in tagsDialog.js and must be exercised, not just matched by regex.
	console.log("6c. dialog closing behaviour");
{
	const dialogJsSrc = readFileSync(ADDON + "chrome/content/tagsDialog.js", "utf8");
	// A node with real child tracking and attributes. The dropdown code reads
	// `box.children`, `childElementCount` and `hidden`, and keeps ARIA state on
	// the input with setAttribute/removeAttribute, so a thinner fake would fail
	// for reasons that have nothing to do with the dialog.
	const mkNode = () => {
		const n = {
			hidden: false, listeners: {}, value: "", dataset: {}, className: "",
			// A real element's `style` keeps what is assigned to it. The dialog
			// sets custom properties with setProperty() and positions the color
			// palette by assigning `top`/`left` (tagsDialog.js, _placePalette);
			// the tests read those back.
			style: { setProperty(k, v) { this[k] = v; } },
			children: [], _attrs: {}, parentElement: null, id: "",
			get childElementCount() { return this.children.length; },
			addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
			removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); },
			appendChild(c) { this.children.push(c); c.parentElement = this; c.isConnected = true; return c; },
			// Element.append(): several nodes, skipping null/undefined.
			append(...cs) { for (const c of cs) { if (c != null) this.appendChild(c); } },
			replaceChildren(...cs) {
				for (const c of this.children) c.parentElement = null;
				this.children = [];
				for (const c of cs) this.appendChild(c);
			},
			remove() {
				if (this.parentElement) {
					this.parentElement.children = this.parentElement.children.filter(c => c !== this);
					this.parentElement = null;
				}
				this.isConnected = false;
			},
			setAttribute(k, v) { this._attrs[k] = String(v); },
			getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; },
			removeAttribute(k) { delete this._attrs[k]; },
			classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); },
				toggle(c, f) { if (f === undefined) { f = !this._s.has(c); } f ? this._s.add(c) : this._s.delete(c); return f; },
				contains(c) { return this._s.has(c); } },
			focus() { this.focusCount++; }, scrollIntoView() {},
			// A real element becomes document.activeElement when focused. The
			// tests count focus() on the add-tag input to check that adding a
			// tag leaves the keyboard there (tagsDialog.js, _addTag).
			focusCount: 0,			// A real element can always be measured. The dialog reads each
			// box's height (tagsDialog.js, _logLayout), the swatch's position
			// and the palette's size (tagsDialog.js, _placePalette). A test
			// sets `n.top/left/width/height` to give a box a place; unset is 0.
			getBoundingClientRect() {
				const top = this.top || 0, left = this.left || 0;
				const width = this.width || 0, height = this.height || 0;
				return { top, left, width, height, right: left + width, bottom: top + height };
			},
			// In a real document an element is connected once it is in the tree.
			// The placement maths bails out for a detached anchor.
			isConnected: false,
		};
		return n;
	};
	const byId = Object.fromEntries([
		"xitags-close-button", "xitags-suggest", "xitags-add-input", "xitags-add-button",
		// header nodes written by _renderHeader()
		"xitags-container", "xitags-item-title", "xitags-item-subtitle", "xitags-item-icon",
		// the tag list and the "no tags yet" note
		"xitags-tag-list", "xitags-empty",
		// NOTE: no "xitags-palette" here. That element only exists in a real
		// document while a color palette is open, and the Escape handler decides
		// "a palette is open" from its presence. Step 5 below creates it.
	].map(id => [id, mkNode()]));
	// Start the list hidden so the test proves the dialog itself reveals it on
	// load. (The real markup never hides it; this is a stricter stand-in.)
	byId["xitags-suggest"].hidden = true;
	const docListeners = {};
	const winListeners = {};
	let closeCalls = 0;
	// The item methods the dialog really calls: getTags() in onLoad(),
	// getDisplayTitle() in _renderHeader(), setTags()/saveTx() when saving.
	// The working copy starts empty so "add tag" is observable.
	let savedTags = null;
	const dlgItem = {
		libraryID: 1,
		itemTypeID: 1,
		getTags: () => [],
		getDisplayTitle: () => "A title",
		setTags(tags) { savedTags = tags.map(t => ({ ...t })); },
		saveTx: async () => {},
	};
	const saved = () => savedTags;
	// The real plugin passes this flag from the `suggestExistingTags`
	// preference (default true). Without it the dialog keeps the dropdown
	// closed on purpose, so a test of the dropdown must set it.
	const dlgWindow = {
		arguments: [{ item: dlgItem, suggestExistingTags: true }],
		close() { closeCalls++ },
		// A real window accepts window-level listeners; the dialog's resize
		// logging (tagsDialog.js, _bindWindow) and the color palette's
		// follow-its-swatch behaviour (tagsDialog.js, _openPalette) depend on it.
		addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
		removeEventListener(type, fn) { winListeners[type] = (winListeners[type] || []).filter(f => f !== fn); },
	};
	// The library's tags, as Zotero.Tags.getAll() returns them. `types` is the
	// tag-type filter the dialog passes, so record what it asked for.
	//   type 0 = manual, 1 = automatic (imported from metadata)
	const libraryTags = [
		{ tag: "Quantum Physics", type: 0 },
		{ tag: "Physics", type: 0 },
		{ tag: "physics - atomic", type: 0 }, // different case + extra words
		{ tag: "Imported Keyword", type: 1 }, // automatic: must NOT be offered
	];
	const getAllCalls = [];
	const alerts = [];
	const debugLines = [];
	const dlgZotero = {
		logError: e => loggedErrors.push(String(e)),
		// What the dialog writes to Zotero's debug output, so its diagnostics
		// can be asserted on instead of merely not crashing.
		debug: msg => debugLines.push(String(msg)),
		// An alert means the dialog hit an error path; record it so a test can tell.
		alert: (...args) => alerts.push(args.map(String).join(" ")),
		Tags: {
			getColors: () => new Map(),
			compareTagsOrder: (lib, a, b) => a.localeCompare(b),
			// Mirrors Zotero: only rows whose type is in `types` are returned.
			getAll: async (libraryID, types) => {
				getAllCalls.push({ libraryID, types });
				return libraryTags.filter(t => !types || types.includes(t.type));
			},
		},
		UIProperties: { registerRoot() {} },
		ItemTypes: { getLocalizedString: () => "Journal Article" },
	};
	// Minimal document: only what the dialog's methods touch.
	// getElementById returns null for unknown ids, like a real Document - the
	// Escape handler relies on "no palette element" meaning "no palette open".
	//
	// It also finds elements the dialog CREATES and attaches, the way a real
	// document does: `byId` holds the static markup, and anything with an id
	// that is in the tree under a static element (the color palette, which
	// _openPalette creates and appends to the container) is found by search.
	const findInTree = (node, id) => {
		if (!node) return null;
		if (node.id === id) return node;
		for (const c of node.children || []) {
			const hit = findInTree(c, id);
			if (hit) return hit;
		}
		return null;
	};
	const dlgDocument = {
		getElementById: id => byId[id] ?? Object.values(byId).map(root => findInTree(root, id)).find(Boolean) ?? null,
		createElement: () => mkNode(),
		querySelector: () => null,
		addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
		removeEventListener(type, fn) { docListeners[type] = (docListeners[type] || []).filter(f => f !== fn); },
		// Every real document has a root element; the dialog's layout log names
		// it (tagsDialog.js, _logLayout). Mirror the real markup: the dialog's
		// root is an html element carrying Zotero's flex-column classes.
		documentElement: { localName: "html", className: "vbox flex" },
	};
	const dlgSandbox = {
		window: dlgWindow, document: dlgDocument, Zotero: dlgZotero,
		// The real timers, as in a window: the dropdown's blur handler cancels
		// its own close-timer when focus returns (tagsDialog.js, _bind).
		console, setTimeout, clearTimeout, Services: {}, Zotero_XiTags_Dialog: undefined,
	};
	vm.createContext(dlgSandbox);
	// Load the script the way the window does: as a classic script, which is
	// all a script element in the head does. That registers the dialog's own
	// "load" listener (see the end of tagsDialog.js).
	vm.runInContext(dialogJsSrc, dlgSandbox, { filename: "tagsDialog.js" });
	const D = dlgSandbox.Zotero_XiTags_Dialog;
	ok(!!D && typeof D.onLoad === "function", "tagsDialog.js must define Zotero_XiTags_Dialog");
	const windowLoadListeners = winListeners.load || [];
	eq(windowLoadListeners.length, 1, "loading tagsDialog.js must register exactly one window \"load\" listener (it is how the dialog is started)");

	// Give the boxes the heights the real layout produces in a 720x560 window
	// (measured in a browser engine with Zotero's stylesheet): the container
	// fills the window and the tag list takes what the other rows leave. Set
	// BEFORE the load, so
	// the load-time measurement reads them.
	const layoutLines = () => debugLines.filter(l => l.includes("[XiTags] dialog "));
	const layOut = (w, h, container, list) => {
		dlgWindow.innerWidth = w;
		dlgWindow.innerHeight = h;
		byId["xitags-container"].height = container;
		byId["xitags-tag-list"].height = list;
	};
	layOut(720, 560, 560, 351);

	// onLoad() reaches the end without throwing (it closes the window on error).
	// It is STARTED the way the real window starts it: by the window's `load`
	// event, not by calling the method directly. The dialog once relied on an
	// onload attribute that never ran in this kind of document; the editor
	// opened with nothing behind it, and a test that called onLoad() by hand
	// could not see it.
	const before = loggedErrors.length;
	for (const fn of windowLoadListeners) fn({ type: "load" });
	eq(closeCalls, 0, "the window's load event must start the dialog without closing it (a failure would close the window)");
	eq(loggedErrors.length, before, "the load event must not log an error");

	// The unload listener must reach onUnload. Watch the method itself, so the
	// test does not depend on how the listener is written.
	{
		let unloadCalls = 0;
		const realOnUnload = D.onUnload;
		D.onUnload = function () { unloadCalls++; };
		try {
			for (const fn of winListeners.unload || []) fn({ type: "unload" });
		}
		finally {
			D.onUnload = realOnUnload;
		}
		eq((winListeners.unload || []).length, 1, "loading tagsDialog.js must register exactly one window \"unload\" listener");
		eq(unloadCalls, 1, "the window's unload event must call Zotero_XiTags_Dialog.onUnload()");
	}

	// The dialog is silent unless it says how it was laid out: a tag editor
	// that opens at the wrong size leaves no other trace in the debug output.
	// So a load must write one layout line with the measured heights, and it
	// must name the root and its classes: an html root WITHOUT the flex-column
	// classes is exactly the bug that left the content at its natural height.
	const loadLine = layoutLines().find(l => l.includes("dialog loaded:"));
	ok(!!loadLine, "onLoad() must log the dialog's layout (\"dialog loaded:\")");
	ok(!!loadLine && loadLine.includes('root <html> class="vbox flex"'), "the layout line must name the document root and its classes");
	ok(!!loadLine && loadLine.includes("window 720x560"), "the layout line must report the window size");
	ok(!!loadLine && loadLine.includes("container 560"), "the layout line must report the container's height (it fills the window)");
	ok(!!loadLine && loadLine.includes("tag list 351"), "the layout line must report the tag list's height");

	// Resizing re-measures, debounced: a drag fires `resize` continuously, and
	// that must produce ONE line per drag, not one per mouse move - and the
	// line must carry the NEW sizes, proving the dialog measured again.
	const resizes = winListeners.resize || [];
	eq(resizes.length, 1, "the dialog must listen for window resize (to log the layout after a drag)");
	const linesBefore = layoutLines().length;
	layOut(1100, 800, 800, 591); // as a browser engine with Zotero's stylesheet measures it
	for (let i = 0; i < 5; i++) {
		for (const fn of resizes) fn({ type: "resize" });
	}
	await new Promise(r => setTimeout(r, 400)); // past the dialog's 250ms debounce
	const resizeLines = layoutLines().slice(linesBefore);
	eq(resizeLines.length, 1, "five rapid resize events must log one line (debounced)");
	const resizeLine = resizeLines[0] || "";
	ok(resizeLine.includes("dialog resized:"), "the line logged after a resize must say \"dialog resized:\"");
	ok(resizeLine.includes("window 1100x800"), "the resize line must report the NEW window size");
	ok(resizeLine.includes("container 800"), "the resize line must report the container's NEW height (it follows the window)");
	ok(resizeLine.includes("tag list 591"), "the resize line must report the tag list's NEW height (it absorbs the new space)");

	// The diagnostics must not be able to break the dialog: with no Zotero.debug
	// at all, the logging helpers themselves must not throw. (Checked by
	// calling them directly: a second onLoad() would register every listener a
	// second time, a state a real window, which loads once, never reaches.)
	{
		const z = dlgSandbox.Zotero;
		const debug = z.debug;
		z.debug = undefined;
		try {
			const errors = loggedErrors.length;
			D.log("probe");
			D._logLayout("probe");
			eq(loggedErrors.length, errors, "the logging helpers must not log an error when Zotero.debug is unavailable");
		}
		finally {
			z.debug = debug;
		}
	}
	// And exactly one of each window-level listener after one load, so that a
	// click or a key is handled once, not twice.
	eq((winListeners.resize || []).length, 1, "one resize listener after one load");
	eq((docListeners.keydown || []).length, 1, "one keydown listener after one load");

	// Let pending promises (the library-tag load started by onLoad) settle.
	const settle = () => new Promise(r => setTimeout(r, 0));
	await settle();

	const input = byId["xitags-add-input"];
	const suggestBox = byId["xitags-suggest"];
	const suggestions = () => rows().map(c => c.dataset.tag);
	// Only the tag rows, never the "No matching tag" note (which has no tag).
	const rows = () => suggestBox.children.filter(c => !!c.dataset.tag);
	const fire_ = (target, type, ev = {}) => { for (const fn of target.listeners[type] || []) fn(ev); };

	const key = (target, k) => {
		let prevented = false;
		const ev = { key: k, defaultPrevented: false, preventDefault() { prevented = true; this.defaultPrevented = true; } };
		// Document-level listeners (the Escape handler) ...
		for (const fn of docListeners.keydown || []) fn(ev);
		// ... and the input's own listener, as a real keypress in the input would.
		for (const fn of (target.listeners.keydown || [])) fn(ev);
		return prevented;
	};

	// Each check measures its OWN delta in closeCalls, so a failure names the
	// exact broken behaviour instead of shifting every later count.
	const closes = fn => { const n = closeCalls; fn(); return closeCalls - n; };
	const keyIn = (target, k) => closes(() => key(target, k));

	// --- the list of existing tags under the add-tag input ----------------
	// The list is ALWAYS shown. It is drawn on load - no focus event, no
	// keystroke needed. (The fake document has no focus tracking, which makes
	// this a strong test: if the list needed focus, it would still be empty.)
	ok(suggestBox.hidden === false, "the list of existing tags must be shown on load, without focusing the input");
	eq(suggestions(), ["Physics", "physics - atomic", "Quantum Physics"],
		"with nothing typed, the list must show every manual tag in the library (sorted)");
	ok(!suggestions().includes("Imported Keyword"), "automatic tags (type 1) must NOT be offered");
	eq(getAllCalls.at(-1)?.types, [0], "the dialog must ask Zotero for manual tags only (types [0])");
	eq(input.getAttribute("aria-expanded"), "true", "the list must be announced (aria-expanded)");

	// 1. Typing narrows the list to tags CONTAINING the typed text, any case.
	input.value = "phys";
	fire_(input, "input");
	await settle();
	eq(suggestions(), ["Physics", "physics - atomic", "Quantum Physics"], "'phys' must match tags containing it, in any case");
	input.value = "QUANTUM";
	fire_(input, "input");
	await settle();
	eq(suggestions(), ["Quantum Physics"], "filtering must be case-insensitive");
	// ...and it is a CONTAINS match, not prefix-only.
	input.value = "atomic";
	fire_(input, "input");
	await settle();
	eq(suggestions(), ["physics - atomic"], "filter must match text inside the tag, not only at its start");

	// 2. No match: the list STAYS (showing a note) and Enter then creates a
	//    NEW tag. It is never hidden.
	input.value = "brand-new";
	fire_(input, "input");
	await settle();
	ok(suggestBox.hidden === false, "typing text that matches no tag must NOT hide the list");
	eq(rows(), [], "...there are no tag rows to show");
	const note = suggestBox.children[0];
	eq(note?.className, "xitags-suggest-note", "...a note stands in for the missing rows");
	eq(note?.textContent, "No matching tag", "...and says so");
	eq(input.getAttribute("aria-expanded"), "false", "with nothing to pick, the list must not be announced as expanded");
	eq(keyIn(input, "Enter"), 0, "Enter must not close the editor");
	ok(D._tags.some(t => t.tag === "brand-new"), "Enter with unmatched text must create the new tag");
	eq(input.value, "", "the input must be cleared after adding");
	await settle();
	// After adding, the list is back: every existing tag, the new one included.
	// (localeCompare is case-insensitive, so "brand-new" sorts first.)
	eq(suggestions(), ["brand-new", "Physics", "physics - atomic", "Quantum Physics"],
		"after adding, the list must show ALL existing tags again, the new one included");
	eq(input.getAttribute("aria-expanded"), "true", "...and be announced again");

	// 3. Picking from the list by mouse adds THAT tag (not the typed text).
	input.value = "quant";
	fire_(input, "input");
	await settle();
	eq(suggestions(), ["Quantum Physics"], "precondition: one suggestion is shown");
	let prevented = false;
	fire_(suggestBox.children[0], "mousedown", { preventDefault() { prevented = true; } });
	ok(prevented, "mousedown on a suggestion must keep focus in the input (preventDefault)");
	ok(D._tags.some(t => t.tag === "Quantum Physics"), "clicking a suggestion must add that existing tag");
	eq(input.value, "", "the input must be cleared after picking a suggestion");
	await settle();

	// 4. Arrow keys + Enter pick the highlighted tag.
	await settle();
	key(input, "ArrowDown");
	const active = suggestBox.children.find(c => c.classList.contains("active"));
	eq(active?.dataset.tag, "Physics", "ArrowDown must highlight the first tag not yet on the item");
	eq(input.getAttribute("aria-activedescendant"), active?.id, "the highlighted option must be exposed to assistive tech");
	key(input, "ArrowDown");
	eq(suggestBox.children.find(c => c.classList.contains("active"))?.dataset.tag, "physics - atomic", "a second ArrowDown must move the highlight down");
	// Enter with a highlight adds the HIGHLIGHTED tag, and nothing was typed.
	keyIn(input, "Enter");
	ok(D._tags.some(t => t.tag === "physics - atomic"), "Enter with a highlighted suggestion must add that tag");
	ok(!D._tags.some(t => t.tag === ""), "Enter with an empty input must not add an empty tag");
	await settle();

	// 5. Tags already on the item STAY in the list, marked, and are not
	//    pickable. (The list shows every existing tag; it does not shrink as
	//    tags are added.) `brand-new` is in the list too: it became a library
	//    tag the moment it was added, and the always-shown list must say so.
	//    (localeCompare is case-insensitive, so "brand-new" sorts before
	//    "Physics"; that is the dialog's order, not a bug.)
	const ALL = ["brand-new", "Physics", "physics - atomic", "Quantum Physics"];
	eq(suggestions(), ALL, "the list must still show every existing tag, those on the item included");
	const marked = name => suggestBox.children.find(c => c.dataset.tag === name);
	// On the item after steps 2-4: the new tag, the one picked by mouse, and
	// the one picked with the keyboard. `Physics` was only ever highlighted.
	const onItem = ["brand-new", "physics - atomic", "Quantum Physics"];
	for (const name of onItem) {
		const row = marked(name);
		ok(row?.classList.contains("xitags-suggest-on-item"), `a tag on the item must be marked as such (${name})`);
		eq(row?.getAttribute("role"), "option", "...and still be a list row (an option)");
		eq(row?.title, "Already on this item", "...and say so on hover");
		eq((row.listeners.mousedown || []).length, 0, "...and must NOT be a click target: there is nothing to add");
	}
	// The check mark is the row's last child.
	eq(marked("Quantum Physics")?.children.at(-1)?.textContent, "\u2713", "a tag on the item shows a check mark");
	// ...while the one tag NOT on the item is a plain, pickable row.
	const free = marked("Physics");
	ok(!free?.classList.contains("xitags-suggest-on-item"), "a tag not on the item must not be marked");
	eq(free?.title, undefined, "...and has no hover text");
	eq((free?.listeners.mousedown || []).length, 1, "...and is a click target");

	// 5b. Arrow keys skip the marked rows: with `Physics` the only tag not on
	//     the item, both arrows must land on it, never on a marked row.
	for (const k of ["ArrowDown", "ArrowUp"]) {
		key(input, k);
		await settle();
		eq(suggestBox.children.filter(c => c.classList.contains("active")).length, 1, `${k}: exactly one row must be highlighted`);
		eq(suggestBox.children.find(c => c.classList.contains("active"))?.dataset.tag, "Physics",
			`${k} must highlight the one tag not on the item, skipping the marked rows`);
	}
	// ...and a highlighted pickable row does not disturb the marked rows' state.
	eq(marked("Physics")?.getAttribute("aria-selected"), "true", "the highlighted row is announced as selected");
	ok(marked("Quantum Physics")?.classList.contains("xitags-suggest-on-item"),
		"highlighting a row must not un-mark a tag that is on the item");

	// 5c. Removing a tag from the item makes it pickable again, and drops the
	//     mark: the list follows the item's tags.
	D._removeTag("Quantum Physics");
	await settle();
	const back = marked("Quantum Physics");
	ok(!back?.classList.contains("xitags-suggest-on-item"), "a removed tag must lose its on-item mark");
	eq(back?.title, undefined, "...and its hover text");
	eq((back?.listeners.mousedown || []).length, 1, "...and be a click target again");
	eq(back?.children.at(-1)?.textContent, "Quantum Physics", "...with no check mark (its last child is its name)");

	// 5d. ...and adding one marks it. (The redraw in 5c dropped the keyboard
	//     highlight, as every redraw does; walk the list again. Two rows are
	//     pickable now: Physics and the just-removed Quantum Physics.)
	key(input, "ArrowDown");
	await settle();
	eq(suggestBox.children.find(c => c.classList.contains("active"))?.dataset.tag, "Physics",
		"ArrowDown must highlight the first pickable row in list order");
	key(input, "ArrowDown");
	await settle();
	eq(suggestBox.children.find(c => c.classList.contains("active"))?.dataset.tag, "Quantum Physics",
		"a second ArrowDown must reach the next pickable row, past the marked ones between");
	key(input, "ArrowUp");
	await settle();
	keyIn(input, "Enter");
	ok(D._tags.some(t => t.tag === "Physics"), "precondition: Physics is now on the item");
	await settle();
	const now = marked("Physics");
	ok(now?.classList.contains("xitags-suggest-on-item"), "a tag just added must be marked as on the item");
	eq(now?.children.at(-1)?.textContent, "\u2713", "...with a check mark");
	// Quantum Physics was removed in 5c and not re-added: still pickable.
	ok(!marked("Quantum Physics")?.classList.contains("xitags-suggest-on-item"),
		"precondition: Quantum Physics is still the one tag not on the item");

	// 5e. Add the last one too, so EVERY existing tag is on the item. Arrow
	//     keys then have nothing to walk: they must not fall back to a marked
	//     row - and Enter must not act on one.
	D._addTag("Quantum Physics");
	await settle();
	eq(suggestBox.children.filter(c => c.classList.contains("xitags-suggest-on-item")).length, ALL.length,
		"precondition: every existing tag is on the item, and marked");
	for (const k of ["ArrowDown", "ArrowUp"]) {
		key(input, k);
		await settle();
	}
	eq(suggestBox.children.filter(c => c.classList.contains("active")).length, 0,
		"arrow keys must not highlight a tag that is already on the item");
	eq(input.getAttribute("aria-activedescendant"), null, "...so nothing is announced as the active option");
	// ...and Enter then acts on the (empty) input, adding nothing.
	const tagsBeforeEnter = D._tags.length;
	keyIn(input, "Enter");
	await settle();
	eq(D._tags.length, tagsBeforeEnter, "Enter with nothing pickable and nothing typed must add nothing");

	// 6. _scrollRowIntoView: the arrow keys keep the highlighted row in view
	//    by scrolling the LIST - only the list. (scrollIntoView would scroll
	//    the dialog's container too, which scrolls when the window is short;
	//    measured in the layout check, that dragged the whole content.) The
	//    real stand-in nodes have no geometry, so this gives the box and its
	//    rows some, in the terms the helper reads: a row's offsetTop is its
	//    place in the list, the list is 60px tall and scrolls.
	{
		const geo = top => ({ offsetTop: top, offsetHeight: 20 });
		const box = mkNode();
		box.id = "xitags-suggest";
		Object.assign(box, { scrollTop: 0, clientHeight: 60 });
		// The real list node, put back below: the closing tests use it.
		const realBox = byId["xitags-suggest"];
		byId["xitags-suggest"] = box;
		try {
		// A row already in view: nothing moves.
		box.scrollTop = 0;
		D._scrollRowIntoView(geo(20));
		eq(box.scrollTop, 0, "a row already in view must not scroll the list");
		// A row below the visible part (rows 0-60 shown, row at 100): the
		// list scrolls just enough to show its bottom edge.
		D._scrollRowIntoView(geo(100));
		eq(box.scrollTop, 60, "a row below the visible part must scroll the list just enough to show it (100 + 20 - 60)");
		// Now rows 60-120 are shown. A row ABOVE (at 10): back up to its top.
		D._scrollRowIntoView(geo(10));
		eq(box.scrollTop, 10, "a row above the visible part must scroll the list up to its top");
		// ...and a row with no geometry (the plain stand-in) is left alone.
		box.scrollTop = 10;
		D._scrollRowIntoView(mkNode());
		eq(box.scrollTop, 10, "a row with no geometry must not change the list's scroll position");
		} finally {
			byId["xitags-suggest"] = realBox;
		}
		// The container is never touched: the helper does not so much as read
		// it. (It works from the list alone.)
		ok(!String(D._scrollRowIntoView).includes("xitags-container"),
			"_scrollRowIntoView must not touch the container: it scrolls the list only");
	}

	// --- closing (Close button and Escape) ---------------------------------
	// The list is always shown, so there is no dropdown state for Escape to
	// dismiss first: Escape closes the editor, whatever the list shows.

	// a. Escape closes the editor while the list is shown (it always is).
	ok(suggestBox.hidden === false, "precondition: the list is shown");
	eq(keyIn(input, "Escape"), 1, "Escape must close the editor even though the list is shown");
	ok(suggestBox.hidden === false, "...and must not hide the list");

	// b. Escape closes the editor with a note in the list too.
	input.value = "nothing-matches-this";
	fire_(input, "input");
	await settle();
	eq(suggestBox.children[0]?.className, "xitags-suggest-note", "precondition: the list shows the no-match note");
	eq(keyIn(input, "Escape"), 1, "Escape must close the editor when the list shows a note");
	input.value = "";
	fire_(input, "input");
	await settle();

	// c. Enter never closes the editor.
	eq(keyIn(input, "Enter"), 0, "Enter must not close the editor");

	// d. The Close button closes it.
	eq(closes(() => fire_(byId["xitags-close-button"], "click")), 1, "the Close button must close the editor");

	// e. A palette that is open absorbs Escape rather than closing the editor.
	byId["xitags-palette"] = mkNode();
	eq(keyIn(input, "Escape"), 0, "Escape must not close the editor while a color palette is open");
	// ...and once it is gone, Escape closes again.
	delete byId["xitags-palette"];
	eq(keyIn(input, "Escape"), 1, "Escape must close the editor again once the palette is gone");

	// h. The color palette, opened the way a user opens it: by clicking a tag's
	//    swatch. This path had no test, which is how the palette came to be
	//    inserted inside the tag row, a 24px chip in the scrolling list: the
	//    list cut the palette off at the row's bottom edge.
	//
	//    The sandbox has no layout, so the geometry is supplied. The window is
	//    630x526 (the size Firefox had persisted for the editor). The palette
	//    measures 325x36 on one line (9 tiles, the gaps and "No color"; see
	//    .xitags-palette* in xitags.css). It only wraps onto two lines, 64px
	//    tall, when the window is narrower than that (checked last).
	layOut(630, 526, 526, 300);
	const PALETTE_W = 325, PALETTE_H = 36;
	// The size the palette is measured at. A test changes this to model a
	// palette that wraps in a narrow window.
	const paletteSize = { w: PALETTE_W, h: PALETTE_H };
	const baseCreate = dlgDocument.createElement;
	dlgDocument.createElement = tag => {
		const n = baseCreate(tag);
		// The dialog measures the palette to place it, so the palette alone is
		// given a size; it has no class until the dialog assigns it, so watch for that.
		let cls = n.className;
		Object.defineProperty(n, "className", {
			get() { return cls; },
			set(v) { cls = v; if (v === "xitags-palette") { n.width = paletteSize.w; n.height = paletteSize.h; } },
		});
		return n;
	};

	// Open a palette from a swatch at (left, top) - a 14px swatch like the
	// stylesheet's - and return where the dialog placed it.
	const openPaletteAt = (left, top) => {
		D._closePalette();
		D._render();
		const row = byId["xitags-tag-list"].children[0];
		const sw = row.children[0];
		Object.assign(sw, { isConnected: true, left, top, width: 14, height: 14 });
		// A click event, as the browser delivers one: the swatch's handler
		// stops it from reaching the row and reads the target as its anchor.
		const click = { type: "click", target: sw, currentTarget: sw, stopPropagation() {}, preventDefault() {} };
		for (const fn of sw.listeners.click || []) fn(click);
		// Ask the document, as the dialog does: the palette is a created element,
		// not part of the static `byId` map.
		const p = dlgDocument.getElementById("xitags-palette");
		return { p, row, sw, left: p?.style.left, top: p?.style.top };
	};

	// Where it goes, and what it must never be inside of.
	{
		const { p, row, sw, left, top } = openPaletteAt(120, 100);
		ok(!!p, "clicking a swatch must open the color palette");
		eq(p?.childElementCount, 10, "the palette must hold the 9 colors and a \"No color\" button");
		ok(!(row.children || []).includes(p), "the palette must NOT be inserted into the tag row (the row is 24px tall and would clip it)");
		ok((byId["xitags-container"].children || []).includes(p), "the palette must be attached to the dialog container, outside the scrolling list");
		// Below the swatch: its bottom edge is at 100 + 14, then a 4px gap.
		eq(top, "118px", "the palette must open 4px below the swatch");
		eq(left, "120px", "the palette must line up with the swatch's left edge");
		// ...and it says so: the placement writes every number it used to the
		// debug output, so a palette in the wrong place can be explained from
		// the log rather than guessed at. This is the last log line written.
		const placed = debugLines.filter(l => l.includes("palette placed:")).pop();
		ok(!!placed, "placing the palette must write a 'palette placed:' line to the debug output");
		ok(/window 630x526/.test(placed), "the placement log must state the window size the maths used");
		ok(/swatch top=100 bottom=114 left=120/.test(placed), "the placement log must state the swatch's position");
		ok(/below the swatch/.test(placed), "the placement log must name where it put the palette (here: below the swatch)");
	}

	// Near the bottom of the window there is no room below (at top 500 the
	// swatch's bottom is 514, and 514 + 4 + 36 = 554 > 518): it flips above.
	{
		const { top } = openPaletteAt(120, 500);
		// Above the swatch: its top edge (500) minus a 4px gap minus the palette's height.
		eq(top, "460px", "a palette that would run off the bottom must open above the swatch instead");
	}

	// Near the right edge it shifts left to stay inside the window.
	{
		const { left } = openPaletteAt(500, 100);
		// As far right as fits: 630 - 325 - 8.
		eq(left, "297px", "a palette that would run off the right must shift left to fit");
	}

	// Never past the window's edges, even for a swatch that is partly off-screen.
	{
		const { left } = openPaletteAt(-50, 100);
		eq(left, "8px", "the palette must keep an 8px margin from the window's left edge");
	}

	// In a window narrower than the palette's one line, the palette wraps onto
	// two lines: 64px tall, and no wider than the window. It must still open
	// wholly inside the window.
	{
		// A 300px window, and a palette wrapped to the viewport's width: 64px
		// tall and 284px wide (the window less an 8px margin each side).
		layOut(300, 526, 526, 300);
		const wide = { w: PALETTE_W, h: PALETTE_H };
		paletteSize.w = 284; paletteSize.h = 64;
		const { top, left, p } = openPaletteAt(120, 100);
		ok(!!p, "the palette must open in a narrow window too");
		eq(top, "118px", "in a narrow window the palette must still open below the swatch when there is room");
		// Swatch at 120, palette 284 wide: 120 + 284 would run past the right
		// edge, so it shifts left to 300 - 284 - 8.
		eq(left, "8px", "a wrapped palette must shift left to fit the narrow window");
		paletteSize.w = wide.w; paletteSize.h = wide.h;
		layOut(630, 526, 526, 300);
	}

	// While it is open, the palette follows its swatch when the list scrolls
	// or the window resizes (otherwise it floats where the swatch used to be).
	{
		const { p, sw } = openPaletteAt(120, 100);
		eq((winListeners.resize || []).length, 2, "an open palette must add a resize listener to follow its swatch");
		sw.top = 60; // the list scrolled the row up by 40px
		for (const fn of byId["xitags-tag-list"].listeners.scroll || []) fn({ type: "scroll" });
		eq(p.style.top, "78px", "the palette must follow its swatch when the list scrolls");
		D._closePalette();
		ok(!byId["xitags-palette"], "closing must remove the palette");
		eq((winListeners.resize || []).length, 1, "closing the palette must remove its resize listener (only the layout logger's remains)");
		eq((byId["xitags-tag-list"].listeners.scroll || []).length, 0, "closing the palette must remove its scroll listener");
	}
	// ...and when the CONTAINER scrolls. The container scrolls when the window
	// is too short for everything (the existing-tag list is always shown, and
	// at the minimum size it does not all fit), which it never used to. That
	// moves the swatch just as the list's own scrolling does, so the palette
	// must follow it there too - or it would float where the swatch used to
	// be, over whatever scrolled under it.
	{
		const { p, sw } = openPaletteAt(120, 100);
		eq((byId["xitags-container"].listeners.scroll || []).length, 1,
			"an open palette must listen for the container's scroll as well as the tag list's");
		sw.top = 80; // the content scrolled up by 20px
		for (const fn of byId["xitags-container"].listeners.scroll || []) fn({ type: "scroll" });
		eq(p.style.top, "98px", "the palette must follow its swatch when the container scrolls");
		D._closePalette();
		eq((byId["xitags-container"].listeners.scroll || []).length, 0,
			"closing the palette must remove its container scroll listener");
	}
	dlgDocument.createElement = baseCreate;

	// f. Leaving the input changes NOTHING. The list used to close on blur;
	//    now that would throw away a filter the user typed the moment they
	//    clicked, say, a color swatch. There must be no blur handler at all.
	eq((input.listeners.blur || []).length, 0, "the input must have no blur handler: the list does not depend on focus");
	eq((input.listeners.focus || []).length, 0, "...nor a focus handler: the list is shown whether or not the input is focused");
	input.value = "phys";
	fire_(input, "input");
	await settle();
	fire_(input, "blur");
	fire_(input, "focus");
	await new Promise(r => setTimeout(r, 200)); // longer than the old 150ms close delay
	ok(suggestBox.hidden === false, "leaving the input must not hide the list");
	eq(suggestions(), ["Physics", "physics - atomic", "Quantum Physics"],
		"...nor throw away the filter: what was typed still narrows the list");
	input.value = "";
	fire_(input, "input");
	await settle();

	// h. REGRESSION: saves are serialized. _save() is async and its callers do
	//    not await it, so two quick adds used to start two saveTx() calls on the
	//    same item at once (Zotero does not queue those). Measure how many are
	//    in flight at the same time while the save is slow.
	{
		let inFlight = 0;
		let peak = 0;
		const setCallsA = [];
		dlgItem.setTags = tags => setCallsA.push(tags.map(t => t.tag));
		dlgItem.saveTx = async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise(r => setTimeout(r, 30));
			inFlight--;
		};
		const n = D._tags.length;
		D._addTag("xitags-serialize-1");
		D._addTag("xitags-serialize-2");
		// Both adds are REQUESTED at once, but the item must not be saved
		// twice concurrently.
		await new Promise(r => setTimeout(r, 150));
		eq(peak, 1, "rapid tag changes must not save the same item concurrently");
		eq(D._tags.length, n + 2, "both tags must still be added");
		eq(setCallsA.at(-1).includes("xitags-serialize-1") && setCallsA.at(-1).includes("xitags-serialize-2"), true,
			"the last save must contain both tags");
	}

	// i. REGRESSION: a queued save only ever touches the item it was made for.
	//    _save() used to resolve the item when the save RUNS, not when it is
	//    queued, so a save still pending when the editor is reopened for
	//    another item wrote the first item's tag onto the second item.
	{
		const setCallsA = [];
		let slow = true;
		dlgItem.setTags = tags => setCallsA.push(tags.map(t => t.tag));
		// Item A's save is still in flight when the editor is reopened.
		dlgItem.saveTx = async () => {
			if (slow) {
				await new Promise(r => setTimeout(r, 60));
			}
		};
		const setCallsB = [];
		const itemB = {
			libraryID: 1,
			itemTypeID: 1,
			getTags: () => [],
			getDisplayTitle: () => "Another title",
			setTags: tags => setCallsB.push(tags.map(t => t.tag)),
			saveTx: async () => {},
		};
		D._addTag("xitags-only-on-A");
		// Reopen the editor for item B while A's save is still queued.
		D.onUnload();
		// Hidden again, so reopening must reveal the list by itself (see above).
		byId["xitags-suggest"].hidden = true;
		dlgWindow.arguments = [{ item: itemB, suggestExistingTags: true, changed: false }];
		D.onLoad();
		await settle();
		ok(byId["xitags-suggest"].hidden === false, "reopening the editor must show the list of existing tags again");
		D._addTag("xitags-only-on-B");
		await new Promise(r => setTimeout(r, 200));
		slow = false;
		const onA = setCallsA.flat();
		const onB = setCallsB.flat();
		eq(onA.includes("xitags-only-on-A"), true, "item A must get its own tag");
		eq(onB.includes("xitags-only-on-B"), true, "item B must get its own tag");
		eq(onB.includes("xitags-only-on-A"), false, "a tag for item A must never be written to item B");
		eq(onA.includes("xitags-only-on-B"), false, "a tag for item B must never be written to item A");
	}

	// j. Adding a tag keeps the keyboard in the input. The usual reason to add
	//    one tag is to add another, so adding a tag must never move the focus
	//    out of the "Add a tag" input. Clicking the Add button used to leave
	//    the focus on the button, so the next tag typed went nowhere.
	{
		const input = byId["xitags-add-input"];
		const addButton = byId["xitags-add-button"];
		// A complete item of this test's own: earlier tests replace methods on
		// the shared stub, so their leftovers must not leak into this one.
		const focusItem = {
			libraryID: 1,
			itemTypeID: 1,
			id: 77,
			_tags: [],
			getTags() { return this._tags.map(tag => ({ tag, type: 0 })); },
			getDisplayTitle: () => "Focus test",
			setTags(tags) { this._tags = tags.map(t => t.tag); },
			saveTx: async () => {},
		};
		dlgWindow.arguments = [{ item: focusItem, suggestExistingTags: true, changed: false }];
		D.onLoad();
		await settle();

		let b = input.focusCount;
		input.value = "focus-via-button";
		// A click event as the browser delivers one to a handler that may
		// cancel it.
		fire_(addButton, "click", { type: "click", preventDefault() {}, stopPropagation() {} });
		eq(D._tags.some(t => t.tag === "focus-via-button"), true, "precondition: the Add button adds the tag");
		eq(input.focusCount, b + 1, "clicking Add must put the focus back in the input");
		eq(input.value, "", "and the input is cleared, ready for the next tag");

		b = input.focusCount;
		input.value = "focus-via-enter";
		key(input, "Enter");
		eq(D._tags.some(t => t.tag === "focus-via-enter"), true, "precondition: Enter adds the tag");
		eq(input.focusCount, b + 1, "adding with Enter must leave the focus in the input");

		// A duplicate: nothing is added, the input is cleared for the next
		// name, and the focus is there to type it.
		const n = D._tags.length;
		b = input.focusCount;
		input.value = "focus-via-button";
		fire_(addButton, "click", { type: "click", preventDefault() {}, stopPropagation() {} });
		eq(D._tags.length, n, "a duplicate must not be added");
		eq(input.value, "", "a duplicate must still clear the input");
		eq(input.focusCount, b + 1, "a duplicate must still leave the focus in the input");

		// Picking an existing LIBRARY tag from the dropdown with the mouse. The
		// dropdown offers tags that exist in the library (not the item's own).
		input.value = "phys";
		fire_(input, "input");
		await settle();
		const box = byId["xitags-suggest"];
		const pick = (box.children || []).find(c => (c.dataset.tag || "") === "Physics");
		ok(!!pick, "precondition: the dropdown offers the library tag \"Physics\"");
		b = input.focusCount;
		if (pick) {
			const md = { type: "mousedown", preventDefault() {}, stopPropagation() {} };
			for (const fn of pick.listeners.mousedown || []) fn(md);
		}
		eq(D._tags.some(t => t.tag === "Physics"), true, "precondition: picking the suggestion adds the tag");
		eq(input.focusCount, b + 1, "picking a suggestion with the mouse must keep the focus in the input");
	}

	// j. The `suggestExistingTags` preference OFF. The list of existing tags
	//    is otherwise always shown; this is the one case it is not. The user
	//    asked for no suggestions, so the whole section goes - the heading
	//    too, not a heading over an empty box - and nothing else changes:
	//    tags can still be typed and added.
	{
		D.onUnload();
		// The heading, findable by its class the way the dialog looks for it.
		const title = mkNode();
		title.classList.add("xitags-section-title-suggest");
		const baseQuery = dlgDocument.querySelector;
		dlgDocument.querySelector = sel => (sel === ".xitags-section-title-suggest" ? title : baseQuery(sel));
		dlgWindow.arguments = [{ item: dlgItem, suggestExistingTags: false, changed: false }];
		// Hidden by a previous pass, so the dialog must decide for itself.
		byId["xitags-suggest"].hidden = false;
		title.hidden = false;
		try {
			D.onLoad();
			await settle();
			ok(byId["xitags-suggest"].hidden, "with the preference off, the list of existing tags must be hidden");
			ok(title.hidden, "...and its \"Available tags\" heading with it (no heading over an empty box)");
			eq(byId["xitags-suggest"].childElementCount, 0, "...and nothing is drawn into it");
			eq(input.getAttribute("aria-expanded"), "false", "...and the list is not announced");
			// Typing a new tag still works.
			input.value = "typed-with-preference-off";
			fire_(input, "input");
			await settle();
			keyIn(input, "Enter");
			ok(D._tags.some(t => t.tag === "typed-with-preference-off"),
				"with the preference off, a typed tag can still be added");
			ok(byId["xitags-suggest"].hidden, "...and the list stays hidden after adding");
			// ...and a stale keyboard highlight can't have been left behind.
			eq(input.getAttribute("aria-activedescendant"), null, "...and nothing is announced as the active option");

			// ...and back ON: the section is shown again by the next draw. (A
			// dialog that had hidden it once must not keep it hidden: start
			// from the hidden state and let the dialog reveal it.)
			dlgWindow.arguments = [{ item: dlgItem, suggestExistingTags: true, changed: false }];
			D.onLoad();
			await settle();
			ok(!byId["xitags-suggest"].hidden, "with the preference back on, the list must be shown again");
			ok(!title.hidden, "...and its heading with it");
			eq(input.getAttribute("aria-expanded"), "true", "...and announced again");
		}
		finally {
			dlgDocument.querySelector = baseQuery;
		}
	}

	D.onUnload();
}

// ===========================================================================
// 5. Teardown
// ===========================================================================
console.log("7. teardown");
await call("onMainWindowUnload", { window: win }, 10);
eq(thrown, [], "onMainWindowUnload() must not throw");
eq((listeners.click || []).length, 0, "window unload must remove the click listener");
eq(stylesheetLink, null, "window unload must remove the stylesheet");

await call("shutdown", params, 4);
eq(thrown, [], "shutdown() must not throw");
eq(typeof Zotero.XiTags, "undefined", "shutdown must clear Zotero.XiTags");
eq(registered.columns.length, 0, "shutdown must unregister the column");
eq(registered.chrome.length, 0, "shutdown must deregister chrome");

eq(loggedErrors, [], "plugin must not report any error through Zotero.logError");

// ===========================================================================
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
