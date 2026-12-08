// XiTags default preferences.
// Loaded by Zotero on install/enable and at every startup (Zotero 7+ bootstrapped plugins).

// Show the XiTags column automatically when the plugin first starts.
pref("extensions.zotero.xitags.autoShowColumn", true);

// Internal: set to true after the column has been force-shown once, so a user
// who later hides the column in the column picker is never overridden.
pref("extensions.zotero.xitags.columnShownOnce", false);

// Maximum number of chips drawn in a cell before a "+N" overflow chip appears.
// Keeps rows with dozens of tags from becoming unreadable.
pref("extensions.zotero.xitags.maxChips", 5);

// Column width in pixels. The user can still drag-resize it.
pref("extensions.zotero.xitags.columnWidth", 220);

// Offer tag names that already exist in the library in the modal's add-tag input.
pref("extensions.zotero.xitags.suggestExistingTags", true);
