#!/usr/bin/env node
/**
 * XiTags build script - no dependencies.
 *
 *   node build.mjs            validate + package build/xitags.xpi
 *   node build.mjs --icons    (re)generate the PNG icons only
 *
 * Zotero installs plugins from a zip whose entries live at the archive root
 * (manifest.json, bootstrap.js, prefs.js, content/, skin/, LICENSE ...), so we
 * zip the contents of ./addon plus the repo's LICENSE rather than the folder
 * itself.
 */

import { deflateRawSync, deflateSync } from "node:zlib";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const ADDON = join(ROOT, "addon");
const LICENSE = join(ROOT, "LICENSE");
const BUILD = join(ROOT, "build");
const XPI = join(BUILD, "xitags.xpi");

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

function validate() {
	const required = [
		"manifest.json",
		"bootstrap.js",
		"prefs.js",
		"chrome/content/xitags.js",
		"chrome/content/tagsDialog.xhtml",
		"chrome/content/tagsDialog.js",
		"chrome/content/xitags.css",
		"content/icons/favicon.png",
		"content/icons/favicon@2x.png",
		"content/icons/icon16.png",
	];
	// LICENSE lives at the repo root rather than under addon/, but buildXpi()
	// copies it into the xpi, so it is just as required.
	const missing = [
		...required.filter(f => !existsSync(join(ADDON, f))).map(f => join("addon", f)),
		...(existsSync(LICENSE) ? [] : ["LICENSE"]),
	];
	if (missing.length) {
		throw new Error("Missing required files:\n  " + missing.join("\n  "));
	}

	const manifest = JSON.parse(readFileSync(join(ADDON, "manifest.json"), "utf8"));
	const z = manifest.applications && manifest.applications.zotero;
	if (!z || !z.id) {
		throw new Error("manifest.json: applications.zotero.id is required");
	}
	for (const key of ["name", "version", "description"]) {
		if (!manifest[key]) {
			throw new Error(`manifest.json: "${key}" is required`);
		}
	}

	// Syntax-check every script with the real JS parser so a broken file can
	// never be packaged.
	for (const f of ["bootstrap.js", "chrome/content/xitags.js", "chrome/content/tagsDialog.js"]) {
		execFileSync(process.execPath, ["--check", join(ADDON, f)], { stdio: "inherit" });
	}

	// prefs.js must be syntactically valid too (it calls a global pref()).
	execFileSync(process.execPath, ["--check", join(ADDON, "prefs.js")], { stdio: "inherit" });

	// Syntax is not enough: Zotero runs the plugin in a sandbox that lacks
	// `Components`/`window`/`document`, and swallows any resulting error, so a
	// broken plugin still shows as "enabled" but does nothing. Run the real
	// lifecycle in a reproduction of that sandbox and refuse to package on failure.
	const test = join(ROOT, "test", "sandbox.test.mjs");
	if (existsSync(test)) {
		execFileSync(process.execPath, [test], { stdio: "inherit" });
	}
	else {
		throw new Error("test/sandbox.test.mjs is missing - refusing to build unverified plugin");
	}

	return manifest;
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

// Minimal PNG encoder (8-bit RGBA, no interlace) so we need no image library.
function crc32(buf) {
	let c;
	const table = crc32.table || (crc32.table = (() => {
		const t = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			c = n;
			for (let k = 0; k < 8; k++) {
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			t[n] = c >>> 0;
		}
		return t;
	})());
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const typeBuf = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
	return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(size, pixelAt) {
	const raw = Buffer.alloc((size * 4 + 1) * size);
	for (let y = 0; y < size; y++) {
		raw[y * (size * 4 + 1)] = 0; // filter: none
		for (let x = 0; x < size; x++) {
			const [r, g, b, a] = pixelAt(x, y);
			const o = y * (size * 4 + 1) + 1 + x * 4;
			raw[o] = r;
			raw[o + 1] = g;
			raw[o + 2] = b;
			raw[o + 3] = a;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // colour type: RGBA
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		// PNG requires the IDAT chunk to hold a zlib stream (RFC 1950: a 2-byte
		// header + deflate data + Adler-32 checksum). A raw deflate stream
		// (deflateRawSync) produces a file with valid CRCs that no decoder accepts,
		// so the icon silently fails to render.
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function roundedRectCoverage(px, py, x0, y0, x1, y1, r) {
	// 4x supersampled coverage so the edges are smooth.
	let hit = 0;
	for (let sy = 0; sy < 4; sy++) {
		for (let sx = 0; sx < 4; sx++) {
			const x = px + (sx + 0.5) / 4;
			const y = py + (sy + 0.5) / 4;
			const cx = Math.max(x0 + r, Math.min(x, x1 - r));
			const cy = Math.max(y0 + r, Math.min(y, y1 - r));
			if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && (x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
				hit++;
			}
		}
	}
	return hit / 16;
}

/**
 * Draw the XiTags icon: three stacked, rounded tag chips in Zotero's tag colors
 * (red / green / blue), which reads well at 16-96px.
 */
function drawIcon(size) {
	const u = size / 48; // design unit
	const chips = [
		{ x: 6, y: 8, w: 30, h: 9, color: [255, 102, 102] }, // #FF6666
		{ x: 10, y: 20, w: 32, h: 9, color: [95, 178, 54] }, // #5FB236
		{ x: 6, y: 32, w: 24, h: 9, color: [46, 168, 229] }, // #2EA8E5
	];
	return encodePNG(size, (x, y) => {
		let r = 0;
		let g = 0;
		let b = 0;
		let a = 0;
		for (const c of chips) {
			const cov = roundedRectCoverage(x, y, c.x * u, c.y * u, (c.x + c.w) * u, (c.y + c.h) * u, (c.h / 2) * u);
			if (cov > 0) {
				// Source-over composite.
				const na = cov + a * (1 - cov);
				r = (c.color[0] * cov + r * a * (1 - cov)) / (na || 1);
				g = (c.color[1] * cov + g * a * (1 - cov)) / (na || 1);
				b = (c.color[2] * cov + b * a * (1 - cov)) / (na || 1);
				a = na;
			}
		}
		return [Math.round(r), Math.round(g), Math.round(b), Math.round(a * 255)];
	});
}

function buildIcons() {
	const dir = join(ADDON, "content", "icons");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "favicon.png"), drawIcon(96));
	writeFileSync(join(dir, "favicon@2x.png"), drawIcon(192));
	writeFileSync(join(dir, "icon16.png"), drawIcon(16));
	console.log("icons written to content/icons");
}

// ---------------------------------------------------------------------------
// Zip (store + deflate, no external tools)
// ---------------------------------------------------------------------------

function walk(dir, base = dir, out = []) {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			walk(full, base, out);
		}
		else {
			out.push(relative(base, full).split("\\").join("/"));
		}
	}
	return out;
}

// Every file that goes into the xpi: the addon tree, plus LICENSE at the
// archive root. AGPL section 4 requires the license text to accompany any
// conveyance of the program, so the xpi - which is what users download - has
// to carry it. Entries are { name: archive path, path: file on disk }.
function xpiEntries() {
	const entries = walk(ADDON).map(name => ({ name, path: join(ADDON, name) }));
	entries.push({ name: "LICENSE", path: LICENSE });
	return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function dosDateTime(d) {
	const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
	const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
	return { time, date };
}

function buildXpi(manifest) {
	const files = xpiEntries();
	const now = new Date();
	const { time, date } = dosDateTime(now);
	const local = [];
	const central = [];
	let offset = 0;

	for (const { name, path } of files) {
		const data = readFileSync(path);
		const compressed = deflateRawSync(data, { level: 9 });
		const useDeflate = compressed.length < data.length;
		const stored = useDeflate ? compressed : data;
		const method = useDeflate ? 8 : 0;
		const crc = crc32(data);
		const nameBuf = Buffer.from(name, "utf8");

		const lfh = Buffer.alloc(30);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(20, 4); // version needed
		lfh.writeUInt16LE(0x0800, 6); // UTF-8 names
		lfh.writeUInt16LE(method, 8);
		lfh.writeUInt16LE(time, 10);
		lfh.writeUInt16LE(date, 12);
		lfh.writeUInt32LE(crc, 14);
		lfh.writeUInt32LE(stored.length, 18);
		lfh.writeUInt32LE(data.length, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		lfh.writeUInt16LE(0, 28);
		local.push(lfh, nameBuf, stored);

		const cdh = Buffer.alloc(46);
		cdh.writeUInt32LE(0x02014b50, 0);
		cdh.writeUInt16LE(20, 4);
		cdh.writeUInt16LE(20, 6);
		cdh.writeUInt16LE(0x0800, 8);
		cdh.writeUInt16LE(method, 10);
		cdh.writeUInt16LE(time, 12);
		cdh.writeUInt16LE(date, 14);
		cdh.writeUInt32LE(crc, 16);
		cdh.writeUInt32LE(stored.length, 20);
		cdh.writeUInt32LE(data.length, 24);
		cdh.writeUInt16LE(nameBuf.length, 28);
		cdh.writeUInt16LE(0, 30);
		cdh.writeUInt16LE(0, 32);
		cdh.writeUInt16LE(0, 34);
		cdh.writeUInt16LE(0, 36);
		cdh.writeUInt32LE(0, 38);
		cdh.writeUInt32LE(offset, 42);
		central.push(cdh, nameBuf);

		offset += lfh.length + nameBuf.length + stored.length;
	}

	const centralBuf = Buffer.concat(central);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(files.length, 8);
	eocd.writeUInt16LE(files.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	mkdirSync(BUILD, { recursive: true });
	writeFileSync(XPI, Buffer.concat([...local, centralBuf, eocd]));
	return { files: files.length, bytes: statSync(XPI).size };
}

// ---------------------------------------------------------------------------

const args = new Set(process.argv.slice(2));
// Icons are cheap to regenerate and must exist before validation runs.
buildIcons();
if (!args.has("--icons")) {
	const manifest = validate();
	const { files, bytes } = buildXpi(manifest);
	console.log(`Built ${relative(ROOT, XPI)}  (${manifest.name} ${manifest.version}, ${files} files, ${(bytes / 1024).toFixed(1)} KB)`);
}
