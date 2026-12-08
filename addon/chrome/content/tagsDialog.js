/**
 * XiTags - modal tag editor logic.
 *
 * Loaded into the dialog window by tagsDialog.xhtml. Follows Zotero's dialog
 * conventions: I/O via window.arguments[0]; `item` is passed in, and `changed`
 * is set on the way out.
 *
 * The dialog is an HTML-rooted chrome window (see the note in
 * tagsDialog.xhtml): it keeps the size the user drags it to, Firefox restores
 * it next time, and its content is laid out with CSS flexbox so that it
 * stretches to fill the window at any size.
 *
 * Tag editing uses the official Zotero item/tag APIs:
 *   item.setTags([{ tag, type }]) + item.saveTx()   - add / remove tags
 *   Zotero.Tags.setColor(libraryID, name, color)    - set / clear a tag color
 */

/* global Zotero, Services, Zotero_XiTags_Dialog */

"use strict";

var Zotero_XiTags_Dialog = {
	_io: null,
	_item: null,
	// Working copy of the item's tags: [{ tag, type }]
	_tags: [],
	// Zotero's built-in tag palette (same order as <color-picker>).
	PALETTE: [
		"#FF6666",
		"#FF8C19",
		"#999999",
		"#5FB236",
		"#009980",
		"#2EA8E5",
		"#576DD9",
		"#A28AE5",
		"#A6507B",
	],
	// Tag type 0 = assigned by the user. Type 1 = "automatic" (imported from
	// metadata), which a user would rarely want to add to an item by hand, so
	// the dropdown offers manual tags only.
	//
	// Dropdown (combobox) over the add-tag input. The input accepts BOTH a new
	// tag name and a pick from this list:
	//   - on focus, with nothing typed: every manual tag in the library
	//   - while typing: the manual tags that CONTAIN the typed text
	//   - Enter / Add with text that matches nothing: creates a new tag
	// Tags already on the item stay in the list, marked (see _renderSuggestions).
	MANUAL_TAG_TYPE: 0,
	MAX_SUGGESTIONS: 200,
	_libraryTags: null, // null = not loaded yet
	_suggestQuery: 0, // invalidates stale async lookups
	// Tail of the chain of item saves, so that rapid add/remove clicks are
	// written one at a time (see _save). Starts resolved: the first save runs
	// straight away.
	_saveQueue: Promise.resolve(),

	/**
	 * Write a line to Zotero's debug output (Help -> Debug Output Logging),
	 * tagged so the dialog's lines can be found among Zotero's own. Same shape
	 * as the `log` in xitags.js. Without this the dialog is silent: an editor
	 * that fails to open, or opens at the wrong size, leaves nothing in the log.
	 *
	 * Never throws. This is called from inside onLoad's try block, so a logging
	 * problem that threw would close the dialog: diagnostics must not be able
	 * to break the thing they are diagnosing. (It is also what lets the test
	 * sandbox, whose Zotero stand-in has no `debug`, run onLoad.)
	 */
	log(...args) {
		try {
			Zotero.debug("[XiTags] " + args.map(String).join(" "));
		}
		catch (e) {
			// Nothing to log to; carry on.
		}
	},

	onLoad() {
		try {
			this._io = window.arguments && window.arguments[0];
			if (this._io && this._io.wrappedJSObject) {
				this._io = this._io.wrappedJSObject;
			}
			if (!this._io || !this._io.item) {
				throw new Error("XiTags dialog: no item provided");
			}
			this._item = this._io.item;
			this._tags = this._item.getTags().map(t => ({ tag: t.tag, type: t.type || 0 }));

			// Scale with the user's UI font size, like Zotero's own dialogs.
			// Zotero registers an ordinary inner container here (its own dialogs
			// pass e.g. zotero-select-items-container), so this does not depend
			// on what the document's root element is.
			if (Zotero.UIProperties) {
				const container = document.getElementById("xitags-container");
				if (container) {
					Zotero.UIProperties.registerRoot(container);
				}
			}

			this._renderHeader();
			this._render();
			this._bind();
			this._bindWindow();

			const input = document.getElementById("xitags-add-input");
			input.focus();
			// The list of existing tags is always shown. _render() above already
			// asked for it, but the library's tags load asynchronously, so that
			// first draw may have had nothing to show: draw again once they
			// have arrived.
			this._loadLibraryTags().then(() => {
				this._showSuggestions(input.value);
			});

			this._logLayout("loaded");
		}
		catch (e) {
			this.log("dialog load FAILED:", e);
			Zotero.logError(e);
			window.close();
		}
	},

	/**
	 * Log how the dialog is laid out, measured from the real engine.
	 *
	 * The dialog is sized by a chain of flex columns (see tagsDialog.xhtml), and
	 * a chain shows nothing when a link is missing: the content just sits at its
	 * natural height at the top of the window. The three heights below tell
	 * those cases apart. When the chain holds, the container is as tall as the
	 * window and the tag list takes the height left over by everything else.
	 * A resize re-measures, so dragging the window shows whether it follows.
	 *
	 * Best effort, like `log`: it must never be the reason a load fails.
	 */
	_logLayout(stage) {
		try {
			const px = el => (el ? Math.round(el.getBoundingClientRect().height) : "missing");
			this.log(
				`dialog ${stage}:`,
				`root <${document.documentElement.localName}> class="${document.documentElement.className}"`,
				`window ${window.innerWidth}x${window.innerHeight}`,
				`container ${px(document.getElementById("xitags-container"))}`,
				`tag list ${px(document.getElementById("xitags-tag-list"))}`,
				`tags ${this._tags.length}`,
			);
		}
		catch (e) {
			// The layout line is a convenience; never fail a load for it.
		}
	},

	onUnload() {
		this._closePalette();
	},

	/**
	 * Window-level keys and the Close button.
	 *
	 * This window is not a <dialog> element, so it has none of that binding's
	 * behaviour: the Close button and the Escape key are handled here. With a
	 * <dialog> root these came from `ondialogaccept` / `ondialogcancel`.
	 *
	 * Enter is deliberately NOT a close key: it adds a tag from the input
	 * (see _bind). Escape closes the editor only when nothing else - the
	 * color palette or the suggestion list - is open to absorb it first.
	 */
	_bindWindow() {
		document.getElementById("xitags-close-button")?.addEventListener("click", () => this.close());

		// One layout line per finished resize, not one per mouse move: `resize`
		// fires continuously while the window is dragged. Best effort: this is
		// a diagnostic, and must never be the reason a load fails.
		try {
			let resizeTimer = null;
			window.addEventListener("resize", () => {
				if (resizeTimer) {
					clearTimeout(resizeTimer);
				}
				resizeTimer = setTimeout(() => {
					resizeTimer = null;
					this._logLayout("resized");
				}, 250);
			});
		}
		catch (e) {
			// No window-level events here; the load-time line still gets logged.
		}

		document.addEventListener("keydown", event => {
			if (event.key !== "Escape" || event.defaultPrevented) {
				return;
			}
			// An open color palette takes Escape. (The list of existing tags
			// no longer does: it is always shown, so counting it would mean
			// Escape never closes the editor.)
			if (document.getElementById("xitags-palette")) {
				return;
			}
			event.preventDefault();
			this.close();
		});
	},

	/**
	 * Dismiss the editor. Changes are saved as they happen, so closing never
	 * needs to prompt.
	 */
	close() {
		this._closePalette();
		window.close();
	},

	// ---------------------------------------------------------------------
	// Rendering
	// ---------------------------------------------------------------------

	_renderHeader() {
		const title = document.getElementById("xitags-item-title");
		title.textContent = this._item.getDisplayTitle();

		const subtitle = document.getElementById("xitags-item-subtitle");
		try {
			subtitle.textContent = Zotero.ItemTypes.getLocalizedString(this._item.itemTypeID);
		}
		catch (e) {
			subtitle.textContent = "";
		}

		// Show Zotero's own item-type icon so it is obvious which item is edited.
		const icon = document.getElementById("xitags-item-icon");
		try {
			const iconName = this._item.getItemTypeIconName();
			icon.setAttribute("is", "zotero-icon");
			icon.setAttribute("icon", iconName);
			icon.setAttribute("size", "16");
		}
		catch (e) {
			icon.hidden = true;
		}
	},

	_colors() {
		return Zotero.Tags.getColors(this._item.libraryID);
	},

	/**
	 * Redraw the chip list from the working copy.
	 *
	 * Also refreshes the list of existing tags under the input: which of them
	 * are on the item (and so marked, not pickable) just changed. Every tag
	 * change - add, remove, recolor - comes through here, so this is the one
	 * place that keeps the two lists in step.
	 */
	_render() {
		const list = document.getElementById("xitags-tag-list");
		const empty = document.getElementById("xitags-empty");
		list.replaceChildren();

		const colors = this._colors();
		// Same ordering as the column: colored first, then alphabetical.
		const sorted = this._tags
			.slice()
			.sort((a, b) => Zotero.Tags.compareTagsOrder(this._item.libraryID, a.tag, b.tag));

		for (const t of sorted) {
			list.appendChild(this._makeTagRow(t, colors.get(t.tag)));
		}

		empty.hidden = sorted.length > 0;

		// Whatever the input says now is kept as the filter, so a recolor in
		// the middle of typing does not make the list jump back to "all".
		const input = document.getElementById("xitags-add-input");
		this._showSuggestions(input ? input.value : "");
	},

	/**
	 * One row per tag: [color dot / swatch] [name] [automatic marker] [x remove]
	 */
	_makeTagRow(tag, colorData) {
		const row = document.createElement("div");
		row.className = "xitags-row";
		row.dataset.tag = tag.tag;

		// Colored background, exactly like the column chip.
		if (colorData) {
			row.classList.add("has-color");
			row.style.setProperty("--xitags-bg", colorData.color);
			// Dark text on light backgrounds, white text on dark ones. The rule
			// lives in ONE place (XiTags.textColorFor) so the editor and the
			// column can never disagree.
			row.style.setProperty("--xitags-fg", Zotero.XiTags.textColorFor(colorData.color));
			row.title = colorData.color;
		}

		const swatch = document.createElement("button");
		swatch.className = "xitags-swatch";
		swatch.type = "button";
		swatch.title = colorData ? "Change color" : "Set color";
		if (colorData) {
			swatch.style.background = colorData.color;
		}
		swatch.addEventListener("click", event => {
			event.stopPropagation();
			this._openPalette(event, tag.tag);
		});

		const name = document.createElement("span");
		name.className = "xitags-row-name";
		name.textContent = tag.tag;

		row.append(swatch, name);

		if (tag.type === 1) {
			const auto = document.createElement("span");
			auto.className = "xitags-auto";
			auto.textContent = "automatic";
			auto.title = "This tag was added automatically";
			row.appendChild(auto);
		}

		const remove = document.createElement("button");
		remove.className = "xitags-remove";
		remove.type = "button";
		remove.textContent = "\u00d7"; // ×
		remove.title = "Remove tag";
		remove.setAttribute("aria-label", "Remove tag " + tag.tag);
		remove.addEventListener("click", event => {
			event.stopPropagation();
			this._removeTag(tag.tag);
		});
		row.appendChild(remove);

		return row;
	},

	// ---------------------------------------------------------------------
	// Color palette
	// ---------------------------------------------------------------------

	/**
	 * Show a small palette of Zotero's tag colors under the clicked swatch.
	 * Picking a color applies it library-wide via Zotero.Tags.setColor.
	 */
	_openPalette(event, tagName) {
		this._closePalette();

		const palette = document.createElement("div");
		palette.className = "xitags-palette";
		palette.id = "xitags-palette";

		const current = this._colors().get(tagName);

		for (const color of this.PALETTE) {
			const tile = document.createElement("button");
			tile.className = "xitags-palette-tile";
			tile.type = "button";
			tile.style.background = color;
			tile.title = color;
			tile.setAttribute("aria-label", "Color " + color);
			if (current && current.color.toLowerCase() === color.toLowerCase()) {
				tile.classList.add("selected");
			}
			tile.addEventListener("click", () => {
				this._closePalette();
				this._setColor(tagName, color);
			});
			palette.appendChild(tile);
		}

		// "No color" option to clear a tag's color.
		const none = document.createElement("button");
		none.className = "xitags-palette-none";
		none.type = "button";
		none.textContent = "No color";
		none.disabled = !current;
		none.addEventListener("click", () => {
			this._closePalette();
			this._setColor(tagName, null);
		});
		palette.appendChild(none);

		// Place the palette as a popover under the clicked swatch.
		//
		// It must NOT live inside the tag row: the row is a fixed-height chip
		// (24px) inside the scrolling tag list, so a 60px palette inserted
		// there overflowed the row and the list cut it off at the row's bottom
		// edge. It is attached to the dialog container instead, and positioned
		// in the viewport (see _placePalette). `position: fixed` is not
		// clipped by an ancestor's overflow, so the palette is fine even
		// though the container itself can scroll (when the window is too
		// short for everything; see xitags.css, #xitags-container) - but a
		// scroll of the container DOES move the swatch out from under it,
		// hence the second scroll listener below.
		const anchor = event.currentTarget;
		document.getElementById("xitags-container").appendChild(palette);
		palette._xitagsAnchor = anchor;
		this._placePalette(palette, anchor);

		// Follow the anchor: a scroll or resize while the palette is open
		// would otherwise leave it floating where the swatch used to be.
		// Both scroll areas count: the tag list (its own cap) and the
		// container (the whole content, when the window is too short).
		this._paletteReposition = () => this._placePalette(palette, anchor);
		window.addEventListener("resize", this._paletteReposition);
		document.getElementById("xitags-tag-list").addEventListener("scroll", this._paletteReposition);
		document.getElementById("xitags-container").addEventListener("scroll", this._paletteReposition);

		// Close when clicking anywhere else or on Escape.
		this._paletteCloser = closeEvent => {
			if (!palette.contains(closeEvent.target) && closeEvent.target !== anchor) {
				this._closePalette();
			}
		};
		setTimeout(() => document.addEventListener("mousedown", this._paletteCloser), 0);
	},

	/**
	 * Position the color palette under a swatch, as a popover.
	 *
	 * The palette is `position: fixed`, so its coordinates are viewport
	 * coordinates, the same ones getBoundingClientRect() returns for the
	 * swatch: no offset arithmetic between different containing blocks.
	 *
	 * It opens below the swatch. If that would run off the bottom of the
	 * window, it opens above instead, so every tile stays reachable.
	 * Horizontally it is aligned to the swatch's left edge, unless that would
	 * run off the right of the window, in which case it is shifted left to
	 * fit. (It is never wider than the window: the tiles wrap.)
	 */
	_placePalette(palette, anchor) {
		if (!anchor.isConnected) {
			return;
		}
		const swatch = anchor.getBoundingClientRect();
		// Start from `auto` so a previous placement does not cap the height.
		palette.style.top = "auto";
		palette.style.left = "0px";
		const box = palette.getBoundingClientRect();
		const gap = 4;
		const margin = 8; // keep it this far from the window's edges

		let top = swatch.bottom + gap;
		if (top + box.height > window.innerHeight - margin) {
			top = swatch.top - gap - box.height;
		}
		top = Math.max(margin, Math.min(top, window.innerHeight - box.height - margin));

		let left = swatch.left;
		const maxLeft = window.innerWidth - box.width - margin;
		left = Math.max(margin, Math.min(left, maxLeft));

		// Every number the placement used, so a palette that turns up in the
		// wrong place can be explained from the debug output instead of guessed
		// at. Nothing here may throw: this runs on every scroll and resize.
		let cssPosition = "?";
		try {
			cssPosition = window.getComputedStyle(palette).position;
		}
		catch (e) {
			// Unavailable; the numbers above still explain the placement.
		}
		const below = Math.round(swatch.bottom + gap);
		const how = Math.round(top) === below ? "below the swatch"
			: Math.round(top) < Math.round(swatch.top) ? "above the swatch"
				: "clamped to the window";
		this.log(
			"palette placed:",
			`window ${window.innerWidth}x${window.innerHeight}`,
			`swatch top=${Math.round(swatch.top)} bottom=${Math.round(swatch.bottom)} left=${Math.round(swatch.left)}`,
			`palette ${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.left)},${Math.round(box.top)} (measured)`,
			`computed position=${cssPosition}`,
			`-> left=${Math.round(left)} top=${Math.round(top)} (${how})`,
		);

		palette.style.left = Math.round(left) + "px";
		palette.style.top = Math.round(top) + "px";
	},

	_closePalette() {
		document.getElementById("xitags-palette")?.remove();
		if (this._paletteCloser) {
			document.removeEventListener("mousedown", this._paletteCloser);
			this._paletteCloser = null;
		}
		if (this._paletteReposition) {
			window.removeEventListener("resize", this._paletteReposition);
			document.getElementById("xitags-tag-list")?.removeEventListener("scroll", this._paletteReposition);
			document.getElementById("xitags-container")?.removeEventListener("scroll", this._paletteReposition);
			this._paletteReposition = null;
		}
	},

	async _setColor(tagName, color) {
		try {
			// setColor() is library-wide and persists the tagColors synced setting.
			await Zotero.Tags.setColor(this._item.libraryID, tagName, color);
			this._io.changed = true;
			this._render();
		}
		catch (e) {
			Zotero.logError(e);
			Zotero.alert(window, "XiTags", "Could not set the tag color: " + e);
		}
	},

	// ---------------------------------------------------------------------
	// Tag add / remove
	// ---------------------------------------------------------------------

	_bind() {
		const input = document.getElementById("xitags-add-input");
		const add = document.getElementById("xitags-add-button");

		add.addEventListener("click", () => this._addFromInput());
		input.addEventListener("keydown", event => {
			if (event.key === "Enter") {
				event.preventDefault();
				// If a suggestion is highlighted, use it instead of the raw text.
				const active = this._activeSuggestion();
				if (active) {
					input.value = active;
				}
				this._addFromInput();
			}
			else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				// Arrow keys walk the list. The list is drawn asynchronously, so
				// if there is nothing to walk yet (input focused by keyboard,
				// or a list still showing only a note) look the tags up FIRST
				// and move once they are drawn.
				const delta = event.key === "ArrowDown" ? 1 : -1;
				if (this._pickableSuggestions().length) {
					this._moveSuggestion(delta);
				}
				else {
					this._showSuggestions(input.value).then(shown => {
						if (shown) {
							this._moveSuggestion(delta);
						}
					});
				}
			}
		});
		// The list of existing tags under the input is always shown. It is
		// drawn on load; typing narrows it. Focus and blur change nothing: the
		// list stays, with whatever the input last said.
		//
		// (There is no blur handler on purpose. The list used to close when the
		// input lost focus; now that would throw away a filter the user typed
		// as soon as they clicked, say, a color swatch.)
		input.addEventListener("input", () => this._showSuggestions(input.value));
	},

	_clearInput() {
		const input = document.getElementById("xitags-add-input");
		if (input) {
			input.value = "";
		}
	},

	/**
	 * Add the tag typed in the input (the Add button and Enter both come
	 * here). Everything about adding a tag lives in _addTag, so that adding
	 * cannot behave differently depending on how it was asked for: these two
	 * used to be separate copies of the same steps, and a fix applied to one
	 * (returning the focus to the input) never reached the other.
	 */
	_addFromInput() {
		const input = document.getElementById("xitags-add-input");
		const name = input.value.trim();
		if (!name) {
			return;
		}
		this._addTag(name);
	},

	_removeTag(name) {
		const before = this._tags.length;
		this._tags = this._tags.filter(t => t.tag !== name);
		if (this._tags.length !== before) {
			this._render();
			this._save("undo-action-remove-tag");
		}
	},

	/**
	 * Persist the working copy to the item.
	 * @param {string} [undoAction] - Zotero Fluent ID for the Edit > Undo label.
	 *
	 * Saves are SERIALIZED. This method is async and its callers do not await
	 * it, so adding two tags quickly would start two saveTx() calls on the same
	 * item at once. Zotero does not queue those for us (DataObject#save has no
	 * re-entrancy guard), and two interleaved saves could read and write the
	 * same item's fields out of order. Chaining each save onto the previous one
	 * turns that into an orderly queue.
	 *
	 * The tag list, the item and the I/O object are captured when the save is
	 * REQUESTED, not when it runs, so a save can only ever touch the item it
	 * was made for - even if the editor has since been reopened for another
	 * item, or the dialog was closed while this save was still queued.
	 */
	_save(undoAction) {
		const item = this._item;
		const io = this._io;
		const tags = this._tags.map(t => ({ tag: t.tag, type: t.type }));
		const run = async () => {
			try {
				item.setTags(tags);
				// Pass an undo label so the change lands on Zotero 10+'s undo stack.
				// The ID must be a real Zotero Fluent message; older versions ignore it.
				await item.saveTx({
					undoAction: undoAction || "undo-action-edit-metadata",
					undoActionArgs: { count: 1 },
				});
				io.changed = true;
			}
			catch (e) {
				Zotero.logError(e);
				Zotero.alert(window, "XiTags", "Could not save tags: " + e);
				// The save failed, so the item does not have what this editor is
				// showing. Reload from the item rather than leave a stale list -
				// but only if the editor is still showing that same item.
				if (this._item === item) {
					try {
						this._tags = item.getTags().map(t => ({ tag: t.tag, type: t.type || 0 }));
						this._render();
					}
					catch (e2) {
						// Item may be gone (deleted / trashed while the editor was open).
					}
				}
			}
		};
		// Start once the previous save settles. `.catch` is not needed on the
		// chained promise: `run` never rejects (it handles its own errors), so a
		// failed save cannot poison the queue and block every later one.
		const next = this._saveQueue.then(run, run);
		this._saveQueue = next;
		return next;
	},

	// ---------------------------------------------------------------------
	// Dropdown of existing tags over the add-tag input
	// ---------------------------------------------------------------------

	/**
	 * The library's manual tags, loaded once per dialog. Zotero's display order
	 * (colored tags first), so the list matches the tag selector.
	 *
	 * The list of existing tags is always shown, and a tag the user has just
	 * added IS an existing tag from that moment on, so _addTag() merges new
	 * names in (see _noteLibraryTag) instead of the list missing the one tag
	 * the user just made.
	 * @returns {Promise<string[]>}
	 */
	async _loadLibraryTags() {
		if (this._libraryTags) {
			return this._libraryTags;
		}
		let names = [];
		try {
			const tags = await Zotero.Tags.getAll(this._item.libraryID, [this.MANUAL_TAG_TYPE]);
			// Deduplicate defensively (getAll returns DISTINCT rows, but a tag
			// can appear under more than one type).
			names = Array.from(new Set(tags.map(t => t.tag)));
		}
		catch (e) {
			// Not fatal: the user can still type a new tag.
			Zotero.logError(e);
			names = [];
		}
		this._libraryTags = names;
		this._sortLibraryTags();
		return names;
	},

	/**
	 * Put the cached list of library tags in Zotero's display order.
	 */
	_sortLibraryTags() {
		const libraryID = this._item.libraryID;
		this._libraryTags.sort((a, b) => Zotero.Tags.compareTagsOrder(libraryID, a, b));
	},

	/**
	 * Record that `name` is now a tag in the library, so the list of existing
	 * tags shows it. Only a name that is not known yet is added; the list is
	 * kept in Zotero's display order.
	 */
	_noteLibraryTag(name) {
		if (!this._libraryTags || this._libraryTags.includes(name)) {
			return;
		}
		this._libraryTags.push(name);
		this._sortLibraryTags();
	},

	/**
	 * Draw the list of existing tags under the input for its current text.
	 * The list is ALWAYS shown (the user asked for it to stay visible), so
	 * this decides what it shows, never whether it shows:
	 *   - nothing typed: every manual tag in the library
	 *   - something typed: those tags that CONTAIN the typed text (case-insensitive)
	 *   - no matches: a "No matching tag" note, and Enter then creates a new tag
	 * Tags already on the item are listed too, marked as such.
	 *
	 * Returns whether there is anything to pick from the list.
	 * Never throws.
	 */
	async _showSuggestions(text) {
		if (!this._io.suggestExistingTags) {
			// The preference is off: the user asked for no suggestions, so the
			// whole section goes - heading and list - rather than a heading
			// over an empty box. (The one case where the list is not shown.)
			//
			// Invalidate any lookup still in flight first, or it would draw
			// into the hidden list when it resolved (and announce the list as
			// expanded).
			this._suggestQuery++;
			this._setSuggestSectionHidden(true);
			// Nothing stale behind the hidden section either.
			document.getElementById("xitags-suggest")?.replaceChildren();
			const input = document.getElementById("xitags-add-input");
			if (input) {
				input.setAttribute("aria-expanded", "false");
				input.removeAttribute("aria-activedescendant");
			}
			return false;
		}
		this._setSuggestSectionHidden(false);
		const query = String(text || "").trim();
		const queryID = ++this._suggestQuery;
		const input = document.getElementById("xitags-add-input");

		let names;
		try {
			names = await this._loadLibraryTags();
		}
		catch (e) {
			Zotero.logError(e);
			names = [];
		}
		// The input may have changed, or a newer request may have been made,
		// while the tags were loading. Only the latest request may draw.
		if (queryID !== this._suggestQuery) {
			return false;
		}
		if (!input || input.value.trim() !== query) {
			return false;
		}

		const onItem = new Set(this._tags.map(t => t.tag));
		const lower = query.toLowerCase();
		const matches = names.filter(n => n.toLowerCase().includes(lower));

		if (!matches.length) {
			// The list stays; it just says so. (An empty library with nothing
			// typed has nothing to say: show it blank.)
			this._renderSuggestNote(query ? "No matching tag" : "");
			return false;
		}
		this._renderSuggestions(matches.slice(0, this.MAX_SUGGESTIONS), onItem);
		return true;
	},

	/**
	 * Show or hide the whole "Available tags" section: its heading and the
	 * list. Shown unless the `suggestExistingTags` preference is off - the
	 * list is otherwise ALWAYS shown, so this is called with `false` on every
	 * draw and with `true` in that one case only.
	 */
	_setSuggestSectionHidden(hidden) {
		const box = document.getElementById("xitags-suggest");
		if (box) {
			box.hidden = hidden;
		}
		const title = document.querySelector(".xitags-section-title-suggest");
		if (title) {
			title.hidden = hidden;
		}
	},

	/**
	 * Replace the list with a single note, or clear it for an empty note.
	 * There is nothing to pick either way, so the list is not announced as
	 * expanded.
	 */
	_renderSuggestNote(text) {
		const box = document.getElementById("xitags-suggest");
		if (!box) {
			return;
		}
		box.replaceChildren();
		if (text) {
			const note = document.createElement("div");
			note.className = "xitags-suggest-note";
			note.textContent = text;
			box.appendChild(note);
		}
		const input = document.getElementById("xitags-add-input");
		if (input) {
			input.setAttribute("aria-expanded", "false");
			input.removeAttribute("aria-activedescendant");
		}
	},

	_renderSuggestions(names, onItem = new Set()) {
		const box = document.getElementById("xitags-suggest");
		const input = document.getElementById("xitags-add-input");
		if (!box) {
			return;
		}
		const colors = this._colors();
		box.replaceChildren();
		for (const [i, n] of names.entries()) {
			const item = document.createElement("div");
			item.className = "xitags-suggest-item";
			item.setAttribute("role", "option");
			item.id = "xitags-suggest-option-" + i;
			item.dataset.tag = n;
			// A colored tag shows its color dot, like the chips in the column.
			const color = colors.get(n);
			if (color) {
				const dot = document.createElement("span");
				dot.className = "xitags-suggest-dot";
				dot.style.setProperty("--xitags-bg", color.color);
				item.appendChild(dot);
			}
			const label = document.createElement("span");
			label.textContent = n;
			item.appendChild(label);

			// A tag the item already has stays in the list (the list shows every
			// existing tag) but is marked, and picking it does nothing: there
			// is nothing to add.
			if (onItem.has(n)) {
				item.classList.add("xitags-suggest-on-item");
				item.setAttribute("aria-selected", "true");
				item.title = "Already on this item";
				const mark = document.createElement("span");
				mark.className = "xitags-suggest-mark";
				mark.textContent = "\u2713"; // check mark
				item.appendChild(mark);
			}
			else {
				// mousedown, not click: it runs before the input would lose
				// focus. preventDefault keeps focus in the input so the tag
				// can be colored straight away.
				item.addEventListener("mousedown", event => {
					event.preventDefault();
					this._addTag(n);
				});
			}
			box.appendChild(item);
		}
		if (input) {
			input.setAttribute("aria-expanded", "true");
		}
	},

	_addTag(name) {
		if (this._tags.some(t => t.tag === name)) {
			// Already on the item. Clear the input, as adding would have, so
			// the user is not left with a name they must delete before typing
			// the next one - and keep the focus there to do so.
			this._clearInput();
			this._closeSuggest();
			this._focusInput();
			return;
		}
		// Adding a tag never moves the user out of the input: the usual reason
		// to add one tag is to add another. (Clicking the Add button would
		// otherwise leave the focus on the button, and the next tag typed
		// would go nowhere.)
		this._tags.push({ tag: name, type: 0 });
		// It is a library tag from now on: the always-shown list must show it.
		this._noteLibraryTag(name);
		this._clearInput();
		this._closeSuggest();
		this._render();
		this._focusInput();
		this._save("undo-action-add-tag");
	},

	/**
	 * Put the keyboard focus in the "Add a tag" input. Never throws: focus is
	 * a convenience, and must not be able to break adding a tag.
	 */
	_focusInput() {
		try {
			const input = document.getElementById("xitags-add-input");
			if (input) {
				input.focus();
			}
		}
		catch (e) {
			this.log("could not focus the add-tag input:", e);
		}
	},

	/**
	 * The tag name of the keyboard-highlighted list option, or null.
	 */
	_activeSuggestion() {
		const el = this._pickableSuggestions().find(c => c.classList.contains("active"));
		return el ? (el.dataset.tag || null) : null;
	},

	/**
	 * The list rows the keyboard may highlight: existing tags that are not
	 * already on the item. The "No matching tag" note and the marked rows of
	 * tags already on the item are left out - Enter has nothing to add for
	 * those.
	 */
	_pickableSuggestions() {
		const box = document.getElementById("xitags-suggest");
		if (!box) {
			return [];
		}
		// A tag row has a `data-tag`; the "No matching tag" note has none.
		// (The on-item mark is set with classList.add, so this reads the same
		// in a browser and in the tests' lighter element stand-in.)
		return Array.from(box.children).filter(c => !!c.dataset.tag
			&& !c.classList.contains("xitags-suggest-on-item"));
	},

	/**
	 * Move the keyboard highlight by `delta` (-1 up, +1 down), wrapping around.
	 * The highlighted tag is what Enter adds.
	 */
	_moveSuggestion(delta) {
		const items = this._pickableSuggestions();
		if (!items.length) {
			return;
		}
		const current = items.findIndex(el => el.classList.contains("active"));
		// From "nothing highlighted", Up goes to the last item and Down to the first.
		const base = current === -1 ? (delta < 0 ? 0 : -1) : current;
		const next = (base + delta + items.length) % items.length;
		items.forEach((el, i) => {
			el.classList.toggle("active", i === next);
			// aria-selected marks the keyboard highlight only. (Rows for tags
			// already on the item are marked with their own class, so it is
			// not cleared here by mistake.)
			if (i === next) {
				el.setAttribute("aria-selected", "true");
			}
			else {
				el.removeAttribute("aria-selected");
			}
		});
		// Keep the highlighted tag in view when the list scrolls.
		const el = items[next];
		this._scrollRowIntoView(el);
		// Tell assistive tech which option is highlighted. Only a real id is
		// valid here, so clear the attribute rather than writing "".
		const input = document.getElementById("xitags-add-input");
		if (input) {
			if (el.id) {
				input.setAttribute("aria-activedescendant", el.id);
			}
			else {
				input.removeAttribute("aria-activedescendant");
			}
		}
	},

	/**
	 * Scroll the list of existing tags - and NOTHING else - by the least
	 * amount that brings `row` fully into view. (The "nearest" behaviour.)
	 *
	 * Not the element's scrollIntoView(): that scrolls EVERY scrollable
	 * ancestor, and the dialog's container scrolls too when the window is too
	 * short for everything. Measured: arrowing down the list then dragged the
	 * whole dialog's content by about 40px. Offsets are relative to the list,
	 * so this cannot move anything but the list.
	 */
	_scrollRowIntoView(row) {
		const box = document.getElementById("xitags-suggest");
		// The test stand-in's nodes have no offsetTop; then there is nothing
		// to scroll.
		if (!box || typeof row.offsetTop !== "number" || typeof box.clientHeight !== "number") {
			return;
		}
		const top = row.offsetTop;
		const bottom = top + row.offsetHeight;
		if (top < box.scrollTop) {
			box.scrollTop = top;
		}
		else if (bottom > box.scrollTop + box.clientHeight) {
			box.scrollTop = bottom - box.clientHeight;
		}
	},

	/**
	 * Reset the list to its resting state: the full list of existing tags,
	 * with no keyboard highlight.
	 *
	 * The list is always shown, so this no longer HIDES it. It is what runs
	 * after a tag is added, when the input is cleared, and on load: "put the
	 * list back". The name is kept for its many callers; think of it as
	 * "close the suggestion state", not "close the list".
	 */
	_closeSuggest() {
		// Invalidate any lookup still in flight so it cannot draw stale text.
		this._suggestQuery++;
		const input = document.getElementById("xitags-add-input");
		if (input) {
			input.setAttribute("aria-expanded", "false");
			input.removeAttribute("aria-activedescendant");
		}
		// Redraw the whole list. The request is issued under a new query id
		// (above), so it is the one that draws.
		this._showSuggestions("");
	},

	// ---------------------------------------------------------------------
	// Closing
	// ---------------------------------------------------------------------
};

// Start the dialog. There is no onload attribute in tagsDialog.xhtml: like
// Zotero's own HTML-rooted windows (integration/progressBar.js), this script
// registers its own handler for the window's `load` event.
//
// The script sits in the document's head, so this runs before the body is
// parsed, which is what makes it safe: the listener exists before the event
// can fire, and `load` fires only once the whole document is there.
//
// onLoad() already catches its own errors, but it also calls window.close()
// from inside its catch. If that itself threw, the error would escape, so
// the fallback here is what guarantees an unwired editor is never left open:
// a tag editor with no Close button and no Escape would be a window the user
// cannot get rid of.
window.addEventListener("load", () => {
	try {
		Zotero_XiTags_Dialog.onLoad();
	}
	catch (e) {
		Zotero_XiTags_Dialog.log("dialog load FAILED:", e);
		Zotero.logError(e);
		window.close();
	}
}, false);
window.addEventListener("unload", () => Zotero_XiTags_Dialog.onUnload(), false);
