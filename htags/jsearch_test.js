/*
 * Test of jsearch.js: compares its result with that of global(1).
 *
 * This file is free software; as a special exception the author gives
 * unlimited permission to copy and/or distribute it, with or without
 * modifications, as long as this notice is preserved.
 *
 * Usage: node jsearch_test.js [HTML directory [regex to select 'type:pattern']]
 *
 * It must be invoked at the root directory of a project, after
 * 'htags --js-search -o'. HTML/jsearch/search.js is tested with node(1), and
 * global(1) must be in the PATH. GTAGSROOT and GTAGSDBPATH are respected.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');

const dir = path.resolve(process.argv[2] || 'HTML', 'jsearch');
const engine = require(path.join(dir, 'search.js'));
let loaded = 0;
engine.setLoader(async key => {
	let data;
	loaded++;
	new Function('HTAGS_PUT', fs.readFileSync(path.join(dir, key + '.js'), 'utf8'))((k, d) => {
		if (k === key)
			data = d;
	});
	return data;
});
const flags = {definition: '', reference: 'r', symbol: 's', path: 'P', grep: 'g'};

/* the same conversion as put_utf8() of jsindex.c */
function decode(buffer) {
	try {
		return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(buffer);
	} catch (e) {
		return buffer.toString('latin1');
	}
}
function byGlobal(q, meta) {
	const flag = '-x' + flags[q.type] + (q.icase ? 'i' : '') + (q.other ? 'o' : '');
	const r = spawnSync('global', [flag, '--result=ctags-xid', '--encode-path= \t', '-e', q.pattern],
		{maxBuffer: 1 << 30, env: {...process.env, LC_ALL: 'C'}});
	if (r.status !== 0 && r.stdout.length === 0 && /invalid regular/i.test(r.stderr))
		return 'invalid';
	const lines = [];
	for (let start = 0, end; (end = r.stdout.indexOf(10, start)) >= 0; start = end + 1) {
		const m = /^(\d+) (\S+) +(\d+) (\S+) *([^]*)$/.exec(decode(r.stdout.subarray(start, end)));
		const tag = q.type === 'grep' ? '' : m[2];
		lines.push([m[1], tag, m[3], /* source lines are not available with --disable-grep */
			q.type === 'path' || !meta.grep ? '' : m[5].trim()].join(' '));
	}
	return lines.sort();
}
async function byBrowser(q, meta, files) {
	const lines = [];
	try {
		for await (const hit of engine.search(q, meta, files, () => true)) {
			const text = hit.text !== undefined ? hit.text : await engine.sourceLine(meta, hit.file, hit.line);
			lines.push([files[hit.file].fid, q.type === 'grep' ? '' : hit.tag, hit.line, text.trim()].join(' '));
		}
	} catch (e) {
		if (/^Invalid regular/.test(e.message))
			return 'invalid';
		throw e;
	}
	return lines.sort();
}
(async () => {
	const meta = await engine.load('meta');
	const files = await engine.loadFiles();
	const names = (await engine.load('d/0'))[0].split('\n').slice(0, -1);
	const tags = ['main', names[0], names[names.length >> 1], names[names.length - 1], 'NULL', 'size',
		'no_such_tag', '^str', '^s.*n$', 'put$', '^(get|put)_', 'str', '[[:digit:]]+$', '^[A-Z]{2}_', 'o{2}', '_?init$'];
	const greps = ['main', 'if (', 'if \\(', '^#include', 'static.*int', 'colou?r', '(foo|include).*string', 'zzqqxx',
		'[]]', '[^]a-z]x', '\\<int\\>', '\\bchar\\b', 'a{2,3}', '^$', 'ab*c', 'x+?y', '"%s"', '[[:space:]]return',
		'TODO|FIXME', 'printf|malloc', '(a', 'a)', 'a\\', '*a', '{', 'a{', '\\d', '(.)\\1\\1', 'e', '\u691c\u7d22',
		'[a\\]', 'a|b|', '\\w+\\(\\)', 'fooa+?x?', 'aa**b', '[b-a]', 'in{0}t', 'x{,2}y', '[[:foo:]]', '.', '()', '\\.c$',
		'a{2', 'a{2,1}', 'a{,}', 'a}', '^*a', 'a|*b', '(|a)', 'a{300}', 'a{40000}', '$a', 'a**', '[[.a.]]', '[a-]',
		'[a-c-e]', '[--/]', '\\W', '\\Bint', '\\`int', '\\sint', '\\n', '(int|char) \\*', 'x\\{1',
		'schedule_timeout_uninterruptible', 'struct file_operations .*= \\{', 'copy_from_user\\(&', 'strbuf_open'];
	const paths = ['main', '\\.c$', '^lib', '^/lib', 'MAKE', '[0-9]\\.', 'nothing-here', '.', 'a.*b'];
	const queries = [];
	for (const type of ['definition', 'reference', 'symbol'])
		for (const pattern of tags)
			for (const icase of [false, true])
				queries.push({type, pattern, icase, other: false});
	for (const [type, list] of [['grep', greps], ['path', paths]])
		for (const pattern of list)
			for (const icase of [false, true])
				for (const other of [false, true])
					queries.push({type, pattern, icase, other});
	let failed = 0, hits = 0, count = 0;
	const only = process.argv[3] && new RegExp(process.argv[3]);
	for (const q of queries) {
		if (only && !only.test(q.type + ':' + q.pattern))
			continue;
		if (q.other && !files.some(f => f.other))	/* made without the -o option */
			continue;
		if (q.type === 'grep' && !meta.grep)
			continue;
		count++;
		loaded = 0;
		const start = Date.now();
		const actual = await byBrowser(q, meta, files);
		const time = Date.now() - start;
		const expected = byGlobal(q, meta);
		hits += expected.length;
		if (process.env.VERBOSE)
			console.log(JSON.stringify(q), expected.length, 'hits', loaded, 'parts', time, 'ms');
		if (String(actual) !== String(expected)) {
			failed++;
			console.log('NG', JSON.stringify(q), 'expected', expected.length, 'actual', actual.length);
			if (Array.isArray(expected) && Array.isArray(actual)) {
				const a = new Set(actual), e = new Set(expected);
				console.log('  missing:', expected.filter(x => !a.has(x)).slice(0, 2), 'extra:', actual.filter(x => !e.has(x)).slice(0, 2));
			}
		}
	}
	console.log(count + ' queries, ' + hits + ' lines compared, ' + failed + ' failed');
	process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
