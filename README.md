# XiTags for Zotero

**Tags as colored chips in your items list — click to edit.**

**English** | [简体中文](README.zh-CN.md)

A plugin for **Zotero 7 – 10** that adds a **Tags** column to the items list and shows an item's tags as colored chips. Click a cell to open a modal editor where you can add, remove, and color tags without leaving the list.

![Zotero 7+](https://img.shields.io/badge/Zotero-7%20%7C%208%20%7C%209%20%7C%2010-CC2936) ![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue)

## Features

### Tags column

![XiTags column in the items list](docs/column.svg)

Each item's tags are drawn as chips in a new **Tags** column.

- **Colored chips** — a tag with a Zotero tag color is drawn with that color as its background. The text color is chosen automatically for contrast, using the same rule as Zotero's tag selector, so the chip is always readable.
- **Plain chips** — a tag without a color is shown as a neutral outlined chip. The border stays visible on both normal and selected rows.
- **`+N` overflow** — rows with many tags show the first `maxChips` tags followed by a `+N` chip. The full list is always available in the tooltip and the accessibility label.
- **Click to edit** — clicking any Tags cell, including an empty one, opens the tag editor for that item. The click does not change the row selection, so you keep your place in the list.
- **Respects your column picker** — the column is shown once when the plugin first starts. If you hide it afterwards, it stays hidden.

### Tag editor

![XiTags tag editor](docs/dialog.svg)

A modal window for the clicked item, with its icon, title, and type at the top.

- **Remove tags (✕)** — takes the tag off this item.
- **Add tags** — type a new tag and press **Enter**, or click **Add**. The list of **Available tags** shows the manual tags already in your library and narrows as you type. Tags already on the item are shown dimmed with a ✓ and are skipped by the arrow keys.
- **Set or clear a tag's color** — click the round swatch next to a tag to open Zotero's own nine-color palette (plus **No color**). Colors are **library-wide**, exactly as in Zotero's tag selector: the same tag changes color everywhere in this library.
- **Automatic tags are marked** — tags imported from metadata show an `automatic` badge, so you can tell them from tags you added by hand. The suggestion list only offers manual tags.
- **Saved immediately** — there is no Save button. Every change is written at once, and closing the window never prompts.
- **Undoable on Zotero 10** — tag changes land on Zotero's undo stack, so **Edit → Undo** reverts them.

![XiTags color palette](docs/palette.svg)

### Keyboard

| Key | Action |
|---|---|
| **Enter** (in the input) | Add the typed tag, or the highlighted suggestion |
| **↑ / ↓** (in the input) | Move the highlight through the suggestion list |
| **Esc** | Close the color palette first; otherwise close the editor |

## Install

1. Download `xitags.xpi` from the [Releases page](https://github.com/Mrxixixixi/XiTags/releases/latest).
2. In Zotero: **Tools → Plugins → gear icon → Install Plugin From File…** and pick `xitags.xpi`.
3. Restart Zotero if prompted. The **Tags** column appears in the items list. If you do not see it, right-click the column header and enable **Tags**.

## Auto-update

The plugin checks for updates automatically. Each new version is published as a GitHub Release, so Zotero offers the update like it does for any other plugin — no need to re-install by hand.

To check manually, use **Tools → Plugins → gear icon → Check for Updates**.

## Compatibility

XiTags supports **Zotero 7 through 10**. Zotero releases new major versions quickly; if a new major comes out and Zotero reports the plugin as incompatible, wait for the next XiTags release, which will add support for it.

## Preferences

Editable in Zotero's Config Editor (`about:config`), all under `extensions.zotero.xitags.`:

| Pref | Default | Meaning |
|---|---|---|
| `autoShowColumn` | `true` | Show the Tags column when the plugin first starts |
| `maxChips` | `5` | Chips drawn per cell before a `+N` chip appears |
| `columnWidth` | `220` | Initial column width in pixels |
| `suggestExistingTags` | `true` | Show the **Available tags** list under the input |

## Troubleshooting

**The Tags column is missing.**
Right-click any column header in the items list and enable **Tags**. The plugin only force-shows the column once; after that, your column picker choice is respected.

**Zotero says the plugin is incompatible.**
Your Zotero is newer than the versions XiTags supports. See [Compatibility](#compatibility).

**No update is offered.**
Zotero checks for plugin updates on its own schedule; force a check with **Tools → Plugins → gear icon → Check for Updates**.

## License

AGPL-3.0-or-later, matching Zotero plugin conventions.
