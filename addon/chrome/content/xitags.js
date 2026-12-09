/**
 * XiTags - colored tag chips in an items-list column, with a click-to-edit modal.
 *
 * Loaded into the bootstrap sandbox by bootstrap.js. Everything hangs off
 * Zotero.XiTags so bootstrap.js can reach it after this script returns.
 *
 * APIs verified against Zotero 10.0.8 source (the user's installed build):
 *  - chrome/content/zotero/xpcom/pluginAPI/itemTreeManager.js  (registerColumn)
 *  - chrome/content/zotero/xpcom/pluginAPI/pluginAPIBase.mjs   (option validation)
 *  - chrome/content/zotero/components/virtualized-table.js    (.cell.clickable, columns, renderCell)
 *  - chrome/content/zotero/itemTree.js                         (_getColumns, _renderCell, _getRowData)
 *  - chrome/content/zotero/itemTreeRow.js                      (row.renderCell, getField -> custom data)
 *  - chrome/content/zotero-platform/win/zotero.css             (.cell / .cell.clickable styles)
 *  - chrome/content/zotero/xpcom/data/item.js                  (getTags)
 *  - chrome/content/zotero/xpcom/data/tags.js                  (getColors, setColor, compareTagsOrder)
 *
 * Note: Zotero's own Item#getItemsListTags() is NOT used here. It returns only
 * colored/emoji tags (it filters the rest out), which suits the title column's
 * swatches but not this column, where every tag is shown.
 */

/* global Zotero, ZoteroPane, Services, ChromeUtils */

(function () {
	"use strict";

	if (Zotero.XiTags) {
		return;
	}

	const PLUGIN_ID = "xitags@xixi.dev";
	const COLUMN_KEY = "tags";

	const PREFS = {
		autoShowColumn: "extensions.zotero.xitags.autoShowColumn",
		columnShownOnce: "extensions.zotero.xitags.columnShownOnce",
		maxChips: "extensions.zotero.xitags.maxChips",
		columnWidth: "extensions.zotero.xitags.columnWidth",
		suggestExistingTags: "extensions.zotero.xitags.suggestExistingTags",
	};

	/**
	 * Never throws. Zotero.debug is absent in the test sandbox's Zotero
	 * stand-in, and a logging problem must not be able to break the caller
	 * (the same contract as `log` in tagsDialog.js).
	 */
	function log(...args) {
		try {
			Zotero.debug("[XiTags] " + args.map(String).join(" "));
		}
		catch (e) {
			// Nothing to log to; carry on.
		}
	}

	function pref(key) {
		return Zotero.Prefs.get(key, true);
	}

	function prefInt(key, fallback) {
		const v = parseInt(Zotero.Prefs.get(key, true), 10);
		return Number.isFinite(v) ? v : fallback;
	}

	/**
	 * Can this row object carry tags? Rows in the item tree may wrap a
	 * Collection, a Search, a Library header or a spacer - none of which have
	 * getTags().
	 */
	function isTaggable(ref) {
		return !!ref && typeof ref.getTags === "function" && typeof ref.libraryID === "number";
	}

	/**
	 * This item's tags merged with library tag colors, in Zotero's display order
	 * (colored tags first in color order, then the rest alphabetically).
	 * @param {Zotero.Item} item
	 * @returns {Array<{tag: string, type: number, color: string|null}>}
	 */
	function getItemTags(item) {
		if (!isTaggable(item)) {
			return [];
		}
		let tags;
		try {
			tags = item.getTags();
		}
		catch (e) {
			// Item data not fully loaded yet - render nothing rather than throw.
			return [];
		}
		const colors = Zotero.Tags.getColors(item.libraryID);
		tags.sort((a, b) => Zotero.Tags.compareTagsOrder(item.libraryID, a.tag, b.tag));
		return tags.map(t => ({
			tag: t.tag,
			type: t.type || 0,
			color: colors.get(t.tag)?.color || null,
		}));
	}

	const XiTags = {
		PLUGIN_ID,
		COLUMN_KEY,
		PREFS,

		// The namespaced dataKey returned by registerColumn(), e.g.
		// "xitags\@xixi\.dev-tags". Only known after registration.
		registeredDataKey: null,

		// window -> per-window state (currently just the click listener)
		_windowState: new Map(),

		hooks: {},

		log,
		pref,
		prefInt,
		isTaggable,
		getItemTags,

		// ---------------------------------------------------------------------
		// Column
		// ---------------------------------------------------------------------

		/**
		 * Plain-text cell data. Used for sorting and as the accessible label.
		 * Must never throw - the item tree calls it for every visible row.
		 *
		 * `dataKey` is the namespaced key returned by registerColumn(); it is
		 * not needed here because this plugin registers exactly one column.
		 */
		dataProvider(item, _dataKey) {
			try {
				if (!isTaggable(item)) {
					return "";
				}
				return item.getTags().map(t => t.tag).join(", ");
			}
			catch (e) {
				return "";
			}
		},

		/**
		 * Perceived luminance of a hex color, to pick a readable text color.
		 * @param {string} hex - e.g. "#FF6666"
		 * @returns {number} 0 (dark) .. 1 (light)
		 */
		luminance(hex) {
			const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
			if (!m) {
				return 1;
			}
			const n = parseInt(m[1], 16);
			const r = (n >> 16) & 0xff;
			const g = (n >> 8) & 0xff;
			const b = n & 0xff;
			return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
		},

		/**
		 * Text color for a tag color: dark on light backgrounds, white on dark.
		 * 0.488 is the crossover where #1a1a1a and #ffffff give equal contrast,
		 * computed for Zotero's tag palette - so this always picks the more
		 * readable of the two.
		 *
		 * The ONE definition of this rule. The column chips (makeChip) and the
		 * editor (tagsDialog.js) both call it, so they can never drift apart.
		 * @param {string|null} color
		 * @returns {string} a CSS color
		 */
		textColorFor(color) {
			return XiTags.luminance(color) > 0.488 ? "#1a1a1a" : "#ffffff";
		},

		/**
		 * Build one <span class="xitags-chip"> for a tag.
		 * @param {Document} doc
		 * @param {{tag: string, color: string|null}} t
		 * @param {string} [extraClass]
		 */
		makeChip(doc, t, extraClass) {
			const chip = doc.createElement("span");
			chip.className = "xitags-chip" + (extraClass ? " " + extraClass : "");
			const text = doc.createElement("span");
			text.className = "xitags-chip-text";
			text.textContent = t.tag;
			if (t.color) {
				chip.classList.add("xitags-chip-colored");
				chip.style.setProperty("--xitags-bg", t.color);
				chip.dataset.color = t.color;
				chip.style.setProperty("--xitags-fg", XiTags.textColorFor(t.color));
			}
			else {
				chip.classList.add("xitags-chip-plain");
			}
			chip.appendChild(text);
			return chip;
		},

		/**
		 * Custom cell renderer required by registerColumn({ renderCell }).
		 * Signature: (index, data, column, isFirstColumn, doc) -> Element
		 *
		 * Do NOT rely on `this`. Zotero's item tree does apply the function with the
		 * tree as `this` (`column.renderCell.apply(this, ...)` in itemTree.js), but
		 * that `column.renderCell` is not our function: ItemTreeManager wraps every
		 * plugin function in PluginAPIBase as `(...args) => val(...args)`, which
		 * drops the receiver. In this file's strict mode `this` is therefore
		 * `undefined`, and touching `this.getRow` throws a TypeError.
		 * The row is resolved from the document's window instead, and the same
		 * `doc` Zotero passes in is the authoritative link to that window.
		 *
		 * @see ItemTreeColumnRenderCell in itemTreeManager.js
		 * @see PluginAPIBase#_validateObject in pluginAPIBase.mjs
		 */
		renderCell(index, _data, column, _isFirstColumn, doc) {
			const cell = doc.createElement("span");
			// `clickable` makes virtualized-table stop mousedown/mouseup propagation
			// for this cell, so clicking it does not change the row selection
			// (`_captureMouseUpDown` in virtualized-table.js). Zotero's stylesheet
			// also styles `.cell.clickable` as a centred icon button; xitags.css
			// overrides that for this column only.
			cell.className = `cell ${column.className} xitags-cell clickable`;

			// Marks the cell so the click handler can recognise our column without
			// depending on the escaped, namespaced dataKey being a queryable class.
			cell.setAttribute("data-xitags-cell", "true");
			cell.dataset.rowIndex = String(index);

			// Resolve the row's item ONCE. Never throws: on any failure the cell
			// just renders empty (a throwing renderCell makes Zotero drop back to
			// a plain text cell for the whole column).
			const item = XiTags.getItemAtRowIndexSafely(doc, index);
			const tags = getItemTags(item);

			if (tags.length) {
				const maxChips = Math.max(1, prefInt(PREFS.maxChips, 5));
				const visible = tags.slice(0, maxChips);
				const hidden = tags.length - visible.length;

				const frag = doc.createDocumentFragment();
				for (const t of visible) {
					frag.appendChild(XiTags.makeChip(doc, t));
				}
				cell.appendChild(frag);

				if (hidden > 0) {
					cell.appendChild(XiTags.makeChip(doc, { tag: `+${hidden}`, color: null }, "xitags-chip-more"));
				}

				// Tooltip and accessibility: announce the full tag list even
				// when the visible chips are truncated.
				const names = tags.map(t => t.tag);
				cell.title = names.join(", ");
				cell.setAttribute("aria-label", names.join(", "));
			}
			else {
				cell.classList.add("xitags-cell-empty");
				// An UNTAGGED ITEM is still editable: clicking its cell opens the
				// tag editor. The cell is deliberately left BLANK (no "Add tag"
				// text); `-add` only gives it the pointer cursor. Rows that are
				// not items at all (collections, searches, spacers) have nothing
				// to edit and stay inert.
				if (item) {
					cell.classList.add("xitags-cell-add");
					// An empty filler, so the cell always has a child to receive
					// the click. It draws nothing: the stylesheet sizes it to
					// the cell and hides any overflow.
					const filler = doc.createElement("span");
					filler.className = "xitags-cell-filler";
					cell.appendChild(filler);
				}
			}
			return cell;
		},

		registerColumn() {
			if (XiTags.registeredDataKey) {
				return XiTags.registeredDataKey;
			}
			if (!Zotero.ItemTreeManager) {
				log("ItemTreeManager unavailable - Zotero 7+ required");
				return null;
			}

			// `width` is declared "string" in ItemTreeManager's option types and the
			// validator does a strict typeof check - a number is rejected outright.
			const width = String(Math.max(80, prefInt(PREFS.columnWidth, 220)));

			const key = Zotero.ItemTreeManager.registerColumn({
				dataKey: COLUMN_KEY,
				label: "Tags",
				pluginID: PLUGIN_ID,
				enabledTreeIDs: ["main"],
				flex: 0,
				width: width,
				minWidth: 80,
				staticWidth: true,
				showInColumnPicker: true,
				zoteroPersist: ["width", "hidden", "sortDirection"],
				dataProvider: XiTags.dataProvider,
				renderCell: XiTags.renderCell,
			});

			if (!key) {
				log("registerColumn failed");
				return null;
			}
			XiTags.registeredDataKey = key;
			log("column registered as", key);
			return key;
		},

		unregisterColumn() {
			if (XiTags.registeredDataKey && Zotero.ItemTreeManager) {
				Zotero.ItemTreeManager.unregisterColumn(XiTags.registeredDataKey);
			}
			XiTags.registeredDataKey = null;
		},

		/**
		 * Make sure the column is visible the first time the plugin runs.
		 *
		 * Zotero shows a custom column by default as long as it has no stored
		 * `hidden` setting (ItemTree#_getColumns). A stored `hidden: true` means
		 * it was turned off in the column picker, which we must respect - so we
		 * only ever override that once, on the very first run.
		 *
		 * `columnShownOnce` must be set on the first run WHETHER OR NOT
		 * anything had to be forced. It used to be set only when the column
		 * was force-shown, so on a fresh install - where the column is visible
		 * by default and nothing is forced - it stayed false. The user then
		 * hid the column in the column picker, and the next start saw "hidden,
		 * never shown once" and switched it back on (once). Marking the first
		 * run as spent either way is what makes the user's first choice stick.
		 */
		async showColumnOnce(win) {
			try {
				const key = XiTags.registeredDataKey;
				if (!key || !pref(PREFS.autoShowColumn)) {
					return;
				}
				const itemsView = await XiTags.waitForItemsView(win);
				if (!itemsView) {
					return;
				}

				const columnPrefs = itemsView._getColumnPrefs ? itemsView._getColumnPrefs() : null;
				const isHidden = !!(columnPrefs && columnPrefs[key] && columnPrefs[key].hidden);

				// Already visible by default: nothing to force. The first run
				// still counts as spent, so that a column the user hides
				// LATER is never switched back on.
				if (!isHidden) {
					Zotero.Prefs.set(PREFS.columnShownOnce, true, true);
					return;
				}
				// Hidden, but only force-show it once. After that the user's
				// choice in the column picker is final.
				if (pref(PREFS.columnShownOnce)) {
					return;
				}
				Zotero.Prefs.set(PREFS.columnShownOnce, true, true);

				const columns = itemsView._getColumns ? itemsView._getColumns() : null;
				const col = columns && columns.find(c => c.dataKey === key);
				if (col) {
					col.hidden = false;
				}
				await itemsView.tree._resetColumns();
				log("column shown");
			}
			catch (e) {
				log("showColumnOnce failed", e);
			}
		},

		/**
		 * Resolve once the window's item tree is ready to have its columns touched.
		 * @returns {Promise<object|null>}
		 */
		async waitForItemsView(win) {
			for (let i = 0; i < 60; i++) {
				const itemsView = win.ZoteroPane && win.ZoteroPane.itemsView;
				if (itemsView && itemsView.tree) {
					return itemsView;
				}
				await Zotero.Promise.delay(100);
			}
			return null;
		},

		// ---------------------------------------------------------------------
		// Click -> modal
		// ---------------------------------------------------------------------

		/**
		 * The taggable object shown at a row index, for renderCell().
		 * Never throws: returns null instead, and the cell then renders empty.
		 * @param {Document} doc - the item tree's document, as passed to renderCell
		 * @param {number} index - row index in that window's item tree
		 * @returns {Zotero.Item|null}
		 */
		getItemAtRowIndexSafely(doc, index) {
			try {
				const win = doc && doc.defaultView ? doc.defaultView : null;
				return XiTags.getItemAtRowIndex(win, index);
			}
			catch (e) {
				// Use logError (not just Zotero.debug) so this is visible in
				// Tools -> Developer -> Error Console.
				Zotero.logError(e);
				return null;
			}
		},

		/**
		 * Resolve a row index to the taggable object it shows, or null.
		 * Rows can be collections, searches, library headers or spacers.
		 * @param {Window} win - the main window whose item tree holds the row
		 */
		getItemAtRowIndex(win, index) {
			const itemsView = win.ZoteroPane && win.ZoteroPane.itemsView;
			if (!itemsView) {
				return null;
			}
			let row = null;
			try {
				row = itemsView.getRow ? itemsView.getRow(index) : null;
			}
			catch (e) {
				row = null;
			}
			const ref = row && row.ref;
			return isTaggable(ref) ? ref : null;
		},

		onCellClick(event, win) {
			// Only a primary (left) click opens the modal.
			if (event.button !== 0) {
				return;
			}
			// `target` is usually an Element, but can be a text node, or a node
			// inside inline SVG (an icon's <path>), neither of which has
			// .closest(). Such a click cannot be on one of our cells.
			const target = event.target;
			if (!target || typeof target.closest !== "function") {
				return;
			}
			const cell = target.closest("[data-xitags-cell]");
			if (!cell) {
				return;
			}
			// Do not let the click fall through to row selection / item activation.
			event.stopPropagation();
			event.preventDefault();

			const index = parseInt(cell.dataset.rowIndex, 10);
			if (!Number.isFinite(index)) {
				return;
			}
			const item = XiTags.getItemAtRowIndex(win, index);
			if (!item) {
				log("no taggable item at row", index);
				return;
			}
			XiTags.openTagDialog(win, item);
		},

		/**
		 * Open the modal tag editor for one item.
		 * @param {Window} win - a main Zotero window (used as the dialog parent)
		 * @param {Zotero.Item} item
		 * @returns {{changed: boolean}} the dialog's I/O object
		 */
		openTagDialog(win, item) {
			const io = {
				item,
				itemID: item.id,
				suggestExistingTags: !!pref(PREFS.suggestExistingTags),
				// Set by the dialog if it modifies the item or a tag color.
				changed: false,
			};
			try {
				// `modal` blocks the parent window until the dialog closes, which is
				// what users expect from a tag editor.
				//
				// `resizable` lets the user drag the edges and shows the resize grip.
				//
				// The window NAME must be stable (not per item): Firefox keys a
				// window's persisted size/position by its document + name, so a name
				// that changed with the item would give every item its own size.
				// `modal` also guarantees only one editor is open at a time, so a
				// shared name cannot make two editors collide.
				win.openDialog(
					"chrome://xitags/content/tagsDialog.xhtml",
					"xitags-tag-dialog",
					"chrome,modal,centerscreen,resizable",
					io,
				);
			}
			catch (e) {
				log("openTagDialog failed", e);
				Zotero.alert(win, "XiTags", "Could not open the tag editor: " + e);
			}
			// Repaint the row. Zotero's own item/item-tag notifications normally
			// handle this; a direct invalidate also covers tag-color-only changes.
			if (io.changed) {
				XiTags.refreshItemsView(win, [item.id]);
			}
			return io;
		},

		// ---------------------------------------------------------------------
		// Window lifecycle
		// ---------------------------------------------------------------------

		_loadStyleSheet(win) {
			const doc = win.document;
			if (doc.getElementById("xitags-stylesheet")) {
				return;
			}
			const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
			link.id = "xitags-stylesheet";
			link.rel = "stylesheet";
			// bootstrap.js maps the "content" package to chrome/content/, so
			// chrome://xitags/content/<file> is addon/chrome/content/<file>.
			link.href = "chrome://xitags/content/xitags.css";
			doc.documentElement.appendChild(link);
		},

		_removeStyleSheet(win) {
			win.document.getElementById("xitags-stylesheet")?.remove();
		},

		/**
		 * Bind per-window: a capturing click listener on the document.
		 *
		 * No tag notifier is needed here. Zotero's own item tree already listens
		 * to `item` / `item-tag` / `redraw` notifications and invalidates the
		 * affected rows itself (ItemTree#notify), so our cells are redrawn
		 * automatically when tags change.
		 */
		bindWindow(win) {
			if (XiTags._windowState.has(win)) {
				return;
			}
			XiTags._loadStyleSheet(win);

			const onClick = event => XiTags.onCellClick(event, win);
			// Capture phase on the document so we see the click before the row's own
			// handlers and before any focus/selection side effects settle.
			win.document.addEventListener("click", onClick, true);

			XiTags._windowState.set(win, { onClick });
			log("bound window");
		},

		/**
		 * Ask Zotero to repaint specific rows (or the whole list).
		 */
		refreshItemsView(win, itemIDs) {
			try {
				const itemsView = win.ZoteroPane && win.ZoteroPane.itemsView;
				if (!itemsView || !itemsView.tree) {
					return;
				}
				if (Array.isArray(itemIDs) && itemIDs.length) {
					for (const id of itemIDs) {
						const row = itemsView._rowMap && itemsView._rowMap[id];
						if (row !== undefined) {
							itemsView.tree.invalidateRow(row);
						}
					}
				}
				else {
					itemsView.tree.invalidate();
				}
			}
			catch (e) {
				log("refreshItemsView failed", e);
			}
		},

		unbindWindow(win) {
			const state = XiTags._windowState.get(win);
			if (!state) {
				return;
			}
			win.document.removeEventListener("click", state.onClick, true);
			XiTags._removeStyleSheet(win);
			XiTags._windowState.delete(win);
			log("unbound window");
		},
	};

	XiTags.hooks.onStartup = async function () {
		log("startup");
		XiTags.registerColumn();

		// The main window may already be open (e.g. plugin enabled at runtime),
		// in which case onMainWindowLoad will not fire again - bind it now.
		//
		// Bind EVERY window before awaiting anything: showColumnOnce() polls for
		// the item tree (up to ~6s per window), and awaiting it inside the loop
		// would leave every later window unbound - with no column click handler
		// and no stylesheet - behind the slowest one.
		const windows = Zotero.getMainWindows ? Zotero.getMainWindows() : [];
		for (const win of windows) {
			XiTags.bindWindow(win);
		}
		await Promise.all(windows.map(win => XiTags.showColumnOnce(win)));
	};

	XiTags.hooks.onMainWindowLoad = async function (win) {
		log("main window load");
		XiTags.bindWindow(win);
		await XiTags.showColumnOnce(win);
	};

	XiTags.hooks.onMainWindowUnload = function (win) {
		XiTags.unbindWindow(win);
	};

	XiTags.hooks.onShutdown = function () {
		log("shutdown");
		for (const win of Array.from(XiTags._windowState.keys())) {
			try {
				XiTags.unbindWindow(win);
			}
			catch (e) {
				// Window may already be closing/closed.
			}
		}
		XiTags._windowState.clear();
		XiTags.unregisterColumn();
	};

	Zotero.XiTags = XiTags;
})();
