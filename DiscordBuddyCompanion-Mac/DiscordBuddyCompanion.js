// DiscordBuddy Companion for macOS
// Companion app for the DiscordBuddy WoW addon. Runs with JavaScript for
// Automation, which is built into macOS (no installs needed):
//     osascript -l JavaScript DiscordBuddyCompanion.js
//
// WoW addons cannot make web requests. When something happens, the addon takes
// a tagged "marker" screenshot (a grid of coloured blocks that encodes the
// message), then a clean screenshot. This script:
//   * finds World of Warcraft and every game version in it
//   * watches each version's Screenshots folder
//   * decodes and deletes marker screenshots
//   * reads the Discord webhook you saved in the addon's settings
//     (WTF/Account/<account>/SavedVariables/DiscordBuddy.lua)
//   * posts the message with the clean screenshot to that webhook
//   * after each weekly reset, posts the weekly recap the addon saved
//
// It never reads game memory, never sends anything anywhere except a
// discord.com webhook URL, never runs code from the game folder, and never
// sends a screenshot unless the addon tagged it.
//
// Log: ~/Library/Application Support/DiscordBuddy/companion.log
// Optional settings: ~/Library/Application Support/DiscordBuddy/settings.json
//     { "wowPaths": ["/Volumes/Games/World of Warcraft"] }

'use strict';

var VERSION = '1.3.1';

// =============================================================================
// Platform-independent logic (also tested in Node)
// =============================================================================

var BLOCK_FRAC = 0.012;
// v4 (addon 1.1+): 64 columns, 8-bit length, red-blue-green signature
// v3 (addon 1.0):  40 columns, 7-bit length, red-green-blue signature
var FORMATS = [
    { name: 'v4', cols: 64, lengthBits: 8, signature: [[255, 0, 0], [0, 0, 255], [0, 255, 0]] },
    { name: 'v3', cols: 40, lengthBits: 7, signature: [[255, 0, 0], [0, 255, 0], [0, 0, 255]] }
];

var WEEK = 604800;
var MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

// Average colour of block `index`. geom = {x, y, s}: the marker's top-left
// corner and block size in pixels. pixel(x, y) -> [r, g, b] in 0..255.
// Samples a 3x3 grid inside the block.
function blockColor(pixel, width, height, index, cols, geom) {
    var s = geom.s;
    var col = index % cols, row = Math.floor(index / cols);
    var cx = geom.x + (col + 0.5) * s, cy = geom.y + (row + 0.5) * s;
    var r = Math.max(1, Math.floor(s * 0.25));
    var sum = [0, 0, 0], n = 0;
    for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
            var x = Math.floor(cx + dx * r), y = Math.floor(cy + dy * r);
            if (x < 0 || y < 0 || x >= width || y >= height) continue;
            var p = pixel(x, y);
            sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; n++;
        }
    }
    if (n === 0) return [-999, -999, -999];
    return [sum[0] / n, sum[1] / n, sum[2] / n];
}

function utf8Decode(bytes) {
    var out = '', i = 0;
    while (i < bytes.length) {
        var b = bytes[i++], cp;
        if (b < 0x80) cp = b;
        else if (b >= 0xF0) cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        else if (b >= 0xE0) cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        else if (b >= 0xC0) cp = ((b & 31) << 6) | (bytes[i++] & 63);
        else cp = 0xFFFD;
        out += String.fromCodePoint(cp || 0xFFFD);
    }
    return out;
}

function isRed(p) { return p[0] > 170 && p[1] < 90 && p[2] < 90; }

// Returns {format, key, message, test, cleanFollows, geom} or null.
// The marker sits at the top-left of the game's UI area. Usually that is the
// image's top-left corner, but on Macs with a notch (and some window setups)
// the UI area starts lower, so if the fast path fails we look for it.
function decodeMarker(pixel, width, height) {
    if (height < 100) return null;
    var strip = decodeStrip(pixel, width, height);
    if (strip) return strip;
    var r = decodeAt(pixel, width, height, { x: 0, y: 0, s: BLOCK_FRAC * height });
    if (r) return r;
    var boxes = findRedBlocks(pixel, width, height, 6);
    for (var j = 0; j < boxes.length; j++) {
        var box = boxes[j];
        var x0 = box.x0 <= 2 ? 0 : box.x0, y0 = box.y0 <= 2 ? 0 : box.y0;
        // Block size is 1.2% of the UI area's height; the UI area normally
        // runs to the bottom of the image.
        var cands = [BLOCK_FRAC * (height - y0)];
        var measured = box.x1 - box.x0 + 1;
        for (var d = 0; d <= 12; d++) {
            cands.push(measured + d * 0.1);
            if (d) cands.push(measured - d * 0.1);
        }
        for (var i = 0; i < cands.length; i++) {
            if (cands[i] < 3) continue;
            r = decodeAt(pixel, width, height, { x: x0, y: y0, s: cands[i] });
            if (r) return r;
        }
    }
    return null;
}

// Square-ish red blocks in the top-left area (where the marker's first block
// can be), in scan order: the left edge first, then a coarse grid.
function findRedBlocks(pixel, width, height, max) {
    var maxY = Math.floor(height * 0.4), maxX = Math.floor(width * 0.5);
    var minS = Math.max(3, Math.floor(BLOCK_FRAC * height * 0.6));
    var maxS = BLOCK_FRAC * height * 1.6;
    var out = [];
    function inside(x, y) {
        for (var i = 0; i < out.length; i++) {
            var b = out[i];
            if (x >= b.x0 - 1 && x <= b.x1 + 1 && y >= b.y0 - 1 && y <= b.y1 + 1) return true;
        }
        return false;
    }
    function tryAt(x, y) {
        if (inside(x, y) || !isRed(pixel(x, y))) return false;
        var b = redBox(pixel, width, height, x, y);
        if (!b) return false;
        var bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
        out.push(b);      // remembered even if rejected, so it is not walked again
        b.ok = bw >= minS && bw <= maxS && bh >= bw * 0.6 && bh <= bw * 1.6;
        return out.length >= max * 3;
    }
    var x, y, step = Math.max(1, Math.floor(minS / 3));
    var cols = [Math.floor(minS / 2), 1];
    for (var c = 0; c < cols.length; c++) {
        for (y = 0; y < maxY; y += step) if (tryAt(cols[c], y)) break;
    }
    var g = Math.max(2, Math.floor(minS * 0.8));
    outer:
    for (y = 0; y < maxY; y += g) {
        for (x = 0; x < maxX; x += g) if (tryAt(x, y)) break outer;
    }
    return out.filter(function (b) { return b.ok; }).slice(0, max);
}

// Bounds of the red block containing (x, y).
function redBox(pixel, width, height, x, y) {
    var x0 = x, x1 = x, y0 = y, y1 = y;
    while (x0 > 0 && isRed(pixel(x0 - 1, y))) x0--;
    while (x1 < width - 1 && isRed(pixel(x1 + 1, y))) x1++;
    var mx = Math.floor((x0 + x1) / 2);
    while (y0 > 0 && isRed(pixel(mx, y0 - 1))) y0--;
    while (y1 < height - 1 && isRed(pixel(mx, y1 + 1))) y1++;
    // re-measure the width through the middle of the block
    var my = Math.floor((y0 + y1) / 2);
    x0 = mx; x1 = mx;
    while (x0 > 0 && isRed(pixel(x0 - 1, my))) x0--;
    while (x1 < width - 1 && isRed(pixel(x1 + 1, my))) x1++;
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    return { x0: x0, x1: x1, y0: y0, y1: y1 };
}

function decodeAt(pixel, width, height, geom) {
    for (var f = 0; f < FORMATS.length; f++) {
        var r = decodeFormat(pixel, width, height, FORMATS[f], geom);
        if (r) return r;
    }
    return null;
}

function decodeFormat(pixel, width, height, fmt, geom) {
    var i, k;
    for (i = 0; i < fmt.signature.length; i++) {
        var c = blockColor(pixel, width, height, i, fmt.cols, geom);
        for (k = 0; k < 3; k++) {
            if (Math.abs(c[k] - fmt.signature[i][k]) > 70) return null;
        }
    }
    var pos = fmt.signature.length, bad = false;
    function read(bits) {
        var v = 0;
        for (var b = 0; b < bits; b++) {
            var c = blockColor(pixel, width, height, pos++, fmt.cols, geom);
            var lum = (c[0] + c[1] + c[2]) / 3;
            if (lum > 70 && lum < 185) { bad = true; return 0; }
            v = v * 2 + (lum >= 128 ? 1 : 0);
        }
        return v;
    }
    var test = read(1) === 1;
    var length = read(fmt.lengthBits);
    var flags = read(8);
    if (bad || length < 1) return null;
    var bytes = [], sum = length + flags;
    for (i = 0; i < length && !bad; i++) {
        var byte = read(8);
        bytes.push(byte);
        sum += byte;
    }
    var checksum = read(8);
    if (bad || (sum % 256) !== checksum) return null;
    var payload = utf8Decode(bytes);
    var sep = payload.indexOf('\x1f');
    if (sep < 1) return null;
    return {
        format: fmt.name,
        key: payload.substring(0, sep),
        message: payload.substring(sep + 1),
        test: test,
        cleanFollows: (flags & 1) === 1,
        geom: { x: geom.x, y: geom.y, s: Math.round(geom.s * 100) / 100 }
    };
}

// ---- Marker format v5 (addon 1.2+): a thin strip saved as a lossless PNG ----
// Blocks are ~3 screen pixels. Row 0: red, blue, green, then a white/black
// clock (one block each, starting white), then red and blue end blocks. The
// clock gives the exact centre of every column. Rows 1+ (as wide as row 0
// without the final blue block): the same bits as v4.
function pixelClass(p) {
    var r = p[0], g = p[1], b = p[2];
    if (r > 170 && g < 90 && b < 90) return 'R';
    if (b > 170 && r < 90 && g < 90) return 'B';
    if (g > 170 && r < 90 && b < 90) return 'G';
    var mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    if (mn > 185) return 'W';
    if (mx < 70) return 'K';
    return 'O';
}

// Reads row y into runs of the same class: [{c, a, z}] (a..z inclusive).
function rowRuns(pixel, width, y, maxX) {
    var runs = [], cur = null;
    for (var x = 0; x < maxX && x < width; x++) {
        var c = pixelClass(pixel(x, y));
        if (cur && cur.c === c) { cur.z = x; continue; }
        cur = { c: c, a: x, z: x };
        runs.push(cur);
    }
    return runs;
}

// Given the runs of row 0, returns the column centres or null.
function stripColumns(runs) {
    var i = 0;
    while (i < runs.length && runs[i].c !== 'R') i++;
    if (i >= runs.length) return null;
    var want = ['R', 'B', 'G'], centers = [], next = 'W', clocks = 0;
    for (; i < runs.length; i++) {
        var r = runs[i], len = r.z - r.a + 1;
        if (r.c === 'O') {
            if (len > 1) return null;       // only 1-pixel blends between blocks
            continue;
        }
        if (len > 8) return null;
        if (centers.length < 3) {
            if (r.c !== want[centers.length]) return null;
            centers.push((r.a + r.z) / 2);
            continue;
        }
        if (r.c === 'R') {                  // end: red, then blue
            if (clocks < 8) return null;
            for (var j = i + 1; j < runs.length; j++) {
                if (runs[j].c === 'O' && runs[j].z === runs[j].a) continue;
                if (runs[j].c !== 'B') return null;
                centers.push((r.a + r.z) / 2);
                return centers;
            }
            return null;
        }
        if (r.c !== next) return null;
        centers.push((r.a + r.z) / 2);
        clocks++;
        next = next === 'W' ? 'K' : 'W';
    }
    return null;
}

function decodeStrip(pixel, width, height) {
    var maxY = Math.min(height - 1, Math.floor(height * 0.25));
    var xs = [1, 2, 0, 3];
    for (var xi = 0; xi < xs.length; xi++) {
        var x = xs[xi];
        if (x >= width) continue;
        for (var y = 0; y <= maxY; y++) {
            if (pixelClass(pixel(x, y)) !== 'R') continue;
            var y0 = y, y1 = y;
            while (y1 + 1 < height && pixelClass(pixel(x, y1 + 1)) === 'R') y1++;
            y = y1;
            if (y1 - y0 + 1 > 8) continue;
            var yc = Math.round((y0 + y1) / 2);
            var cols = stripColumns(rowRuns(pixel, width, yc, width));
            if (!cols) continue;
            var r = readStrip(pixel, width, height, cols, (y0 + y1) / 2);
            if (r) return r;
        }
    }
    return null;
}

function readStrip(pixel, width, height, cols, yc) {
    var C = cols.length;
    var p = (cols[C - 1] - cols[0]) / (C - 1);
    var pos = 0, bad = false;
    function read(bits) {
        var v = 0;
        for (var b = 0; b < bits; b++) {
            var row = 1 + Math.floor(pos / C), col = pos % C;
            pos++;
            var x = Math.round(cols[col]), y = Math.round(yc + row * p);
            if (y >= height) { bad = true; return 0; }
            var c = pixel(x, y);
            var lum = (c[0] + c[1] + c[2]) / 3;
            if (lum > 70 && lum < 185) { bad = true; return 0; }
            v = v * 2 + (lum >= 128 ? 1 : 0);
        }
        return v;
    }
    var test = read(1) === 1;
    var length = read(8);
    var flags = read(8);
    if (bad || length < 1) return null;
    var bytes = [], sum = length + flags;
    for (var i = 0; i < length && !bad; i++) {
        var byte = read(8);
        bytes.push(byte);
        sum += byte;
    }
    var checksum = read(8);
    if (bad || (sum % 256) !== checksum) return null;
    var payload = utf8Decode(bytes);
    var sep = payload.indexOf('\x1f');
    if (sep < 1) return null;
    return {
        format: 'v5', key: payload.substring(0, sep), message: payload.substring(sep + 1),
        test: test, cleanFollows: (flags & 1) === 1,
        geom: { x: Math.round(cols[0]), y: Math.round(yc), s: Math.round(p * 100) / 100, cols: C }
    };
}

function luaUnescape(s) {
    return s.replace(/\\(\d{1,3}|.)/g, function (m, e) {
        switch (e) {
            case 'n': return '\n';
            case 't': return '\t';
            case 'r': return '\r';
            case '"': return '"';
            case "'": return "'";
            case '\\': return '\\';
        }
        if (/^\d+$/.test(e)) return String.fromCharCode(parseInt(e, 10));
        return e;
    });
}

function validWebhook(url) {
    if (!url) return null;
    var m = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/(\d{15,25})\/([A-Za-z0-9_-]{30,100})$/.exec(String(url).trim());
    if (!m) return null;
    return 'https://discord.com/api/webhooks/' + m[1] + '/' + m[2];
}

// Parse one DiscordBuddy.lua SavedVariables file (plain text matching, never executed).
function parseSettings(text) {
    var out = { webhook: null, enabled: true, recapEnabled: true, recaps: {}, discordId: null, pingMe: false };
    var m = /\["webhook"\]\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    if (m) out.webhook = validWebhook(luaUnescape(m[1]));
    var id = /\["discordId"\]\s*=\s*"(\d{17,20})"/.exec(text);
    if (id) out.discordId = id[1];
    if (/\["pingMe"\]\s*=\s*true/.test(text)) out.pingMe = true;
    if (/\["enabled"\]\s*=\s*false/.test(text)) out.enabled = false;
    if (/\["recapEnabled"\]\s*=\s*false/.test(text)) out.recapEnabled = false;
    var block = /\["recaps"\]\s*=\s*\{([\s\S]*?)\n\}/.exec(text);
    if (block) {
        var re = /\[(\d+)\]\s*=\s*"((?:[^"\\]|\\.)*)"/g, r;
        while ((r = re.exec(block[1])) !== null) out.recaps[r[1]] = luaUnescape(r[2]);
    }
    return out;
}

var EMOJI = {
    level: [0x1F389], maxlevel: [0x1F3C6], profession: [0x1F6E0, 0xFE0F], reputation: [0x1F91D],
    loot: [0x1F48E], rare: [0x2B50], elite: [0x1F4AA], pvpkill: [0x1F5E1, 0xFE0F], boss: [0x1F409], gold: [0x1F4B0], death: [0x1F480],
    legacy: [0x1F4DC], pvp: [0x2694, 0xFE0F], title: [0x1F3F7, 0xFE0F], recap: [0x1F4C5]
};

function emoji(key) {
    var codes = EMOJI[key];
    return codes ? String.fromCodePoint.apply(null, codes) : '';
}

function defuseMentions(s) {
    return s.replace(/@(everyone|here)/g, '@​$1');
}

// The addon sends the finished message; only make it safe and add the emoji.
function formatPost(key, message, isTest) {
    var msg = defuseMentions(message);
    var e = emoji(key);
    if (e) msg += ' ' + e;
    if (isTest) msg = '[test] ' + msg;
    return msg.length > 1900 ? msg.substring(0, 1900) + '...' : msg;
}

function splitMessage(text, max) {
    var chunks = [], cur = '';
    text.split('\n').forEach(function (line) {
        if (cur.length + line.length + 1 > max && cur) { chunks.push(cur.replace(/\s+$/, '')); cur = ''; }
        cur += line + '\n';
    });
    if (cur.trim()) chunks.push(cur.replace(/\s+$/, ''));
    return chunks;
}

// Should the recap for the week starting `ws` be posted now?
// A week's recap posts once the game has saved after the reset (so the last
// session is in it). Without that save it waits 2 hours, or up to a day while
// WoW is still running (the player may be playing through the reset).
function recapDue(ws, nowSec, savedSec, wowRunning) {
    var weekEnd = ws + WEEK;
    if (nowSec < weekEnd) return false;                       // week not over
    if (nowSec > weekEnd + 14 * 86400) return false;           // too old
    if (savedSec < weekEnd) {
        if (nowSec < weekEnd + 2 * 3600) return false;
        if (wowRunning && nowSec < weekEnd + 86400) return false;
    }
    return true;
}

// mentionId: the player's own Discord user ID (from /buddy), shown as their
// @name. Only that user can be mentioned; they're notified only with pingMe.
function discordPayload(content, withImage, mentionId, ping) {
    var mentions = { parse: [] };
    if (typeof mentionId === 'string' && /^\d{17,20}$/.test(mentionId)) {
        content = '<@' + mentionId + '> ' + content;
        mentions.users = ping ? [mentionId] : [];
    }
    var p = { username: 'Buddy', content: content, allowed_mentions: mentions };
    if (withImage) p.attachments = [{ id: 0, filename: 'ding.jpg' }];
    return p;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        decodeMarker: decodeMarker, blockColor: blockColor, luaUnescape: luaUnescape, validWebhook: validWebhook,
        parseSettings: parseSettings, formatPost: formatPost, splitMessage: splitMessage, recapDue: recapDue,
        discordPayload: discordPayload, emoji: emoji, FORMATS: FORMATS,
        findRedBlocks: findRedBlocks, redBox: redBox, decodeStrip: decodeStrip
    };
}

// =============================================================================
// macOS layer (JavaScript for Automation)
// =============================================================================

function run(argv) {
    ObjC.import('Foundation');
    ObjC.import('AppKit');
    var app = Application.currentApplication();
    app.includeStandardAdditions = true;
    var fm = $.NSFileManager.defaultManager;

    var HOME = ObjC.unwrap($.NSHomeDirectory());
    var APP_DIR = HOME + '/Library/Application Support/DiscordBuddy';
    var LOG = APP_DIR + '/companion.log';
    var STATE = APP_DIR + '/state.json';
    var SETTINGS = APP_DIR + '/settings.json';
    var PIDFILE = APP_DIR + '/companion.pid';
    var TMP = APP_DIR + '/tmp';
    var POLL = 0.5, CLEAN_TIMEOUT = 10, MIN_GAP = 2, RECAP_EVERY = 300;

    // ---- small helpers ------------------------------------------------------
    function q(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
    function sh(cmd) { return app.doShellScript(cmd); }
    function now() { return Date.now() / 1000; }
    function exists(p) { return fm.fileExistsAtPath(p); }
    function isDir(p) {
        var d = Ref();
        return fm.fileExistsAtPathIsDirectory(p, d) && d[0];
    }
    function mkdirs(p) { fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(p, true, $(), $()); }
    function list(p) {
        var a = fm.contentsOfDirectoryAtPathError(p, $());
        var r = ObjC.deepUnwrap(a);
        return Array.isArray(r) ? r : [];
    }
    function attrs(p) {
        var a = fm.attributesOfItemAtPathError(p, $());
        if (!a || a.isNil()) return null;
        return {
            mtime: a.objectForKey('NSFileModificationDate').timeIntervalSince1970,
            size: ObjC.unwrap(a.objectForKey('NSFileSize'))
        };
    }
    function readText(p) {
        var s = $.NSString.stringWithContentsOfFileEncodingError(p, $.NSUTF8StringEncoding, $());
        return (s && !s.isNil()) ? ObjC.unwrap(s) : null;
    }
    function writeText(p, text) {
        $(text).writeToFileAtomicallyEncodingError(p, true, $.NSUTF8StringEncoding, $());
    }
    function remove(p) { fm.removeItemAtPathError(p, $()); }
    function realPath(p) {
        try { return ObjC.unwrap($(p).stringByResolvingSymlinksInPath) || p; } catch (e) { return p; }
    }

    function log(msg) {
        var d = new Date();
        function z(n) { return (n < 10 ? '0' : '') + n; }
        var line = '[' + d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + ' ' +
            z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds()) + '] ' + msg;
        try {
            var a = attrs(LOG);
            if (a && a.size > 1024 * 1024) { remove(LOG + '.old'); fm.moveItemAtPathToPathError(LOG, LOG + '.old', $()); }
            var old = readText(LOG) || '';
            writeText(LOG, old + line + '\n');
        } catch (e) { }
        console.log(line);
    }

    mkdirs(APP_DIR);
    mkdirs(TMP);

    // ---- diagnostic mode: osascript -l JavaScript DiscordBuddyCompanion.js --check <image> ... ----
    if (argv && argv.length && argv[0] === '--check') {
        var lines = [];
        argv.slice(1).forEach(function (f) {
            var m = null, err = '';
            lastImageInfo = null;
            try { m = readMarker(f); } catch (e) { err = String(e); }
            lines.push(f.replace(/^.*\//, '') + ': ' + (m ? 'MARKER ' + m.format + ' at ' + JSON.stringify(m.geom) + ' ' + m.key + ' -> ' + m.message
                : 'no marker ' + JSON.stringify(lastImageInfo) + (err ? ' error: ' + err : '')));
        });
        return lines.join('\n');
    }

    // ---- single instance ----------------------------------------------------
    var myPid = $.NSProcessInfo.processInfo.processIdentifier;
    var otherPid = parseInt(readText(PIDFILE) || '', 10);
    if (otherPid && otherPid !== myPid) {
        try {
            var cmdline = sh('ps -p ' + otherPid + ' -o command=');
            if (cmdline.indexOf('DiscordBuddyCompanion') >= 0) {
                log('DiscordBuddy Companion is already running; this copy will exit.');
                return;
            }
        } catch (e) { /* not running */ }
    }
    writeText(PIDFILE, String(myPid));

    // ---- finding WoW --------------------------------------------------------
    function wowRoots() {
        var cands = [];
        var s = readText(SETTINGS);
        if (s) {
            try { (JSON.parse(s).wowPaths || []).forEach(function (p) { cands.push(String(p)); }); }
            catch (e) { log("Couldn't read settings.json: " + e); }
        }
        cands.push('/Applications/World of Warcraft', HOME + '/Applications/World of Warcraft');
        list('/Volumes').forEach(function (v) {
            cands.push('/Volumes/' + v + '/World of Warcraft', '/Volumes/' + v + '/Applications/World of Warcraft');
        });
        var seen = {}, roots = [];
        cands.forEach(function (c) {
            c = c.replace(/\/+$/, '');
            if (/\/_.+_$/.test(c)) c = c.replace(/\/[^\/]+$/, '');
            if (!isDir(c)) return;
            var real = realPath(c);      // /Volumes/Macintosh HD/Applications == /Applications
            if (!seen[real.toLowerCase()]) { seen[real.toLowerCase()] = true; roots.push(real); }
        });
        return roots;
    }

    function flavors() {
        var out = [];
        wowRoots().forEach(function (root) {
            list(root).forEach(function (name) {
                if (!/^_.+_$/.test(name)) return;
                var path = root + '/' + name;
                if (!isDir(path + '/Interface/AddOns/DiscordBuddy')) return;
                out.push({ name: name, path: path, shots: path + '/Screenshots' });
            });
        });
        return out;
    }

    // ---- settings -----------------------------------------------------------
    function accountSettings(flavorPath) {
        var res = [];
        var root = flavorPath + '/WTF/Account';
        list(root).forEach(function (acct) {
            var f = root + '/' + acct + '/SavedVariables/DiscordBuddy.lua';
            var a = exists(f) && attrs(f);
            if (!a) return;
            var text = readText(f);
            if (!text) return;
            var s = parseSettings(text);
            s.account = acct;
            s.saved = a.mtime;
            res.push(s);
        });
        res.sort(function (a, b) { return b.saved - a.saved; });   // most recently saved first
        return res;
    }

    // ---- images -------------------------------------------------------------
    function readMarker(path) {
        var data = $.NSData.dataWithContentsOfFile(path);
        if (!data || data.isNil()) return null;
        var rep = $.NSBitmapImageRep.imageRepWithData(data);
        if (!rep || rep.isNil()) return null;
        var w = rep.pixelsWide, h = rep.pixelsHigh;
        var cs = $.NSColorSpace.sRGBColorSpace;
        lastImageInfo = { w: w, h: h };
        var cache = {};
        function pixel(x, y) {
            var key = y * w + x;
            if (cache[key]) return cache[key];
            var out = [0, 0, 0];
            var c = rep.colorAtXY(x, y);
            if (c && !c.isNil()) {
                var rgb = c.colorUsingColorSpace(cs);
                if (rgb && !rgb.isNil()) out = [rgb.redComponent * 255, rgb.greenComponent * 255, rgb.blueComponent * 255];
            }
            cache[key] = out;
            return out;
        }
        var found = decodeMarker(pixel, w, h);
        if (!found) {
            var b = [0, 1, 2].map(function (i) {
                return blockColor(pixel, w, h, i, 64, { x: 0, y: 0, s: BLOCK_FRAC * h }).map(function (v) { return Math.round(v); }).join(',');
            });
            lastImageInfo.blocks = b.join(' / ');
            var reds = findRedBlocks(pixel, w, h, 3);
            lastImageInfo.red = reds.length ? reds.map(function (r) { return r.x0 + ',' + r.y0 + ' ' + (r.x1 - r.x0 + 1) + 'x' + (r.y1 - r.y0 + 1); }).join(' / ') : 'none';
        }
        return found;
    }
    var lastImageInfo = null;

    // Prepare tmp/ding.jpg for upload; returns its path or null.
    function uploadImage(path) {
        var out = TMP + '/ding.jpg';
        remove(out);
        var a = attrs(path);
        var isJpeg = /\.jpe?g$/i.test(path);
        try {
            if (isJpeg && a && a.size <= MAX_UPLOAD_BYTES) {
                fm.copyItemAtPathToPathError(path, out, $());
            } else {
                sh('/usr/bin/sips -s format jpeg -s formatOptions 85 ' + q(path) + ' --out ' + q(out) + ' >/dev/null');
                var size = attrs(out) && attrs(out).size, maxDim = 3840;
                while (size > MAX_UPLOAD_BYTES && maxDim > 900) {
                    maxDim = Math.floor(maxDim * 0.75);
                    sh('/usr/bin/sips -Z ' + maxDim + ' ' + q(out) + ' >/dev/null');
                    size = attrs(out).size;
                }
            }
            return exists(out) ? out : null;
        } catch (e) {
            log("Couldn't prepare the screenshot, posting text only: " + e);
            return null;
        }
    }

    // ---- Discord --------------------------------------------------------------
    function sendDiscord(webhook, content, imagePath, mention) {
        var payloadFile = TMP + '/payload.json', respFile = TMP + '/response.txt';
        writeText(payloadFile, JSON.stringify(discordPayload(content, !!imagePath,
            mention && mention.discordId, mention && mention.pingMe)));
        var cmd = '/usr/bin/curl -sS --max-time 30 -A ' + q('DiscordBuddyCompanion/' + VERSION + ' (macOS)') +
            ' -o ' + q(respFile) + ' -w "%{http_code}"' +
            ' -F ' + q('payload_json=<' + payloadFile + ';type=application/json');
        if (imagePath) cmd += ' -F ' + q('files[0]=@' + imagePath + ';type=image/jpeg;filename=ding.jpg');
        cmd += ' ' + q(webhook + '?wait=true');
        for (var attempt = 1; attempt <= 4; attempt++) {
            var code = 0;
            try { code = parseInt(sh(cmd), 10); }
            catch (e) { log('Network error: ' + e); delay(3); continue; }
            if (code >= 200 && code < 300) return true;
            var body = readText(respFile) || '';
            if (code === 429) {
                var wait = 2;
                try { wait = Number(JSON.parse(body).retry_after) || 2; } catch (e) { }
                log('Discord rate limit; retrying in ' + wait.toFixed(1) + 's');
                delay(Math.min(Math.max(wait, 0.5), 30));
                continue;
            }
            if (code === 401 || code === 404) {
                log("Discord says this webhook doesn't exist (HTTP " + code + '). Set a new one with /buddy in game.');
            } else {
                log('Discord rejected the post: HTTP ' + code + ' ' + body.substring(0, 200));
            }
            return false;
        }
        log('Gave up posting after several attempts.');
        return false;
    }

    var lastPost = 0;
    function publish(marker, settings, imagePath) {
        var since = now() - lastPost;
        if (since < MIN_GAP) delay(MIN_GAP - since);
        var content = formatPost(marker.key, marker.message, marker.test);
        var img = imagePath ? uploadImage(imagePath) : null;
        lastPost = now();
        if (sendDiscord(settings.webhook, content, img, settings)) {
            log('Posted ' + marker.key + (img ? ' with screenshot' : ''));
        }
    }

    // ---- weekly recap -------------------------------------------------------
    function loadPosted() {
        try { return JSON.parse(readText(STATE) || '{}').posted || []; } catch (e) { return []; }
    }
    function savePosted(list) {
        writeText(STATE, JSON.stringify({ posted: list.slice(-100) }));
    }

    function wowRunning() {
        try { return sh('/usr/bin/pgrep -if "World of Warcraft" >/dev/null && echo yes || echo no') === 'yes'; }
        catch (e) { return false; }
    }

    function recapCheck(fls) {
        var posted = loadPosted(), changed = false, t = now(), running = null;
        fls.forEach(function (fl) {
            accountSettings(fl.path).forEach(function (acct) {
                if (!acct.recapEnabled || !acct.webhook) return;
                Object.keys(acct.recaps).sort().forEach(function (wsKey) {
                    var ws = parseInt(wsKey, 10);
                    if (t < ws + WEEK) return;
                    if (acct.saved < ws + WEEK && running === null) running = wowRunning();
                    if (!recapDue(ws, t, acct.saved, running)) return;
                    var id = fl.name + '|' + acct.account + '|' + ws;
                    if (posted.indexOf(id) >= 0) return;
                    var ok = true;
                    splitMessage(acct.recaps[wsKey], 1850).forEach(function (chunk, i) {
                        if (!ok) return;
                        var msg = defuseMentions(i === 0 ? emoji('recap') + ' ' + chunk : chunk);
                        if (!sendDiscord(acct.webhook, msg, null, i === 0 ? acct : null)) ok = false;
                        delay(1.2);
                    });
                    if (ok) {
                        posted.push(id); changed = true;
                        log('Posted weekly recap for the week starting ' + new Date(ws * 1000).toDateString() + ' [' + fl.name + ']');
                    }
                });
            });
        });
        if (changed) savePosted(posted);
    }

    // ---- watching -----------------------------------------------------------
    function shotFiles(dir) {
        return list(dir).filter(function (n) { return /\.(jpe?g|png|bmp|tga)$/i.test(n); }).sort()
            .map(function (n) { return dir + '/' + n; });
    }

    function waitReady(path) {
        var last = -1;
        for (var i = 0; i < 20; i++) {
            var a = attrs(path);
            if (a && a.size > 0 && a.size === last) return true;
            last = a ? a.size : -1;
            delay(0.25);
        }
        return false;
    }

    log('DiscordBuddy Companion ' + VERSION + ' (macOS) started.');
    var fls = [], watch = {}, pending = null, nextScan = 0, nextRecap = now() + 30, noneWarned = false;

    while (true) {
        if (now() >= nextScan) {
            fls = flavors();
            fls.forEach(function (fl) {
                if (watch[fl.path]) return;
                if (!isDir(fl.shots)) mkdirs(fl.shots);
                var seen = {};
                shotFiles(fl.shots).forEach(function (f) { seen[f] = true; });
                watch[fl.path] = { seen: seen, stamp: -1 };
                var s = accountSettings(fl.path)[0];
                log('Watching ' + fl.name + ' (' + (s && s.webhook ? 'webhook set' : 'no webhook saved yet - type /buddy in game') + '): ' + fl.shots);
            });
            if (fls.length === 0 && !noneWarned) {
                noneWarned = true;
                log('No WoW game folder with DiscordBuddy installed found yet; will keep checking every minute.');
            }
            if (fls.length > 0) noneWarned = false;
            nextScan = now() + 60;
        }

        fls.forEach(function (fl) {
            var w = watch[fl.path];
            var a = attrs(fl.shots);
            if (!a) return;
            if (a.mtime === w.stamp && !pending) return;
            w.stamp = a.mtime;
            shotFiles(fl.shots).forEach(function (file) {
                if (w.seen[file]) return;
                w.seen[file] = true;
                if (!waitReady(file)) return;
                var marker = null;
                lastImageInfo = null;
                try { marker = readMarker(file); } catch (e) { log("Couldn't read " + file + ': ' + e); }
                var shortName = file.replace(/^.*\//, '');
                if (!marker) {
                    log('New screenshot ' + shortName + ': no marker' + (lastImageInfo
                        ? ' (' + lastImageInfo.w + 'x' + lastImageInfo.h + ', first blocks ' + (lastImageInfo.blocks || '?') + ', red ' + (lastImageInfo.red || '?') + ')'
                        : ' (could not open image)') + (pending ? ' - used as the clean shot' : ''));
                }
                if (marker) {
                    if (pending) { var p0 = pending; pending = null; publish(p0.marker, p0.settings, null); }
                    log('Marker: ' + marker.key + (marker.test ? ' (test)' : '') + ' [' + fl.name + '] at ' + JSON.stringify(marker.geom));
                    remove(file);
                    var settings = accountSettings(fl.path)[0];
                    if (!settings || !settings.webhook) {
                        log('No valid webhook saved. In game: /buddy, paste the webhook, click Set, then Save & Reload.');
                        return;
                    }
                    if (marker.cleanFollows) {
                        pending = { flavor: fl.path, marker: marker, settings: settings, deadline: now() + CLEAN_TIMEOUT };
                    } else {
                        publish(marker, settings, null);
                    }
                } else if (pending && pending.flavor === fl.path) {
                    var p = pending; pending = null;
                    publish(p.marker, p.settings, file);
                }
                // anything else is a normal screenshot you took yourself: ignored
            });
        });

        if (now() >= nextRecap && !pending) {
            try { recapCheck(fls); } catch (e) { log('Recap check failed: ' + e); }
            nextRecap = now() + RECAP_EVERY;
        }

        if (pending && now() > pending.deadline) {
            log('The clean screenshot never arrived; posting text only.');
            var pp = pending; pending = null;
            publish(pp.marker, pp.settings, null);
        }

        delay(POLL);
    }
}
