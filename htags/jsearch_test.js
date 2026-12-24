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
 * It is aborted when a query takes more than TIMEOUT seconds (default: 300).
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
const vm = require('vm');
const {spawnSync} = require('child_process');
const {Worker} = require('worker_threads');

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

/* the same conversion as put_utf8() of jsindex.c. A byte which is invalid as UTF-8 is ISO-8859-1. */
function decode(buffer) {
	const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
	const valid = part => {
		try {
			return decoder.decode(part);
		} catch (e) {
			return null;
		}
	};
	let text = valid(buffer);
	if (text !== null)
		return text;
	text = '';
	for (let i = 0; i < buffer.length;) {
		const c = buffer[i];
		const length = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
		const char = i + length <= buffer.length ? valid(buffer.subarray(i, i + length)) : null;
		text += char !== null ? char : String.fromCharCode(c);
		i += char !== null ? length : 1;
	}
	return text;
}
/* An error is thrown unless global(1) works normally. */
function byGlobal(q, meta, watch) {
	const flag = '-x' + flags[q.type] + (q.icase ? 'i' : '') + (q.other ? 'o' : '');
	if (watch)
		watch.pause();
	const r = spawnSync('global', [flag, '--result=ctags-xid', '--encode-path= \t', '-e', q.pattern],
		{maxBuffer: Infinity, timeout: watch ? watch.left() : 60000, killSignal: 'SIGKILL',
			env: {...process.env, LC_ALL: 'C'}});
	if (r.error && r.error.code === 'ETIMEDOUT')
		throw new Error('Timeout: global(1) ' + JSON.stringify(q));
	if (r.error || r.signal)
		throw new Error('global(1) failed: ' + (r.error || r.signal));
	if (r.status !== 0) {
		if (r.stdout.length === 0 && /invalid regular/i.test(r.stderr)) {
			if (watch)
				watch.resume();
			return 'invalid';
		}
		throw new Error('global(1) failed: ' + r.stderr);
	}
	if (watch)
		watch.resume();
	const lines = [];
	for (let start = 0, end; (end = r.stdout.indexOf(10, start)) >= 0; start = end + 1) {
		/* Fields are separated by ASCII blanks. A path may include other blank characters. */
		const m = /^(\d+) ([^ ]+) +(\d+) ([^ ]+) *([^]*)$/.exec(decode(r.stdout.subarray(start, end)));
		const tag = q.type === 'grep' ? '' : m[2];
		lines.push([m[1], tag, m[3], /* source lines are not available with --disable-grep */
			q.type === 'path' || !meta.grep ? '' : m[5].trim()].join(' '));
	}
	return lines.sort();
}
/*
 * Get the file IDs of files including NUL. They are taken from the index, since
 * a file cannot always be opened by the name in it, which is converted to UTF-8.
 */
async function nulFiles(meta, files) {
	if (!files.nul) {
		files.nul = new Set();
		for (let i = 0; i < meta.text.length / 2; i++)
			for (const [file, , text] of await engine.load('t/' + i))
				if (text.includes('\0'))
					files.nul.add(files[file].fid);
	}
	return files.nul;
}
/*
 * When a pattern is not a regular expression, global(1) prints a matched line
 * only up to NUL. So the text is not compared for files including NUL.
 */
async function normalize(result, q, meta, files) {
	if (!Array.isArray(result) || q.type !== 'grep' || !/^[A-Za-z0-9_ \t]*$/.test(q.pattern))
		return result;
	const fids = await nulFiles(meta, files);
	return result.map(line => fids.has(line.split(' ', 1)[0]) ? line.split(' ').slice(0, 3).join(' ') : line);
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
function equal(a, b) {
	return Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;
}
/*
 * Since a regular expression cannot be interrupted, the time is watched by
 * another thread. It is paused while global(1) is running with its own
 * timeout, so that global(1) doesn't remain after this process is killed.
 */
function watchdog(seconds) {
	const state = new Int32Array(new SharedArrayBuffer(8));		/* serial number, milliseconds (0: paused) */
	const names = new Int32Array(new SharedArrayBuffer(4 * 256));
	let deadline = 0;
	new Worker(`
		const {state, names} = require('worker_threads').workerData;
		for (;;) {
			const serial = Atomics.load(state, 0);
			if (Atomics.wait(state, 0, serial, Atomics.load(state, 1) || Infinity) === 'timed-out') {
				const name = String.fromCharCode(...names).replace(/\\0+$/, '');
				require('fs').writeSync(2, 'Timeout: ' + name + '\\n');
				process.kill(process.pid, 'SIGKILL');
			}
		}`, {eval: true, workerData: {state, names}}).unref();
	function set(time) {
		Atomics.store(state, 1, time);
		Atomics.add(state, 0, 1);
		Atomics.notify(state, 0);
	}
	const left = () => Math.max(deadline - Date.now(), 1);
	return {
		start(name) {
			for (let i = 0; i < names.length; i++)
				names[i] = i < name.length ? name.charCodeAt(i) : 0;
			deadline = Date.now() + seconds * 1000;
			set(left());
		},
		left,
		pause() { set(0); },
		resume() { set(left()); }
	};
}
/*
 * Load the page of the search form or the result with minimum DOM. The worker
 * is a real thread.
 *
 *	query	parameters of the URL. If it is omitted, the search form is made.
 *	options	worker: 'none' or 'broken', delay: time to load a script
 */
function openPage(query, options = {}) {
	class Element {
		constructor(name) { Object.assign(this, {name, children: [], listeners: {}, text: '', parent: null}); }
		get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
		set textContent(text) { this.text = String(text); this.children = []; }
		appendChild(child) {
			for (const c of child.name === '#fragment' ? child.children.splice(0) : [child]) {
				c.remove();
				c.parent = this;
				this.children.push(c);
			}
			if (child.name === 'script')
				setTimeout(() => {
					vm.runInContext(fs.readFileSync(path.join('HTML', child.src), 'utf8'), context);
					child.onload();
				}, options.delay || 0);
		}
		remove() {
			if (this.parent)
				this.parent.children = this.parent.children.filter(c => c !== this);
			this.parent = null;
		}
		setAttribute() {}
		addEventListener(type, f) { this.listeners[type] = f; }
		all(name) { return this.children.flatMap(c => [...(c.name === name ? [c] : []), ...c.all(name)]); }
	}
	const workers = new Set();
	class PageWorker {
		constructor(source) {
			this.thread = new Worker(options.worker === 'broken' ? 'throw new Error()' : `
				const {parentPort} = require('worker_threads');
				globalThis.postMessage = m => parentPort.postMessage(m);
				parentPort.on('message', data => onmessage({data}));` + source, {eval: true});
			this.thread.on('message', data => this.onmessage({data}));
			this.thread.on('error', () => this.onerror({preventDefault() {}}));
			workers.add(this);
		}
		postMessage(m) { this.thread.postMessage(m); }
		terminate() { workers.delete(this); this.thread.terminate(); }
	}
	const page = {workers, area: new Element('div'), form: new Element('form'), input: new Element('input'), type: 'definition'};
	page.form.elements = {};
	page.form.querySelector = () => ({value: page.type});
	page.input.form = page.form;
	const document = {
		title: '', head: new Element('head'), currentScript: {hasAttribute: () => !query, getAttribute: () => '100'},
		createElement: name => new Element(name), createDocumentFragment: () => new Element('#fragment'),
		createTextNode: text => Object.assign(new Element('#text'), {text}),
		getElementById: id => query ? (id === 'pattern' ? null : page.area) : (id === 'pattern' ? page.input : null),
		addEventListener: (type, f) => f()
	};
	const context = vm.createContext({document, URLSearchParams, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval,
		location: {search: '?' + new URLSearchParams(query), replace: url => { page.jump = url; }},
		Blob: function(parts) { this.source = parts.join(''); }, URL: {createObjectURL: b => b.source, revokeObjectURL() {}},
		Worker: options.worker === 'none' ? undefined : PageWorker});
	context.window = context;
	vm.runInContext(fs.readFileSync('HTML/jsearch/search.js', 'utf8'), context);

	page.status = () => page.area.children[1].textContent;
	page.rows = () => page.area.all('span').filter(e => e.className === 'curline').length;
	page.click = () => page.area.all('button')[0].onclick();
	page.until = async condition => {
		for (let i = 0; i < 1000 && !condition(); i++)
			await sleep(20);
		return condition();
	};
	return page;
}
const sleep = time => new Promise(resolve => setTimeout(resolve, time));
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
	async function project(name, sources, options, conf, encoding = 'utf8') {
		const root = path.join(top, name);
		fs.mkdirSync(root);
		for (const [file, text] of Object.entries(sources))
			fs.writeFileSync(Buffer.concat([Buffer.from(root + path.sep), Buffer.from(file, encoding)]), text);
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
		check('global ' + type + ':' + pattern, await normalize(await byBrowser(q, meta, files), q, meta, files),
			await normalize(byGlobal(q, meta), q, meta, files));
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

		/* Stacked quantifiers are folded, since nested ones may take exponential time. */
		for (const [pattern, source] of [['aa**b', 'aa*b'], ['aa*+b', 'aa*b'], ['aa+*b', 'aa*b'], ['aa++b', 'aa+b'], ['aa+?b', 'aa*b'],
			['aa*?b', 'aa*b'], ['aa?*b', 'aa*b'], ['aa?+b', 'aa*b'], ['aa??b', 'aa?b'], ['aa***+b', 'aa*b'], ['aa{1,}*b', 'aa*b'],
			['aa{0,}+b', 'aa*b'], ['aa{0,1}?b', 'aa?b'], ['aa{1}{1}b', 'aa{1}b'], ['(ab)**', '(ab)*'], ['a+b+', 'a+b+'],
			['a{2}*', '(?:a{2})*'], ['a*{2}', '(?:a*){2}'], ['a{2}*+', '(?:a{2})*'], ['a{0}*', '(?:a{0})*']])
			check('translate ' + pattern, engine.translate(pattern).source, source);
		await same('grep', '(a)**b');

		/* '.' is a character, though it is a byte in global(1). */
		check('multibyte', await hits('grep', '^// ..$'), ['mb.c:1', 'ref.c:3', 'ref.c:4', 'ref.c:6']);
		check('multibyte', await hits('grep', '^// ......$'), []);

		/* The index must not drop lines because of a half of a surrogate pair. */
		await project('surrogate', {'a.c': '// \u{20bb7}\n// X\u{20bb7}Y\n// XY\n// \u{1f600}\n'}, []);
		for (const pattern of ['\u{20bb7}+', '\u{20bb7}{1}', 'X\u{20bb7}+Y', '(\u{20bb7})+', '\u{20bb7}', 'X\u{20bb7}?', '\u{1f600}+$'])
			await same('grep', pattern);
		check('surrogate', await hits('grep', '\u{20bb7}+'), ['a.c:1', 'a.c:2']);
		check('surrogate', await hits('grep', '\u{20bb7}{1}'), ['a.c:1', 'a.c:2']);

		/* The line number, the snippet and the destination must be the same line. */
		async function location(type, pattern, expected, other = false) {
			const found = [];
			for await (const hit of engine.search({...make(type, pattern), other}, meta, files, () => true)) {
				const file = files[hit.file];
				const text = hit.text !== undefined ? hit.text : await engine.sourceLine(meta, hit.file, hit.line);
				const html = fs.readFileSync(path.join('HTML/S', file.fid + '.html'), 'latin1');
				const target = html.split('\n').filter(l => l.includes("id='L" + hit.line + "'"))
					.map(l => l.replace(/<[^>]*>/g, '').trim());
				found.push(file.path + ':' + hit.line);
				check('destination of ' + type + ':' + pattern + ' in ' + file.path, target, [text.trim()]);
			}
			check('location of ' + type + ':' + pattern, found.sort(), expected);
			await same(type, pattern, other);
		}
		/* NUL is treated as a blank, except for a pattern which is not a regular expression. */
		const nul = 'x'.repeat(540) + '\nlefttoken\0righttoken\nnextline\r\n*/\n';
		const c = 'int aftermarker(void) { return 42; }\nint main(void) { return aftermarker(); }\n// last\0token\n';
		const php = 'function afterphp() { return 42; }\nfunction callphp() { return afterphp(); }\n';
		await project('nul', {
			'a.c': '/* ' + nul + c, 'a.txt': '/* ' + nul + c, 'b.php': '<?php /* ' + nul + php,
			'c.java': '/* ' + nul + 'class Afterjava {\n}\n', 'd.cpp': '/* ' + nul + 'int aftercpp(void) { return 42; }\n',
			'e.s': '/* ' + nul + '#define afterasm 1\n'
		}, ['-o']);
		const all = line => ['a.c', 'a.txt', 'b.php', 'c.java', 'd.cpp', 'e.s'].map(f => f + ':' + line);
		for (const [pattern, line] of [['lefttoken', 2], ['righttoken', 2], ['righttoken$', 2], ['lefttoken.righttoken', 2], ['nextline$', 3]])
			await location('grep', pattern, all(line), true);
		await location('grep', 'int after.*42', ['a.c:5', 'a.txt:5', 'd.cpp:5'], true);
		await location('grep', 'last', ['a.c:7', 'a.txt:7'], true);
		for (const [name, place] of [['aftermarker', 'a.c:5'], ['main', 'a.c:6'], ['afterphp', 'b.php:5'], ['callphp', 'b.php:6'],
			['Afterjava', 'c.java:5'], ['aftercpp', 'd.cpp:5'], ['afterasm', 'e.s:5']])
			await location('definition', name, [place]);
		await location('reference', 'aftermarker', ['a.c:6']);
		await location('reference', 'afterphp', ['b.php:6']);
		await same('grep', 'lefttoken[ ]righttoken', true);
		for (const pattern of ['lefttokennextline', 'lefttokenrighttoken', 'lefttoken righttoken'])
			check('nul ' + pattern, await hits('grep', pattern), []);

		/* A source file is searched even if it looks like a binary file. The others are not. */
		const early = 'int earlymarker(void) { return 42; }\nint call(void) { return earlymarker(); }\n';
		await project('binary', {
			'a.c': '/* early\0nul */\n' + early, 'b.cpp': '// \x01\n' + early, 'c.java': '// %PDF\nclass Earlyjava {\n}\n',
			'd.s': '%PDF earlymarker\n', 'e.txt': 'early\0marker\nearlymarker\n', 'f.txt': 'earlymarker\n'
		}, ['-o']);
		await location('definition', 'earlymarker', ['a.c:2', 'b.cpp:2']);
		await location('reference', 'earlymarker', ['a.c:3', 'b.cpp:3']);
		for (const pattern of ['earlymarker', 'early.arker'])
			await location('grep', pattern, ['a.c:2', 'a.c:3', 'b.cpp:2', 'b.cpp:3', 'd.s:1', 'f.txt:1'], true);
		await location('grep', 'early.nul', ['a.c:1']);

		/* file names including blank characters other than ASCII */
		const body = 'int main(void) { return 0; }\n// grep here\n';
		await project('blank', {'src\u3000example.c': body, 'caf\u00a0a.c': body, 'a b.c': body}, []);
		for (const [type, pattern] of [['definition', 'main'], ['grep', 'main'], ['grep', 'gr.p here'], ['path', 'a'], ['path', '\\.c$']])
			await same(type, pattern);
		check('blank', (await hits('grep', 'main')).length, 3);

		/* Two files may have the same name in the index. File systems of other systems may reject such names. */
		if (process.platform === 'linux') {
			await project('bytes', {'caf\xe9.c': body, 'caf\xc3\xa9.c': '// x\0y\n' + body}, [], undefined, 'latin1');
			check('bytes', files.map(f => f.path), ['caf\u00e9.c', 'caf\u00e9.c']);
			for (const [type, pattern] of [['definition', 'main'], ['grep', 'main'], ['grep', 'm.in'], ['path', 'caf']])
				await same(type, pattern);
			/* A difference must be detected in the file without NUL. */
			const q = make('grep', 'main');
			const expected = await normalize(byGlobal(q, meta), q, meta, files);
			for (const segment of (await engine.load('t/0')))
				if (!segment[2].includes('\0'))
					segment[2] = segment[2].replace('return 0', 'return 1');
			check('changed snippet', equal(await normalize(await byBrowser(q, meta, files), q, meta, files), expected), false);
		}

		/* with and without a newline at the end */
		const bottom = 'int middle(void) { return 0; }\nint bottom(void) { return 1; }';
		await project('eof', {
			'a.c': bottom, 'b.c': bottom + '\n', 'c.c': 'int c;\n// bottom', 'd.c': 'int d;\n/* bottom */', 'e.c': 'int e;\n#define bottom 1',
			'f.php': '<?php\nfunction bottom() {}', 'g.java': 'class g {\n} // bottom', 'h.c': 'int h;\n\tint bottom;\t', 'i.c': '', 'j.c': '\n'
		}, []);
		await location('grep', 'bottom', ['a.c:2', 'b.c:2', 'c.c:2', 'd.c:2', 'e.c:2', 'f.php:2', 'g.java:2', 'h.c:2']);
		await location('definition', 'bottom', ['a.c:2', 'b.c:2', 'e.c:2', 'f.php:2']);
		for (const file of files) {
			const html = fs.readFileSync(path.join('HTML/S', file.fid + '.html'), 'latin1');
			check('lines of ' + file.path, (html.match(/<a id='L\d+'/g) || []).length, {'i.c': 0, 'j.c': 1}[file.path] ?? 2);
		}

		const configure = path.join(__dirname, '..', 'configure');
		await project('repeat', {
			'a.c': 'int a;\n// ' + 'a'.repeat(60) + '\n// ' + 'a'.repeat(60) + 'b\n// aab ab b\n',
			'configure': fs.existsSync(configure) ? fs.readFileSync(configure) : 'a'.repeat(60) + '\n'
		}, ['-o']);
		const repeat = spawnSync(process.execPath, [__filename, 'HTML', '^grep:(aa|a\\*)'],
			{encoding: 'utf8', env: {...process.env, TIMEOUT: '20'}});
		check('repeat', [repeat.status, / 0 failed/.test(repeat.stdout), repeat.stderr], [0, true, '']);

		/*
		 * The lines are anchored, since the difference is hidden otherwise.
		 * Stacked quantifiers including '{}' have the literal meaning, though
		 * global(1) gives different results for some of them.
		 */
		await project('stacked', {'a.c': [1, 2, 3, 4, 5, 6].map(n => '// ' + 'a'.repeat(n) + 'b\n').join('')}, []);
		for (const operator of ['*', '+', '?', '**', '*+', '+*', '++', '+?', '*?', '?*', '?+', '??', '***+', '{1,}', '{0,}', '{0,1}', '{2}', '{1,2}',
			'{1}{1}', '{2}*', '{2}+', '{2}?', '{2}{2}'])
			await same('grep', '^// aa' + operator + 'b$');
		for (const [operator, lines] of [['{1,}*', '123456'], ['{0,}*', '123456'], ['{0,}+', '123456'], ['{1,}+', '23456'], ['*{1,}', '123456'],
			['+{0,}', '123456'], ['?{1,}', '123456'], ['{1,}{1,}', '23456'], ['*{2}', '123456'], ['+{2}', '3456'], ['{1,2}*', '123456'],
			['{1,2}{2}', '345'], ['{0}*', '1']])
			check('stacked ' + operator, await hits('grep', '^// aa' + operator + 'b$'), [...lines].map(n => 'a.c:' + n));

		/* Matching which takes very long time can be stopped, and the next search works. */
		await project('stop', {'a.c': '// ab\n'.repeat(600) + '// ' + 'a'.repeat(60) + '\n// ab\n'}, []);
		const grep = pattern => ({pattern, type: 'grep'});
		const watch = watchdog(60);
		watch.start('stop');
		let page = openPage(grep('(a*)*b'));
		check('first page', [await page.until(() => /^The first 500 /.test(page.status())), page.rows()], [true, 500]);
		page.click();
		check('busy', [await page.until(() => page.rows() === 600), page.status(), page.workers.size],
			[true, 'Searching ... 0/1 (600 objects located) Stop', 1]);
		page.click();
		check('stop', [await page.until(() => /\(stopped\)/.test(page.status())), page.status(), page.rows(), page.workers.size],
			[true, '600 objects located (stopped). [return]', 600, 0]);
		check('return', page.area.all('a').some(a => a.href === 'mains.html'), true);
		/* Nothing goes on after it is stopped while the index is being loaded or the worker is starting. */
		await Promise.all(Array.from({length: 40}, async (_, i) => {
			const page = openPage(grep('(a*)*b'), {delay: 100});
			await sleep(i * 20);
			if (/^The first/.test(page.status()))
				page.click();		/* It has already been displayed. Stop the next one. */
			page.click();
			await sleep(1500);
			check('stop after ' + i * 20 + 'ms', [/^(Stopped\.|\d+ objects located \(stopped\)\.) \[return\]$/.test(page.status()), page.workers.size],
				[true, 0]);
		}));
		for (const worker of ['real', 'none', 'broken']) {
			page = openPage(grep('aa**b'), {worker});
			await page.until(() => /^The first 500 /.test(page.status()));
			page.click();
			await page.until(() => /located/.test(page.status()) && !/^Searching/.test(page.status()));
			check('worker: ' + worker, [page.status(), page.rows(), page.workers.size], ['601 objects located. [return]', 601, 0]);
		}

		watch.pause();

		/* Reset discards the candidates, and the completion in progress. */
		await project('reset', {'array[1].c': 'int one;\n'}, ['--auto-completion']);
		for (const delay of [0, 300]) {
			page = openPage(null, {delay});
			const names = () => page.form.all('option').map(o => o.label);
			page.type = 'path';
			page.input.value = 'array[';
			page.form.listeners.input();
			if (delay) {
				await sleep(200);	/* The index is being loaded. */
			} else {
				await page.until(() => names().length);
				check('candidates', names(), ['array[1].c']);
			}
			page.form.listeners.reset();
			page.input.value = '';
			page.type = 'definition';
			await sleep(delay * 3);
			check('reset', names(), []);
		}

		/* The comparison itself must fail when global(1) doesn't work. */
		await project('mixed', {'a.c': Buffer.from('int x;\n// caf\xc3\xa9 caf\xe9 \xe6\xa4 \xed\xa0\x80\n', 'latin1')}, []);
		await same('grep', '.');
		check('decode', decode(Buffer.from('\xc3\xa9\xe9\xe6\xa4\xed\xa0\x80\xf0\x9f\x98\x80', 'latin1')), '\u00e9\u00e9\u00e6\u00a4\u00ed\u00a0\u0080\u{1f600}');
		const run = env => spawnSync(process.execPath, [__filename, 'HTML', '^definition:no_such_tag$'],
			{encoding: 'utf8', env: {...process.env, ...env}});
		check('no_such_tag', run({}).status, 0);
		fs.mkdirSync('bin');
		fs.writeFileSync('bin/global', '#!/bin/sh\necho $$ >pid\nexec sleep 30\n', {mode: 0o755});
		const slow = run({TIMEOUT: '1', PATH: path.resolve('bin') + ':' + process.env.PATH});
		let alive = true;
		try {
			process.kill(Number(fs.readFileSync('pid')), 0);
		} catch (e) {
			alive = false;
		}
		check('timeout of global', [slow.status, /Timeout: global/.test(slow.stderr), alive], [1, true, false]);
		fs.rmSync('GTAGS');
		const missing = run({});
		check('missing GTAGS', [missing.status, /GTAGS not found/.test(missing.stderr)], [1, true]);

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
		'a{2', 'a{2,1}', 'a{,}', 'a}', '^*a', 'a|*b', '(|a)', 'aa*+b', 'aa+*b', 'aa++b', 'aa+?b', 'aa??b', 'aa{1,}*b', 'a{300}', 'a{40000}', '$a', 'a**', '[[.a.]]', '[a-]',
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
	const watch = watchdog(Number(process.env.TIMEOUT) || 300);
	const only = process.argv[3] && new RegExp(process.argv[3]);
	for (const q of queries) {
		if (only && !only.test(q.type + ':' + q.pattern))
			continue;
		if (q.other && !files.some(f => f.other))	/* made without the -o option */
			continue;
		if (q.type === 'grep' && !meta.grep)
			continue;
		count++;
		watch.start(JSON.stringify(q));
		loaded = 0;
		const start = Date.now();
		const result = await byBrowser(q, meta, files);
		const time = Date.now() - start;
		const parts = loaded;
		const actual = await normalize(result, q, meta, files);
		const expected = await normalize(byGlobal(q, meta, watch), q, meta, files);
		hits += expected.length;
		if (process.env.VERBOSE)
			console.log(JSON.stringify(q), expected.length, 'hits', parts, 'parts', time, 'ms');
		if (!equal(actual, expected)) {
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
