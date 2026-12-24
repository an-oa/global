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
 *
 * Usage: node jsearch_test.js --fixture
 *
 * It makes small projects in a temporary directory, and tests what depends on
 * their contents. gtags(1) and htags(1) must be in the PATH too.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');

let engine;
let loaded = 0;
function openEngine(html) {
	const dir = path.resolve(html, 'jsearch');
	engine = require(path.join(dir, 'search.js'));
	engine.setLoader(async key => {
		let data;
		loaded++;
		new Function('HTAGS_PUT', fs.readFileSync(path.join(dir, key + '.js'), 'utf8'))((k, d) => {
			if (k === key)
				data = d;
		});
		return data;
	});
}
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
/*
 * strbuf_fgets(), which global(1) uses to grep for a regular expression, joins
 * a line including NUL with the next one, so that the line numbers are wrong.
 * Files including NUL are excluded in that case.
 */
function comparable(q, files) {
	if (q.type !== 'grep' || /^[A-Za-z0-9_ \t]*$/.test(q.pattern))
		return () => true;
	const fids = new Set(files.filter(f => {
		if (f.hasNul === undefined)
			f.hasNul = fs.readFileSync(path.join(process.env.GTAGSROOT || '.', f.path)).includes(0);
		return f.hasNul;
	}).map(f => f.fid));
	return line => !fids.has(line.split(' ', 1)[0]);
}
function filterLines(result, q, files) {
	return Array.isArray(result) ? result.filter(comparable(q, files)) : result;
}
async function byBrowser(q, meta, files) {
	const lines = [];
	try {
		for await (const hit of engine.search(q, meta, files, () => true)) {
			const text = hit.text !== undefined ? hit.text : await engine.sourceLine(meta, hit.file, hit.line);
			/* global(1) prints a line up to NUL. */
			lines.push([files[hit.file].fid, q.type === 'grep' ? '' : hit.tag, hit.line, text.replace(/\0[^]*/, '').trim()].join(' '));
		}
	} catch (e) {
		if (/^Invalid regular/.test(e.message))
			return 'invalid';
		throw e;
	}
	return lines.sort();
}
async function testFixture() {
	const top = fs.mkdtempSync(path.join(os.tmpdir(), 'jsearch-test-'));
	let count = 0, failed = 0;
	let meta, files;

	function check(name, actual, expected) {
		count++;
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			failed++;
			console.log('NG', name, 'expected', expected, 'actual', actual);
		}
	}
	async function project(name, sources, options, conf) {
		const root = path.join(top, name);
		fs.mkdirSync(root);
		for (const [file, text] of Object.entries(sources))
			fs.writeFileSync(path.join(root, file), text);
		process.chdir(root);
		for (const key of ['GTAGSROOT', 'GTAGSDBPATH', 'GTAGSCONF', 'GTAGSLABEL', 'HTAGS_OPTIONS'])
			delete process.env[key];
		if (conf)
			process.env.GTAGSCONF = conf;
		for (const [command, ...args] of [['gtags'], ['htags', '--js-search', ...options]]) {
			const r = spawnSync(command, args, {encoding: 'utf8'});
			if (r.status !== 0)
				throw new Error(command + ' failed: ' + (r.stderr || r.error));
		}
		openEngine('HTML');
		meta = await engine.load('meta');
		files = await engine.loadFiles();
	}
	const make = (type, pattern) => ({type, pattern, icase: false, other: false});
	/* returns 'path:line' of the hits, or the error message */
	async function hits(type, pattern) {
		const list = [];
		try {
			for await (const hit of engine.search(make(type, pattern), meta, files, () => true))
				list.push(files[hit.file].path + ':' + hit.line);
		} catch (e) {
			return e.message;
		}
		return list.sort();
	}
	async function same(type, pattern, other = false) {
		const q = {...make(type, pattern), other};
		check('global ' + type + ':' + pattern, filterLines(await byBrowser(q, meta, files), q, files),
			filterLines(byGlobal(q, meta), q, files));
	}
	try {
		await project('main', {
			'array[1].c': 'int one;\n', 'array1.c': 'int two;\n', 'add+plus.c': 'int plus;\n',
			'main.c': 'int a;\n', 'xmain.c': 'int b;\n', 'Widget.c': 'int w;\n',
			'ref.c': '// b\n// aba\n// aa\n// a1\n// abab\n// bb\n',
			'mb.c': '// \u691c\u7d22\n'
		}, ['--auto-completion']);

		/* A candidate must lead to the file itself. */
		for (const [input, name] of [['array[', 'array[1].c'], ['add+', 'add+plus.c'], ['xma', 'xmain.c'], ['ain.c', 'main.c']]) {
			check('complete ' + input, (await engine.complete(make('path', input), 100)).includes(name), true);
			check('candidate ' + name, await hits('path', engine.candidatePattern('path', name)), [name + ':1']);
			await same('path', engine.candidatePattern('path', name));
		}
		check('typed path', await hits('path', 'array[1].c'), ['array1.c:1']);
		check('candidate of tag', engine.candidatePattern('definition', 'main'), 'main');
		check('candidate of tag', engine.candidatePattern('definition', 'a$b'), '^a\\$b$');
		check('complete case', await engine.complete(make('path', 'widg'), 100), []);

		/* The query must be sent as UTF-8. */
		check('accept-charset', /<form [^>]*accept-charset='UTF-8'/.test(fs.readFileSync('HTML/index.html', 'latin1')), true);

		/* back reference */
		for (const pattern of ['(a)\\1', '^// (a)b\\1$', '(a|b)\\1', '(a|b)+\\1', '((a)b)\\1', '((a)b)\\2', '(a)(\\1)?$',
			'(a|(b)\\2)', '((a)b\\2)*$', '(a){1,2}b\\1', '(a\\1)', '(a)|b', '(x)\\2', 'b\\1', '\\1(a)', 'z?(a)b\\1'])
			await same('grep', pattern);
		for (const pattern of ['^// (a)?b\\1$', '(a)*b\\1', '(a){0,2}b\\1', '((a)b)?\\2', '(a|(b))\\2', '(a)|b\\1', '(a)+?b\\1',
			'((a)|b\\2)'])
			check(pattern, await hits('grep', pattern), 'Back reference to a group which may be skipped is not supported.');

		/* '.' is a character, though it is a byte in global(1). */
		check('multibyte', await hits('grep', '^// ..$'), ['mb.c:1', 'ref.c:3', 'ref.c:4', 'ref.c:6']);
		check('multibyte', await hits('grep', '^// ......$'), []);

		/* The index must not drop lines because of a half of a surrogate pair. */
		await project('surrogate', {'a.c': '// \u{20bb7}\n// X\u{20bb7}Y\n// XY\n// \u{1f600}\n'}, []);
		for (const pattern of ['\u{20bb7}+', '\u{20bb7}{1}', 'X\u{20bb7}+Y', '(\u{20bb7})+', '\u{20bb7}', 'X\u{20bb7}?', '\u{1f600}+$'])
			await same('grep', pattern);
		check('surrogate', await hits('grep', '\u{20bb7}+'), ['a.c:1', 'a.c:2']);
		check('surrogate', await hits('grep', '\u{20bb7}{1}'), ['a.c:1', 'a.c:2']);

		/* A line including NUL must not be joined with the next one. */
		const nul = 'x'.repeat(540) + '\nlefttoken\0righttoken\nnextline\r\n*/\nint aftermarker(void) { return 42; }\n' +
			'int main(void) { return aftermarker(); }\n// last\0token\n';
		await project('nul', {'a.c': '/* ' + nul, 'a.txt': '/* ' + nul}, ['-o']);
		for (const [pattern, line, shown] of [['lefttoken', 2], ['righttoken', 2, 'lefttoken'], ['nextline$', 3, 'nextline'],
			['int after.*42', 5, 'aftermarker'], ['last', 7], ['lefttoken.righttoken', 2, 'lefttoken']]) {
			const q = {...make('grep', pattern), other: true};
			const found = [];
			for await (const hit of engine.search(q, meta, files, () => true)) {
				found.push(files[hit.file].path + ':' + hit.line);
				/* the destination of the link */
				const html = fs.readFileSync(path.join('HTML/S', files[hit.file].fid + '.html'), 'latin1');
				const target = html.split('\n').find(l => l.includes("id='L" + hit.line + "'")) || '';
				check('destination of ' + pattern, target.includes(shown || pattern), true);
			}
			check('nul ' + pattern, found.sort(), ['a.c:' + line, 'a.txt:' + line]);
			await same('grep', pattern, true);
		}
		for (const pattern of ['lefttokennextline', 'lefttokenrighttoken', 'lefttoken righttoken'])
			check('nul ' + pattern, await hits('grep', pattern), []);

		await project('icase', {'Widget.c': 'int w;\n'}, ['--auto-completion'], ':icase_path:');
		check('icase_path', await engine.complete(make('path', 'widg'), 100), ['Widget.c']);
		check('icase_path', await hits('path', 'widg'), ['Widget.c:1']);

		/* without any definition */
		await project('empty', {'empty.c': '// only a comment\n'}, ['-o']);
		const r = spawnSync(process.execPath, [__filename, 'HTML'], {encoding: 'utf8'});
		check('empty', [r.status, / 0 failed/.test(r.stdout)], [0, true]);
	} finally {
		process.chdir(os.tmpdir());
		fs.rmSync(top, {recursive: true});
	}
	console.log(count + ' checks, ' + failed + ' failed');
	process.exit(failed ? 1 : 0);
}
(async () => {
	if (process.argv[2] === '--fixture')
		return testFixture();
	openEngine(process.argv[2] || 'HTML');
	const meta = await engine.load('meta');
	const files = await engine.loadFiles();
	const names = meta.d.first.length ? (await engine.load('d/0'))[0].split('\n').slice(0, -1) : [];
	const tags = ['main', ...(names.length ? [names[0], names[names.length >> 1], names[names.length - 1]] : []), 'NULL', 'size',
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
		const result = await byBrowser(q, meta, files);
		const time = Date.now() - start;
		const actual = filterLines(result, q, files);
		const expected = filterLines(byGlobal(q, meta), q, files);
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
