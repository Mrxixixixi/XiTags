// Generates the README illustrations (docs/*.svg). Layout is computed, not
// hand-placed, so every badge lands next to what it describes.
//   node docs/gen.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = dirname(fileURLToPath(import.meta.url));

// Zotero's tag palette, same order as tagsDialog.js PALETTE.
const PAL = ["#FF6666", "#FF8C19", "#999999", "#5FB236", "#009980", "#2EA8E5", "#576DD9", "#A28AE5", "#A6507B"];

// Same rule as xitags.js textColorFor().
function textColor(hex) {
	const n = parseInt(hex.slice(1), 16);
	const r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff;
	return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.488 ? "#1a1a1a" : "#ffffff";
}
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `
.t{font-size:13px;fill:#1a1a1a}.tw{font-size:13px;fill:#fff}.h{font-size:11px;font-weight:600;fill:#555;letter-spacing:.3px}
.c{font-size:11px}.c12{font-size:12px}.w{fill:#fff}
.badge{fill:#2ea8e5}.bt{font-size:10px;font-weight:700;fill:#fff;text-anchor:middle}
.call{font-size:12px;fill:#1a1a1a;font-weight:600}.zh{font-size:11px;fill:#666}
.sec{font-size:11px;font-weight:600;fill:#555;letter-spacing:.4px}
.small{font-size:11px;fill:#666}.b{font-weight:600}
`;

function svg(w, h, title, desc, body) {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="Segoe UI, Helvetica, Arial, sans-serif" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<style>${CSS}</style>
${body.join("\n")}
</svg>
`;
}

const text = (x, y, cls, s, extra = "") =>
	`<text x="${x}" y="${y}" class="${cls}"${extra}>${esc(s)}</text>`;
const rect = (x, y, w, h, fill, rx = 0, extra = "") =>
	`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"${extra}/>`;

function badge(cx, cy, n) {
	return `<circle class="badge" cx="${cx}" cy="${cy}" r="8"/>${text(cx, cy + 3.5, "bt", n)}`;
}

// Legend rows: number, English label, then English and Chinese notes on their own lines.
// entries: [[n, en, note, zh]]
function legend(x, y, entries) {
	return entries.flatMap(([n, en, note, zh], i) => {
		const ey = y + i * 50;
		return [badge(x + 8, ey + 5, n), text(x + 26, ey + 9, "call", en), text(x + 26, ey + 25, "small", note), text(x + 26, ey + 40, "zh", zh)];
	});
}
const LEG_H = 50;

// A 20px pill chip for the items list.
function chip(x, y, label, { color = null, plain = false, more = false, dark = false } = {}) {
	const pad = more ? 3 : 7;
	const w = Math.round(label.length * 6.1 + pad * 2 + 2);
	let fill, stroke = "", fg;
	if (more) { fill = "transparent"; fg = dark ? "#fff" : "#1a1a1a"; }
	else if (plain) {
		fill = dark ? "rgba(255,255,255,0.12)" : "#f2f2f2";
		stroke = ` stroke="${dark ? "#888" : "#919191"}"`;
		fg = dark ? "#fff" : "#1a1a1a";
	}
	else { fill = color; fg = textColor(color); }
	const el = `${rect(x, y, w, 20, fill, 10, stroke)}
${text(x + w / 2, y + 14.5, `c${fg === "#fff" ? " w" : ""}`, label, ` text-anchor="middle"`)}`;
	return { el, right: x + w };
}

// A 24px tag row inside the modal's tag list. Mirrors _makeTagRow's order:
// [color swatch] [name] [automatic marker] [x remove]. Returns anchors for badges.
function modalTag(x, y, t) {
	const nameW = Math.round(t.text.length * 6.6 + 4);
	const autoW = t.auto ? 66 : 0;
	const w = 4 + 14 + 6 + nameW + (autoW ? 6 + autoW : 0) + (autoW ? 18 : 6) + 20 + 4;
	const fill = t.color ? t.color : "rgba(26,26,26,0.06)";
	const fg = t.color ? textColor(t.color) : "#1a1a1a";
	const cls = `c12${fg === "#fff" ? " w" : ""}`;
	const sw = { x: x + 4 + 7, y: y + 12 };
	// The swatch is a bare circle: transparent when the tag has no color.
	const out = [
		rect(x, y, w, 24, fill, 12),
		`<circle cx="${sw.x}" cy="${sw.y}" r="7" fill="${t.color || "transparent"}" stroke="rgba(0,0,0,0.35)"/>`,
		text(x + 4 + 14 + 6, y + 16, cls, t.text)
	];
	let ix = x + 4 + 14 + 6 + nameW;
	let auto;
	if (t.auto) {
		out.push(rect(ix + 6, y + 4, autoW, 16, "rgba(127,127,127,0.25)", 8));
		out.push(text(ix + 6 + autoW / 2, y + 15.5, "c", "automatic", ` text-anchor="middle" font-size="10"`));
		// Anchor in the gap between the pill and the ✕ (18px of room there).
		auto = { x: ix + 6 + autoW + 9, y: y + 12 };
		ix += 6 + autoW + 12;
	}
	const rm = { x: ix + 6 + 10, y: y + 12 };
	out.push(text(rm.x, y + 17.5, cls, "✕", ` text-anchor="middle" font-size="14"`));
	return { el: out.join("\n"), w, sw, rm, auto };
}

// ---------------------------------------------------------------------------
// 1. column.svg
// ---------------------------------------------------------------------------
{
	const W = 860, ROW = 30, HEAD = 28, BAR = 34, tableW = 600, colYear = 250, colTags = tableW - 286;
	const rows = [
		{ title: "Deep Learning", year: "2016", tags: [{ text: "to-read", color: PAL[0] }, { text: "ML", color: PAL[3] }, { text: "draft", plain: true }], more: 3 },
		{ title: "Attention Is All You Need", year: "2017", tags: [{ text: "NLP", color: PAL[5] }, { text: "key", color: PAL[7] }, { text: "theory", plain: true }], selected: true },
		{ title: "A Survey of LLM Agents", year: "2023", tags: [], untagged: true },
		{ title: "Zotero 7 for Developers", year: "2024", tags: [{ text: "doc", color: PAL[1] }] },
		{ title: "ImageNet", year: "2009", tags: [{ text: "cv", color: PAL[4] }, { text: "dataset", color: PAL[6] }] },
	];
	const tableH = BAR + HEAD + ROW * rows.length + 18;
	const body = [];
	const marks = {};

	body.push(rect(0, 0, tableW, tableH, "#fff", 8, ` stroke="#c8c8c8"`));
	body.push(`<path d="M8 0 H${tableW - 8} A8 8 0 0 1 ${tableW} 8 V${BAR} H0 V8 A8 8 0 0 1 8 0 Z" fill="#f2f2f2"/>`);
	body.push(text(14, 22, "t", "Zotero — My Library / 我的文库", ` opacity=".7"`));
	body.push(rect(0, BAR, tableW, HEAD, "#f7f7f7"));
	body.push(text(14, BAR + 19, "h", "Title / 标题"));
	body.push(text(colYear, BAR + 19, "h", "Year / 年份"));
	body.push(rect(colTags - 6, BAR + 1, tableW - colTags + 6, HEAD - 2, "#e2f1fb", 3, ` stroke="#2ea8e5"`));
	body.push(text(colTags + 4, BAR + 19, "h", "Tags / 标签", ` fill="#0b6b9e"`));
	body.push(`<line x1="0" y1="${BAR + HEAD}" x2="${tableW}" y2="${BAR + HEAD}" stroke="#dcdcdc"/>`);

	rows.forEach((r, i) => {
		const ry = BAR + HEAD + i * ROW;
		const dark = !!r.selected;
		const cls = dark ? "tw" : "t";
		if (dark) body.push(rect(0, ry, tableW, ROW, "#1a1a1a"));
		else if (i % 2 === 1) body.push(rect(0, ry, tableW, ROW, "#f7f7f7"));
		body.push(text(14, ry + 19, cls, r.title));
		body.push(text(colYear, ry + 19, cls, r.year));
		if (r.untagged) {
			body.push(rect(colTags - 6, ry + 1, tableW - colTags + 6, ROW - 2, "#e2f1fb", 0, ` opacity=".4"`));
			marks[4] = { x: colTags + 200, y: ry + 15 };
			return;
		}
		let cx = colTags;
		r.tags.forEach(t => {
			const c = chip(cx, ry + 5, t.text, { color: t.color, plain: t.plain, dark });
			body.push(c.el);
			t.right = c.right;
			cx = c.right + 4;
		});
		if (r.more) {
			const m = chip(cx, ry + 5, `+${r.more}`, { more: true, dark });
			body.push(m.el);
			marks[3] = { x: m.right + 12, y: ry + 15 };
		}
		if (i === 0) {
			marks[1] = { x: r.tags[1].right + 12, y: ry + 15 };
			marks[2] = { x: r.tags[2].right + 12, y: ry + 15 };
		}
	});
	body.push(`<line x1="0" y1="${BAR + HEAD + ROW * rows.length}" x2="${tableW}" y2="${BAR + HEAD + ROW * rows.length}" stroke="#dcdcdc"/>`);
	[1, 2, 3, 4].forEach(n => body.push(badge(marks[n].x, marks[n].y, n)));

	const legX = tableW + 22, legY = BAR + HEAD + 8;
	body.push(...legend(legX, legY, [
		[1, "Colored chip", "Zotero tag color; text picked for contrast", "有色芯片：使用 Zotero 标签色，文字颜色按对比度自动选择"],
		[2, "Plain chip", "A tag without a color", "无色芯片：没有设置颜色的标签"],
		[3, "+N overflow", "More tags than maxChips; hover for the list", "+N：标签数超过 maxChips，悬停可见完整列表"],
		[4, "Untagged item", "Blank, but still clickable", "无标签条目：留白，点击仍可添加标签"],
	]));
	const H = Math.max(tableH, legY + 4 * LEG_H + 6);
	writeFileSync(join(OUT, "column.svg"), svg(W, H,
		"XiTags column in the Zotero items list / Zotero 条目列表中的 XiTags 列",
		"One chip per tag in a Tags column: colored, plain, +N overflow, and a blank untagged cell. / Tags 列中每个标签一个芯片：有色、无色、+N 折叠，以及留白的无标签单元格。",
		body));
}

// ---------------------------------------------------------------------------
// 2. dialog.svg
// ---------------------------------------------------------------------------
{
	const W = 720, PAD = 16, TB = 30;
	const body = [], marks = {};
	let y;

	// header
	body.push(rect(PAD, TB + 12, 16, 16, "#2ea8e5", 2));
	body.push(text(PAD + 26, TB + 25, "t b", "Attention Is All You Need", ` font-size="14"`));
	body.push(text(PAD + 26, TB + 41, "small", "Journal Article / 期刊论文"));
	y = TB + 58;
	body.push(`<line x1="${PAD}" y1="${y}" x2="${W - PAD}" y2="${y}" stroke="#dcdcdc"/>`);

	// Current tags
	y += 20;
	body.push(text(PAD, y, "sec", "Current tags / 当前标签"));
	y += 8;
	const listX = PAD, listW = W - PAD * 2, listH = 78;
	body.push(rect(listX, y, listW, listH, "none", 6, ` stroke="#cfcfcf"`));
	const tagRows = [
		[{ text: "NLP", color: PAL[5] }, { text: "key", color: PAL[7] }],
		[{ text: "theory", plain: true }, { text: "imported", plain: true, auto: true }],
	];
	let autoMark;
	tagRows.forEach((row, ri) => {
		let cx = listX + 8;
		row.forEach(t => {
			const m = modalTag(cx, y + 7 + ri * 28, t);
			body.push(m.el);
			t.sw = m.sw;
			t.rm = m.rm;
			if (m.auto) autoMark = m.auto;
			cx += m.w + 8;
		});
	});
	// Badges 1 and 2 point at the SECOND row with a short leader line dropped to the
	// empty strip under it, so they never sit on top of a chip.
	const r2 = tagRows[1];
	const stripY = y + listH - 12;
	const leader = (from, n) => [
		`<line x1="${from.x}" y1="${from.y + 9}" x2="${from.x}" y2="${stripY - 8}" stroke="#2ea8e5" stroke-width="1.2"/>`,
		badge(from.x, stripY, n)
	];
	body.push(...leader(r2[0].sw, 1), ...leader(r2[1].rm, 2));

	// add row
	y += listH + 16;
	body.push(text(PAD, y, "sec", "Add a tag / 添加标签"));
	y += 9;
	// 14px of room on the right for badge 4 beside the Add button.
	const inputW = W - PAD * 2 - 70 - 14;
	// Input is focused but empty, so the list below shows every library tag.
	body.push(rect(PAD, y, inputW, 28, "#fff", 5, ` stroke="#2ea8e5" stroke-width="1.5"`));
	body.push(rect(PAD + 10, y + 7, 1.5, 15, "#2ea8e5"));
	body.push(text(PAD + 20, y + 18, "small", "Type a new tag, or pick an existing one", ` opacity=".55"`));
	// The Add button is 14px narrower than the gap so badge 4 fits to its right.
	body.push(rect(PAD + inputW + 8, y, 48, 28, "rgba(26,26,26,0.08)", 5, ` stroke="rgba(26,26,26,0.3)"`));
	body.push(text(PAD + inputW + 8 + 24, y + 18, "t", "Add / 添加", ` text-anchor="middle"`));
	// Beside the button (its right edge + 14), clear of its label.
	marks[4] = { x: W - PAD - 14 + 14, y: y + 14 };

	// available tags
	y += 28 + 14;
	body.push(text(PAD, y, "sec", "Available tags / 可用标签"));
	y += 8;
	// No item is highlighted: the highlight (arrow keys) only appears once the user presses one.
	const sug = [
		{ text: "meta-analysis" },
		{ text: "methods", color: PAL[0] },
		{ text: "metric", color: PAL[5] },
		{ text: "metadata" },
		{ text: "NLP", color: PAL[5], onItem: true },
		{ text: "key", color: PAL[7], onItem: true },
	];
	let sx = PAD, sy = y;
	sug.forEach(s => {
		const dotW = s.color ? 13 : 0;
		const chkW = s.onItem ? 15 : 0;
		const w = Math.round(s.text.length * 6.5 + 16 + dotW + chkW);
		if (sx + w > W - PAD) { sx = PAD; sy += 26; }
		const op = s.onItem ? 0.5 : 1;
		body.push(rect(sx, sy, w, 22, "rgba(26,26,26,0.08)", 11, ` opacity="${op}"`));
		let tx = sx + 8;
		if (s.color) { body.push(`<circle cx="${tx + 4}" cy="${sy + 11}" r="4" fill="${s.color}"/>`); tx += 13; }
		body.push(text(tx, sy + 15, "c12", s.text, ` opacity="${op}"`));
		if (s.onItem) body.push(text(tx + s.text.length * 6.5 + 5, sy + 15, "c", "✓", ` opacity="${op}"`));
		if (s.text === "meta-analysis") marks[5] = { x: sx + w + 12, y: sy + 11 };
		if (s.onItem && !marks[6]) marks[6] = { x: sx + w + 12, y: sy + 11 };
		sx += w + 4;
	});

	// hint + footer
	y = sy + 22 + 12;
	body.push(text(PAD, y, "small", "Press Enter to add the typed tag, or the highlighted one. Click a color swatch to set that tag's color for the whole library."));
	y += 18;
	body.push(`<line x1="${PAD}" y1="${y}" x2="${W - PAD}" y2="${y}" stroke="#dcdcdc"/>`);
	y += 12;
	// The Close button leaves 14px on its right for badge 7.
	const closeX = W - PAD - 80 - 16;
	body.push(rect(closeX, y, 80, 28, "rgba(26,26,26,0.08)", 5, ` stroke="rgba(26,26,26,0.3)"`));
	body.push(text(closeX + 40, y + 18, "t b", "Close / 关闭", ` text-anchor="middle"`));
	marks[7] = { x: closeX + 80 + 16, y: y + 14 };
	y += 28 + 14;
	const H = y;

	// frame + title bar go UNDER the content, so prepend them
	body.unshift(
		rect(0, 0, W, H, "#fff", 8, ` stroke="#c8c8c8"`),
		`<path d="M8 0 H${W - 8} A8 8 0 0 1 ${W} 8 V${TB} H0 V8 A8 8 0 0 1 8 0 Z" fill="#f2f2f2"/>`,
		text(14, TB - 10, "t", "Edit Tags / 编辑标签", ` opacity=".8"`)
	);
	[4, 5, 6, 7].forEach(n => body.push(badge(marks[n].x, marks[n].y, n)));
	body.push(badge(autoMark.x, autoMark.y, 3));

	const legY = H + 22;
	body.push(...legend(14, legY, [
		[1, "Color swatch", "Opens Zotero's palette; applies to the whole library", "色块：打开 Zotero 调色板，颜色对整个文库生效"],
		[2, "Remove (✕)", "Takes the tag off this item", "移除：从该条目移除标签"],
		[3, "Automatic tag", "Imported from metadata", "自动标签：从元数据导入"],
		[4, "Add button / Enter", "Adds the typed or highlighted tag", "添加按钮 / 回车：添加输入或高亮的标签"],
		[5, "Available tags", "The library's manual tags; typing narrows the list", "可用标签：文库中已有的标签，输入即可筛选"],
		[6, "Already on item (✓)", "Dimmed; skipped by the arrow keys", "已在条目上：显示为灰色，方向键会跳过"],
		[7, "Close / Esc", "Changes are already saved", "关闭 / Esc：修改已即时保存"],
	]));
	writeFileSync(join(OUT, "dialog.svg"), svg(W, legY + 7 * LEG_H + 4,
		"XiTags tag editor / XiTags 标签编辑窗口",
		"The modal editor: item header, current tags with color swatches, add-tag input with suggestions, and a Close button. / 模态编辑窗口：条目标题、带颜色色块的当前标签、带建议列表的添加输入框，以及关闭按钮。",
		body));
}

// ---------------------------------------------------------------------------
// 3. palette.svg
// ---------------------------------------------------------------------------
{
	const W = 460, tile = 22, gap = 6, noneW = 74, PAD = 20;
	const body = [];
	const innerW = PAD + PAL.length * tile + (PAL.length - 1) * gap + 10 + noneW + PAD;
	const boxX = Math.round((W - innerW) / 2), boxY = 40, boxH = tile + PAD;
	body.push(`<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="160%"><feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#000" flood-opacity="0.18"/></filter></defs>`);
	body.push(text(W / 2, 14, "small", "Click a swatch → / 点击色块 →", ` text-anchor="middle"`));
	body.push(rect(boxX, boxY, innerW, boxH, "#fff", 8, ` stroke="rgba(0,0,0,0.25)" filter="url(#sh)"`));
	PAL.forEach((c, i) => {
		const tx = boxX + PAD + i * (tile + gap);
		body.push(rect(tx, boxY + PAD / 2, tile, tile, c, 11, i === 5 ? ` stroke="#1a1a1a" stroke-width="2"` : ""));
	});
	const noneX = boxX + innerW - PAD - noneW;
	body.push(rect(noneX, boxY + PAD / 2, noneW, tile, "none", 11, ` stroke="rgba(0,0,0,0.3)"`));
	body.push(text(noneX + noneW / 2, boxY + PAD / 2 + 15, "c", "No color", ` text-anchor="middle"`));
	// The color tiles end at the 9th; put the badges above the popover, clear of the tiles.
	const tilesMid = boxX + PAD + (PAL.length * tile + (PAL.length - 1) * gap) / 2;
	body.push(badge(tilesMid, boxY - 10, 1));
	body.push(badge(noneX + noneW / 2, boxY - 10, 2));
	const legY = boxY + boxH + 30;
	body.push(...legend(14, legY, [
		[1, "9 colors", "Zotero's built-in tag palette; current color outlined", "Zotero 内置标签调色板，当前颜色带描边"],
		[2, "No color", "Clears the tag's color", "清除该标签的颜色"],
	]));
	body.push(text(14, legY + 2 * LEG_H + 12, "zh", "Library-wide: the same tag changes color everywhere in this library. / 文库级：同一标签在整个文库中同步变色。"));
	writeFileSync(join(OUT, "palette.svg"), svg(W, legY + 2 * LEG_H + 26,
		"XiTags color palette / XiTags 调色板",
		"Zotero's nine tag colors plus a No color button, shown as a popover under a tag's swatch. / Zotero 的九种标签颜色加“无颜色”按钮，以弹出层显示在标签色块下方。",
		body));
}

console.log("docs/*.svg written");
