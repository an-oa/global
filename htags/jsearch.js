/*
 * Copyright (c) 2026 The htags --js-search contributors
 *
 * This file is part of GNU GLOBAL.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/*
 * Search engine for the --js-search option of htags(1).
 *
 * It does the job of global.cgi and completion.cgi without any HTTP server.
 * See jsindex.c for the format of the index. The result is intended to be the
 * same as that of global(1) which is invoked by global.cgi.
 */
(function(root) {
'use strict';

/*
 * Loading parts of the index.
 */
var MAX_LOADING = 8;		/* number of scripts loaded at the same time */
var MAX_CACHE = 64;		/* number of parts kept in memory */
var PAGE_SIZE = 500;		/* number of results displayed at once */
var PATH_BLOCK = 5000;		/* number of path names examined at once */
var base = 'jsearch/';
var received = {};
var cache = new Map();
var queue = [];
var loading = 0;

root.HTAGS_PUT = function(key, data) {
	received[key] = data;
};
function loadScript(key) {
	return new Promise(function(resolve, reject) {
		function start() {
			var script = document.createElement('script');
			function done(ok) {
				var data = received[key];
				delete received[key];
				script.remove();
				loading--;
				if (queue.length)
					queue.shift()();
				if (ok && data !== undefined)
					resolve(data);
				else
					reject(new Error("Cannot load '" + base + key + ".js'."));
			}
			loading++;
			script.charset = 'utf-8';
			script.src = base + key + '.js';
			script.onload = function() { done(true); };
			script.onerror = function() { done(false); };
			document.head.appendChild(script);
		}
		if (loading < MAX_LOADING)
			start();
		else
			queue.push(start);
	});
}
/* replaceable for testing */
var loader = loadScript;

function load(key) {
	var promise = cache.get(key);

	if (promise) {
		cache.delete(key);		/* move it to the tail */
	} else {
		promise = loader(key);
		promise.catch(function() { cache.delete(key); });
	}
	cache.set(key, promise);
	if (cache.size > MAX_CACHE) {
		for (var old of cache.keys()) {
			if (old !== 'meta' && old !== 'files') {
				cache.delete(old);
				break;
			}
		}
	}
	return promise;
}
var filesPromise;
function loadFiles() {
	if (!filesPromise)
		filesPromise = load('files').then(function(text) {
			return splitLines(text).map(function(line) {
				var f = line.split('\t');
				return {fid: f[0], other: f[1] === '1', path: f.slice(2).join('\t')};
			});
		});
	return filesPromise;
}
/* Every line is terminated by a newline. */
function splitLines(text) {
	var lines = text.split('\n');
	lines.pop();
	return lines;
}
/*
 * Iterate over parts in order, loading some parts ahead.
 * It is aborted when progress() returns false.
 */
async function* eachPart(keys, progress) {
	var ahead = [];
	var next = 0;

	for (var i = 0; i < keys.length; i++) {
		while (next < keys.length && next < i + MAX_LOADING) {
			var promise = load(keys[next++]);
			promise.catch(function() {});	/* reported by the following await */
			ahead.push(promise);
		}
		if (progress(i, keys.length) === false)
			return;
		yield {index: i, data: await ahead.shift()};
	}
	progress(keys.length, keys.length);
}

/*
 * Regular expression
 *
 * translate() converts a POSIX extended regular expression, including
 * extensions of GNU, into that of JavaScript. It also picks up strings which
 * must be included in any matched line, to make use of the index.
 *
 *	source		regular expression of JavaScript
 *	branches	array of array of strings: a matched line includes all of
 *			the strings of one of the branches at least.
 *	prefix		matched string always starts with this string
 */
var CLASSES = {
	alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z',
	space: ' \\t\\n\\r\\f\\v', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~',
	print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f\\x7f', xdigit: '0-9A-Fa-f'
};
var DUP_MAX = 32767;
function escapeChar(c) {
	return /[$()*+.?\[\\\]^{|}\/\-]/.test(c) ? '\\' + c : c;
}
function invalid() {
	return new Error('Invalid regular expression.');
}
/* from '[' at p.  returns [source, the next position] */
function translateBracket(s, p) {
	var out = '[';
	var first;

	p++;
	if (s[p] === '^') {
		out += '^';
		p++;
	}
	for (first = p; ; first = -1) {
		var c = s[p];
		if (c === undefined)
			throw invalid();
		if (c === ']' && p !== first)
			return [out + ']', p + 1];
		if (c === '[' && s[p + 1] === ':') {
			var end = s.indexOf(':]', p + 2);
			var name = s.slice(p + 2, end);
			if (end < 0 || !Object.prototype.hasOwnProperty.call(CLASSES, name))
				throw invalid();
			out += CLASSES[name];
			p = end + 2;
			continue;
		}
		var from = s[p++];
		if (s[p] !== '-' || s[p + 1] === ']' || s[p + 1] === undefined) {
			out += escapeChar(from);
			continue;
		}
		/* The regex library of GLOBAL reads 'a-c-e' as 'a-c' and 'c-e'. */
		while (s[p] === '-' && s[p + 1] !== ']' && s[p + 1] !== undefined) {
			var to = s[p + 1];
			if (from > to)
				throw invalid();
			out += escapeChar(from) + '-' + escapeChar(to);
			from = to;
			p += 2;
		}
	}
}
function translate(s) {
	var out = [];			/* translated atoms and operators */
	var atom = -1;			/* start of the last atom in out, or -1 */
	var quantified = null;		/* [min, max] of the last quantifier of the last atom */
	var groups = [];		/* start of the open groups in out */
	/* the innermost open group. The outermost scope is the whole. */
	var scope = {parent: null, branch: 0, open: true};
	var captures = [];		/* all groups in order */
	var atomGroup = null;		/* the group when the last atom is a group */
	var branches = [[]];
	var prefix = '';
	var run = '', runStart = 0;	/* literal string being read */
	var p = 0;

	function flush() {
		if (run) {
			branches[branches.length - 1].push(run);
			if (runStart === 1 && s[0] === '^')
				prefix = run;
		}
		run = '';
	}
	function push(source) {
		atom = out.length;
		atomGroup = null;
		quantified = null;
		out.push(source);
	}
	/*
	 * In JavaScript, a back reference to a group which didn't take part in
	 * the match is an empty string, though it should fail. Since there is
	 * no way to express it, such a reference is rejected.
	 */
	function backReference(c, start) {
		var group = captures[c - 1];

		if (!group)
			throw invalid();
		if (group.open) {
			/* The same as global(1), it is a literal inside of the group. */
			literal(c, start);
			return;
		}
		var skippable = group.optional;
		for (var g = group; g.parent && !skippable; g = g.parent)
			skippable = g.parent.open ? g.parent.branch !== g.parentBranch :
				g.parent.optional || g.parent.branch > 0;
		if (skippable)
			throw new Error('Back reference to a group which may be skipped is not supported.');
		other('(?:\\' + c + ')');
	}
	function literal(c, start) {
		if (groups.length === 0) {
			if (!run)
				runStart = start;
			run += c;
		}
		push(escapeChar(c));
	}
	function other(source) {
		flush();
		push(source);
	}
	function anchor(source) {
		flush();
		out.push(source);
		atom = -1;
	}
	function quantifier(source, min, max) {
		if (atom < 0)
			throw invalid();
		if (atomGroup && min === 0)
			atomGroup.optional = true;
		/*
		 * The last character may be omitted. A half of a surrogate pair
		 * must not be left, since it cannot be converted into UTF-8.
		 */
		if (groups.length === 0)
			run = run.replace(/(?:[\ud800-\udbff][\udc00-\udfff]|[^])$/, '');
		flush();
		if (quantified && quantified[0] <= 1 && quantified[1] >= 1 && min <= 1 && max >= 1 &&
		    [1, Infinity].includes(quantified[1]) && [1, Infinity].includes(max)) {
			/*
			 * Fold 'a**' into 'a*', and so on. The nested repetition like
			 * '(?:a*)*' may take exponential time in JavaScript.
			 */
			quantified = [quantified[0] * min, Math.max(quantified[1], max)];
			out[out.length - 1] = quantified[1] === 1 ? (quantified[0] ? '{1}' : '?') : (quantified[0] ? '+' : '*');
			return;
		}
		if (quantified) {
			/* 'a+?' has a different meaning in JavaScript. */
			out.splice(atom, 0, '(?:');
			out.push(')');
		}
		out.push(source);
		quantified = [min, max];
	}
	while (p < s.length) {
		var start = p;
		var c = s[p++];
		var m;
		switch (c) {
		case '\\':
			if (p >= s.length)
				throw invalid();
			c = s[p++];
			/* '\s' and so on are not supported by the regex library of GLOBAL. */
			if (/[wW]/.test(c))
				other('\\' + c);
			else if (/[1-9]/.test(c))
				backReference(c, start);
			else if (/[bB]/.test(c))
				anchor('\\' + c);
			else if (c === '<')
				anchor('\\b(?=\\w)');
			else if (c === '>')
				anchor('\\b(?<=\\w)');
			else if (c === '`')
				anchor('^');
			else if (c === "'")
				anchor('$');
			else
				literal(c, start);
			break;
		case '[':
			m = translateBracket(s, start);
			other(m[0]);
			p = m[1];
			break;
		case '.':
			other('[^]');
			break;
		case '^':
		case '$':
			anchor(c);
			break;
		case '*':
		case '+':
		case '?':
			quantifier(c, c === '+' ? 1 : 0, c === '?' ? 1 : Infinity);
			break;
		case '{':
			/* The same as global(1), '{' must be escaped to be a literal. */
			m = /^\{(\d+)(,?)(\d*)\}/.exec(s.slice(start));
			if (!m || Number(m[1]) > DUP_MAX || Number(m[3]) > DUP_MAX || (m[3] && Number(m[1]) > Number(m[3])))
				throw invalid();
			quantifier(m[0], Number(m[1]), m[3] ? Number(m[3]) : m[2] ? Infinity : Number(m[1]));
			p = start + m[0].length;
			break;
		case '(':
			flush();
			groups.push(out.length);
			scope = {parent: scope, parentBranch: scope.branch, branch: 0, open: true, optional: false};
			captures.push(scope);
			out.push('(');
			atom = -1;
			break;
		case ')':
			if (groups.length === 0) {
				literal(c, start);
			} else {
				out.push(')');
				atom = groups.pop();
				atomGroup = scope;
				scope.open = false;
				scope = scope.parent;
				quantified = null;
			}
			break;
		case '|':
			if (groups.length === 0) {
				flush();
				branches.push([]);
			}
			scope.branch++;
			out.push('|');
			atom = -1;
			break;
		default:
			literal(c, start);
			break;
		}
	}
	if (groups.length)
		throw invalid();
	flush();
	return {source: out.join(''), branches: branches, prefix: branches.length === 1 ? prefix : ''};
}
function compile(pattern, icase) {
	var t = translate(pattern);

	try {
		t.regex = new RegExp(t.source, icase ? 'i' : '');
	} catch (e) {
		throw invalid();
	}
	return t;
}
/*
 * Look for lines matched by the regular expression.
 *
 *	texts	array of text. Every line is terminated by a newline.
 *	keepNul	NUL is compared as it is
 *
 * It yields [index of the text, index of the line, line]. NUL is treated as a
 * blank, the same as global(1) and the source pages.
 *
 * This function is also executed in the worker thread. So it must not refer to
 * anything outside of it.
 */
function* matchLines(regex, texts, keepNul) {
	for (var i = 0; i < texts.length; i++) {
		var lines = (keepNul ? texts[i] : texts[i].replace(/\0/g, ' ')).split('\n');
		for (var j = 0; j < lines.length - 1; j++)
			if (regex.test(lines[j]))
				yield [i, j, lines[j].replace(/\0/g, ' ')];
	}
}
/* the main routine of the worker thread */
function workerMain(matchLines, limit) {
	var iterator;

	onmessage = function(event) {
		var m = event.data;
		try {
			if (m)
				iterator = matchLines(new RegExp(m.source, m.flags), m.texts, m.keepNul);
			/*
			 * Each line is sent at once, since the next one may take long time.
			 * The rest is looked for when it is requested.
			 */
			for (var i = 0; i < limit; i++) {
				var result = iterator.next();
				if (result.done) {
					postMessage({done: true});
					return;
				}
				postMessage({value: result.value});
			}
			postMessage({more: true});
		} catch (e) {
			postMessage({error: e.message});
		}
	};
	postMessage({ready: true});
}
/*
 * Make a function which does the same job as matchLines() in a worker thread.
 *
 * A regular expression may take very long time, and cannot be interrupted.
 * So it is executed apart from the page, and is stopped by close().
 * If workers are not available, the job is done by the page itself.
 */
function openMatcher() {
	var worker = null, url = null, ready = null;
	var messages = [], wake = null, closed = false;

	function receive(message) {
		messages.push(message);
		if (wake) {
			wake();
			wake = null;
		}
	}
	async function next() {
		while (messages.length === 0)
			await new Promise(function(resolve) { wake = resolve; });
		return messages.shift();
	}
	function release() {
		if (worker)
			worker.terminate();
		if (url)
			URL.revokeObjectURL(url);
		worker = url = null;
	}
	/* returns false if workers are not available. */
	async function start() {
		/* The script is made from the functions, since a page opened through file:// cannot load it. */
		try {
			url = URL.createObjectURL(new Blob(['(' + workerMain + ')(' + matchLines + ', ' + PAGE_SIZE + ');'],
				{type: 'text/javascript'}));
			worker = new Worker(url);
			worker.onmessage = function(event) { receive(event.data); };
			worker.onerror = function(event) {
				event.preventDefault();
				receive({failed: true});
			};
		} catch (e) {
			receive({failed: true});
		}
		if ((await next()).failed) {
			release();
			return false;
		}
		return true;
	}
	async function* match(regex, texts, keepNul) {
		/* The search may still go on for a while after it is stopped. */
		if (closed)
			return;
		if (!ready)
			ready = start();
		if (!await ready) {
			if (!closed)
				yield* matchLines(regex, texts, keepNul);
			return;
		}
		if (closed)
			return;
		worker.postMessage({source: regex.source, flags: regex.flags, texts: texts, keepNul: keepNul});
		for (;;) {
			var message = await next();
			if (message.done || closed)
				return;
			if (message.value)
				yield message.value;
			else if (message.more)
				worker.postMessage(null);
			else
				throw new Error(message.error || 'Search failed.');
		}
	}
	return {
		match: match,
		close: function() {
			closed = true;
			release();
		}
	};
}
/* the same as isregex() of libutil/char.c */
function isRegex(pattern) {
	return /[$()*+.?\[\\\]^{|}]/.test(pattern);
}

/*
 * Tag search
 */
/*
 * Select parts by the names at the head of each part.
 *
 * The names are sorted in order of bytes. The comparison of JavaScript gives
 * the same result as long as the key consists of ASCII characters.
 */
function selectTagParts(type, dir, key, isPrefix) {
	var from = 0, to = dir.first.length;

	if (key && dir.sorted && /^[\x00-\x7f]*$/.test(key)) {
		var low = 0, high = to;
		while (low < high) {		/* the first part whose head > key */
			var mid = (low + high) >> 1;
			if (dir.first[mid] > key)
				high = mid;
			else
				low = mid + 1;
		}
		from = Math.max(low - 1, 0);
		to = low;
		while (isPrefix && to < dir.first.length && dir.first[to].startsWith(key))
			to++;
	}
	var keys = [];
	for (; from < to; from++)
		keys.push(type + '/' + from);
	return keys;
}
function tagMatcher(query) {
	var pattern = query.pattern;

	if (isRegex(pattern)) {
		var t = compile(pattern, query.icase);
		return {
			key: query.icase ? '' : t.prefix, isPrefix: true, regex: t.regex
		};
	}
	return {
		key: query.icase ? '' : pattern, isPrefix: false,
		regex: compile('^' + pattern + '$', query.icase).regex
	};
}
async function* searchTags(query, meta, progress, match) {
	var type = {definition: 'd', reference: 'r', symbol: 's'}[query.type];
	var matcher = tagMatcher(query);
	var keys = selectTagParts(type, meta[type], matcher.key, matcher.isPrefix);

	for await (var part of eachPart(keys, progress)) {
		var postings = null;
		for await (var found of match(matcher.regex, [part.data[0]], true)) {
			if (!postings)
				postings = splitLines(part.data[1]);
			var file = 0;
			for (var unit of postings[found[1]].split(';')) {
				var numbers = unit.split(',');
				var line = 0;
				file += parseInt(numbers[0], 36);
				for (var j = 1; j < numbers.length; j++) {
					line += parseInt(numbers[j], 36);
					yield {tag: found[2], file: file, line: line};
				}
			}
		}
	}
}

/*
 * Path search
 */
async function* searchPaths(query, meta, files, match) {
	var pattern = query.pattern;

	/* We assume '^aaa' as '^/aaa'. */
	if (pattern[0] === '^' && pattern.length > 1 && pattern[1] !== '/')
		pattern = '^/' + pattern.slice(1);
	var regex = compile(pattern, query.icase || meta.icasePath).regex;
	for (var start = 0; start < files.length; start += PATH_BLOCK) {
		var targets = [], text = '';
		for (var i = start; i < files.length && i < start + PATH_BLOCK; i++) {
			if (query.other || !files[i].other) {
				targets.push(i);
				text += '/' + files[i].path + '\n';
			}
		}
		for await (var found of match(regex, [text], true))
			yield {tag: 'path', file: targets[found[1]], line: 1, text: ''};
	}
}

/*
 * Grep
 */
/* This must be the same as write_trigrams() of jsindex.c. */
function trigramPart(code, parts) {
	return ((Math.imul(code, 0x9e3779b1) >>> 0) >>> 8) % parts;
}
function stringTrigrams(string, icase) {
	var codes = [];

	/* Case of only ASCII letters is ignored in the index. */
	for (var s of icase ? string.split(/[^\x00-\x7f]+/) : [string]) {
		var bytes = new TextEncoder().encode(s.replace(/[A-Z]+/g, function(m) { return m.toLowerCase(); }));
		for (var i = 2; i < bytes.length; i++)
			codes.push(bytes[i - 2] << 16 | bytes[i - 1] << 8 | bytes[i]);
	}
	return codes;
}
/*
 * Returns bitmap of the text blocks which include the trigram.
 * See put_blocks() of jsindex.c for the format.
 */
async function trigramBlocks(code, meta) {
	var text = '\n' + await load('g/' + trigramPart(code, meta.trigramParts));
	var head = '\n' + code.toString(36) + ':';
	var start = text.indexOf(head);
	var bitmap = new Uint8Array(Math.ceil(meta.text.length / 2 * meta.textBlocks / 8));

	if (start < 0)
		return bitmap;
	start += head.length;
	var list = text.slice(start, text.indexOf('\n', start));
	if (list[0] === '*') {
		var bytes = atob(list.slice(1));
		for (var i = 0; i < bitmap.length; i++)
			bitmap[i] = bytes.charCodeAt(i);
	} else {
		var block = -1;
		for (var n of list.split(',')) {
			block += parseInt(n, 36);
			bitmap[block >> 3] |= 1 << (block & 7);
		}
	}
	return bitmap;
}
/* Returns sorted numbers of the text parts which should be read. */
async function selectTextParts(branches, icase, meta) {
	var total = meta.text.length / 2;
	var selected = new Uint8Array(total);
	var i;

	for (var strings of branches) {
		var codes = new Set();
		for (var s of strings)
			for (var code of stringTrigrams(s, icase))
				codes.add(code);
		if (codes.size === 0) {
			selected.fill(1);
			break;
		}
		var bitmaps = await Promise.all(Array.from(codes, function(c) { return trigramBlocks(c, meta); }));
		/* All of the trigrams must be in the same block, since a line does not extend over blocks. */
		var common = bitmaps[0];
		for (var bitmap of bitmaps)
			for (i = 0; i < common.length; i++)
				common[i] &= bitmap[i];
		for (i = 0; i < total * meta.textBlocks; i++)
			if (common[i >> 3] & (1 << (i & 7)))
				selected[Math.floor(i / meta.textBlocks)] = 1;
	}
	var parts = [];
	for (i = 0; i < total; i++)
		if (selected[i])
			parts.push(i);
	return parts;
}
/* NUL is treated as a blank, the same as global(1) and the source pages. */
function blankNul(text) {
	return text.replace(/\0/g, ' ');
}
async function* searchText(query, meta, files, progress, match) {
	var t = compile(query.pattern, query.icase);
	var parts = await selectTextParts(t.branches, query.icase, meta);
	var keys = parts.map(function(n) { return 't/' + n; });
	/* In this case, global(1) compares the original bytes including NUL. */
	var literal = /^[A-Za-z0-9_ \t]*$/.test(query.pattern);

	for await (var part of eachPart(keys, progress)) {
		var segments = part.data.filter(function(segment) { return query.other || !files[segment[0]].other; });
		var texts = segments.map(function(segment) { return segment[2]; });
		for await (var found of match(t.regex, texts, literal)) {
			var segment = segments[found[0]];
			yield {tag: query.pattern, file: segment[0], line: segment[1] + found[1], text: found[2]};
		}
	}
}
/*
 * Search
 *
 * The result is an async iterator, so that a search does not go ahead beyond
 * what is displayed.
 *
 *	query.pattern	pattern
 *	query.type	definition, reference, symbol, path or grep
 *	query.icase	ignore case
 *	query.other	files other than source code are also searched (path, grep)
 *	match		function which does the job of matchLines() for regular
 *			expressions
 */
function search(query, meta, files, progress, match) {
	if (!match || !isRegex(query.pattern))
		match = matchLines;
	switch (query.type) {
	case 'path':
		return searchPaths(query, meta, files, match);
	case 'grep':
		if (!meta.grep)
			throw new Error('Grep is disabled in this hypertext.');
		return searchText(query, meta, files, progress, match);
	default:
		return searchTags(query, meta, progress, match);
	}
}
/*
 * Get a line of source code. Returns '' if it is not available.
 */
async function sourceLine(meta, file, line) {
	var heads = meta.text;
	var low = 0, high = heads.length / 2;

	while (low < high) {			/* the first part whose head > (file, line) */
		var mid = (low + high) >> 1;
		if (heads[mid * 2] > file || (heads[mid * 2] === file && heads[mid * 2 + 1] > line))
			high = mid;
		else
			low = mid + 1;
	}
	if (low === 0)
		return '';
	for (var segment of await load('t/' + (low - 1))) {
		if (segment[0] === file) {
			if (!segment.lines)
				segment.lines = splitLines(blankNul(segment[2]));
			return segment.lines[line - segment[1]] || '';
		}
	}
	return '';
}

/*
 * Result page
 */
var WORDS = {definition: 'definitions', reference: 'references', symbol: 'symbols', path: 'paths', grep: 'patterns'};

function element(name, className, text) {
	var e = document.createElement(name);
	if (className)
		e.className = className;
	if (text !== undefined)
		e.textContent = text;
	return e;
}
function readQuery() {
	var params = new URLSearchParams(location.search);
	var type = params.get('type');

	return {
		pattern: params.get('pattern') || '',
		type: Object.prototype.hasOwnProperty.call(WORDS, type) ? type : 'definition',
		icase: !!params.get('icase'),
		other: !!params.get('other')
	};
}
async function showResult(area) {
	var query = readQuery();
	var status = element('p', 'jsearch-status');
	var message = element('span');
	var list = element('pre');
	var button = element('button');
	var count = 0, rendered = 0, stopped = false;
	var pending = [];
	var wake = null, stop = null;
	var matcher = openMatcher();
	var meta, files, observer, timer;

	function finish(text) {
		message.textContent = text + ' ';
		button.remove();
		var link = element('a', '', '[return]');
		link.href = 'mains.' + (meta ? meta.suffix : 'html');
		message.appendChild(link);
	}
	function link(hit) {
		return meta.src + '/' + files[hit.file].fid + '.' + meta.suffix + '#L' + hit.line;
	}
	function setText(row, text) {
		row.appendChild(document.createTextNode(' ' + text));
	}
	function fillText(row, hit) {
		sourceLine(meta, hit.file, hit.line).then(function(text) { setText(row, text); }, function() {});
	}
	function render() {
		var fragment = document.createDocumentFragment();
		pending.forEach(function(hit) {
			/* the same format as 'global -x' */
			var row = element('span', 'curline');
			var a = element('a', '', hit.tag);
			a.href = link(hit);
			row.appendChild(a);
			row.appendChild(document.createTextNode(
				' '.repeat(Math.max(16 - hit.tag.length, 0)) + ' ' + String(hit.line).padStart(4) + ' ' +
				files[hit.file].path.padEnd(16)));
			if (hit.text !== undefined) {
				setText(row, hit.text);
			} else if (observer) {
				row.hit = hit;
				observer.observe(row);
			} else {
				fillText(row, hit);
			}
			fragment.appendChild(row);
			fragment.appendChild(document.createTextNode('\n'));
		});
		rendered += pending.length;
		pending = [];
		list.appendChild(fragment);
	}
	function nextClick(label) {
		button.textContent = label;
		return new Promise(function(resolve) { wake = resolve; });
	}
	button.type = 'button';
	button.onclick = function() {
		if (wake) {
			wake();
			wake = null;
		} else {
			stopped = true;
			if (stop)
				stop({done: true});
		}
	};
	document.title = query.pattern + ' - ' + document.title;
	area.textContent = '';
	area.appendChild(element('h1', 'title', query.pattern));
	status.appendChild(message);
	status.appendChild(button);
	area.appendChild(status);
	area.appendChild(list);
	button.textContent = 'Stop';
	message.textContent = 'Searching ... ';
	try {
		if (!query.pattern)
			throw new Error('Pattern not specified.');
		meta = await load('meta');
		files = await loadFiles();
		/*
		 * Source lines are read only when they come into sight,
		 * unless the whole text is small enough to be cached.
		 */
		if (meta.text.length / 2 > MAX_CACHE / 2 && root.IntersectionObserver)
			observer = new IntersectionObserver(function(entries) {
				entries.forEach(function(entry) {
					if (entry.isIntersecting) {
						observer.unobserve(entry.target);
						fillText(entry.target, entry.target.hit);
					}
				});
			}, {rootMargin: '300px'});
		var position = '';
		var showProgress = function() {
			message.textContent = 'Searching ... ' + position + ' (' + count + ' objects located) ';
		};
		var progress = function(done, total) {
			if (stopped)
				return false;
			position = done + '/' + total;
			showProgress();
			return true;
		};
		/* A line may take long time to match. So this is done apart from the progress. */
		timer = setInterval(function() {
			if (pending.length) {
				render();
				showProgress();
			}
		}, 1000);
		var iterator = search(query, meta, files, progress, matcher.match);
		for (;;) {
			if (stopped)
				break;
			/* It is settled by the button too, since the worker may be busy. */
			var result = await new Promise(function(resolve, reject) {
				stop = resolve;
				iterator.next().then(resolve, reject);
			});
			if (result.done || stopped)
				break;
			if (count > 0 && count % PAGE_SIZE === 0) {
				render();
				message.textContent = 'The first ' + count + ' ' + WORDS[query.type] + ' are displayed. ';
				await nextClick('Show more');
				button.textContent = 'Stop';
				showProgress();
			}
			count++;
			pending.push(result.value);
		}
		if (count === 1 && rendered === 0 && !stopped) {
			location.replace(link(pending[0]));	/* direct jump */
			return;
		}
		render();
		if (count === 0)
			finish(stopped ? 'Stopped.' : 'Pattern not found.');
		else
			finish(count + ' objects located' + (stopped ? ' (stopped).' : '.'));
	} catch (e) {
		if (meta && files)
			render();
		finish(e.message);
		message.className = 'error';
	} finally {
		clearInterval(timer);
		matcher.close();
	}
}

/*
 * Auto-completion
 */
/*
 * Pattern to search for just the candidate. Since a path name is always
 * searched for as a regular expression which matches a part of it, it is
 * escaped and anchored.
 */
function candidatePattern(type, name) {
	if (type !== 'path' && !isRegex(name))
		return name;
	return (type === 'path' ? '^/' : '^') + name.replace(/[$()*+.?\[\\\]^{|}]/g, '\\$&') + '$';
}
async function complete(query, limit) {
	var meta = await load('meta');
	var names = [];

	if (query.type === 'path') {
		var icase = query.icase || meta.icasePath;
		var key = icase ? query.pattern.toLowerCase() : query.pattern;
		for (var file of await loadFiles()) {
			var path = icase ? file.path.toLowerCase() : file.path;
			if (path.includes(key) && (query.other || !file.other))
				names.push(file.path);
			if (names.length >= limit)
				break;
		}
	} else if (query.type !== 'grep' && !isRegex(query.pattern)) {
		var type = {definition: 'd', reference: 'r', symbol: 's'}[query.type];
		var regex = compile('^' + query.pattern, query.icase).regex;
		var keys = selectTagParts(type, meta[type], query.icase ? '' : query.pattern, true);
		for await (var part of eachPart(keys, function() {})) {
			for (var name of splitLines(part.data[0])) {
				if (names.length < limit && regex.test(name))
					names.push(name);
			}
			if (names.length >= limit)
				break;
		}
	}
	return names;
}
function setupCompletion(input, limit) {
	var form = input.form;
	var list = element('datalist');
	var timer = null, serial = 0;

	function update() {
		var id = ++serial;
		var checked = form.querySelector('input[name=type]:checked');
		var query = {
			pattern: input.value,
			type: checked ? checked.value : 'definition',
			icase: !!(form.elements.icase && form.elements.icase.checked),
			other: !!(form.elements.other && form.elements.other.checked)
		};
		(query.pattern.length < 2 ? Promise.resolve([]) : complete(query, limit)).then(function(names) {
			if (id !== serial)
				return;		/* The input has been changed. */
			list.textContent = '';
			names.forEach(function(name) {
				var option = element('option');
				option.value = candidatePattern(query.type, name);
				option.label = name;
				list.appendChild(option);
			});
		}, function() {});
	}
	list.id = 'jsearch-candidates';
	form.appendChild(list);
	input.setAttribute('list', list.id);
	input.setAttribute('autocomplete', 'off');
	form.addEventListener('input', function() {
		clearTimeout(timer);
		timer = setTimeout(update, 100);
	});
	form.addEventListener('reset', function() {
		clearTimeout(timer);
		serial++;			/* discard the completion in progress */
		list.textContent = '';
	});
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = {
		setLoader: function(f) { loader = f; cache.clear(); filesPromise = null; },
		load: load, loadFiles: loadFiles, search: search, sourceLine: sourceLine,
		complete: complete, candidatePattern: candidatePattern, translate: translate, compile: compile
	};
} else {
	var self = document.currentScript;
	document.addEventListener('DOMContentLoaded', function() {
		var area = document.getElementById('jsearch-result');
		var input = document.getElementById('pattern');
		if (area)
			showResult(area);
		if (input && self && self.hasAttribute('data-complete'))
			setupCompletion(input, Number(self.getAttribute('data-complete')) || Infinity);
	});
}
})(typeof window !== 'undefined' ? window : globalThis);
