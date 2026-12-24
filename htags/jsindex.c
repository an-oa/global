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
 * Search index for the --js-search option.
 *
 * The index is read by jsearch/search.js in the browser. Since a page opened
 * through file:// is allowed to read neither files nor XMLHttpRequest
 * responses, every part of the index is a script which is loaded on demand by
 * a <script> element, and passes its data to the function HTAGS_PUT().
 * To make that practical for large projects, the index is divided into parts.
 *
 *	jsearch/meta.js		parameters and directories of the other parts
 *	jsearch/files.js	file list: "<fid>\t<1 if not source>\t<path>\n"...
 *				A file is referred to by its position (0-) in it.
 *	jsearch/d/<n>.js	definitions: ["name\n"..., "postings\n"...]
 *	jsearch/r/<n>.js	references: same as above
 *	jsearch/s/<n>.js	other symbols: same as above
 *	jsearch/t/<n>.js	source text: [[file, first line number, text], ...]
 *	jsearch/g/<n>.js	trigrams: "<trigram>:<block>,<block>...\n"...
 *				or "<trigram>:*<bitmap of blocks in BASE64>\n"
 *				Each text part consists of TEXT_BLOCKS blocks.
 *
 * postings: "<file>,<line>,<line>...;<file>,<line>..."
 *
 * The numbers in postings and trigrams are written in base 36, as the
 * difference from the previous one.
 */
#ifdef HAVE_CONFIG_H
#include <config.h>
#endif
#include <stdio.h>
#include <errno.h>
#ifdef STDC_HEADERS
#include <stdlib.h>
#endif
#ifdef HAVE_STRING_H
#include <string.h>
#else
#include <strings.h>
#endif
#ifdef HAVE_SYS_STAT_H
#include <sys/stat.h>
#endif
#ifdef HAVE_UNISTD_H
#include <unistd.h>
#endif

#include "global.h"
#include "htags.h"
#include "path2url.h"
#include "jsindex.h"

#if defined(_WIN32) && !defined(__CYGWIN__)
#define mkdir(path,mode) mkdir(path)
#endif

/*
 * Approximate size of a part. Smaller parts make a search more selective,
 * but increase the number of files.
 */
#define TEXT_BLOCK_SIZE		(64 * 1024)	/* unit of the trigram index */
#define TEXT_BLOCKS		4		/* number of blocks in a text part */
#define TEXT_PART_SIZE		(TEXT_BLOCK_SIZE * TEXT_BLOCKS)
#define TAG_PART_SIZE		(256 * 1024)
#define TRIGRAM_PART_SIZE	(64 * 1024)
#define MAX_TRIGRAM_PARTS	4096

static const struct {
	int db;
	const char *name;
	const char *option;
} tagtypes[] = {
	{GTAGS,		"d",	""},
	{GRTAGS,	"r",	"r"},
	{GSYMS,		"s",	"s"}
};

/*----------------------------------------------------------------------*/
/* Output								*/
/*----------------------------------------------------------------------*/
static void
make_subdir(const char *name)
{
	char path[MAXPATHLEN];

	if (name)
		snprintf(path, sizeof(path), "%s/%s/%s", distpath, JSEARCH, name);
	else
		snprintf(path, sizeof(path), "%s/%s", distpath, JSEARCH);
	if (!test("d", path))
		if (mkdir(path, 0777) < 0)
			die("cannot make directory '%s'.", path);
}
/*
 * open_part: open a part of the index.
 *
 *	@param[in]	key	key of the part. ("meta", "d/0" and so on)
 */
static FILE *
open_part(const char *key)
{
	char path[MAXPATHLEN];
	FILE *op;

	snprintf(path, sizeof(path), "%s/%s/%s.js", distpath, JSEARCH, key);
	op = fopen(path, "wb");
	if (op == NULL)
		die("cannot create file '%s'.", path);
	fprintf(op, "HTAGS_PUT(\"%s\",", key);
	return op;
}
/*
 * part_exists: test whether or not the numbered part exists.
 *
 *	@param[out]	path	path of the part (MAXPATHLEN)
 *	@param[in]	dir	directory of the parts
 *	@param[in]	n	number of the part
 */
static int
part_exists(char *path, const char *dir, int n)
{
	snprintf(path, MAXPATHLEN, "%s/%s/%s/%d.js", distpath, JSEARCH, dir, n);
	return test("f", path);
}
/*
 * remove_old_parts: remove parts which were left by the previous execution.
 *
 * They are removed from the last one, so that the numbers of the remaining
 * parts are always contiguous. Therefore, even if this is interrupted, the
 * next execution can find all of them.
 *
 *	@param[in]	dir	directory of the parts
 *	@param[in]	n	number of the parts in use
 */
static void
remove_old_parts(const char *dir, int n)
{
	char path[MAXPATHLEN];
	int end = n;

	while (part_exists(path, dir, end))
		end++;
	while (--end >= n)
		if (part_exists(path, dir, end) && unlink(path) < 0)
			die("cannot remove file '%s'.", path);
}
static FILE *
open_numbered_part(const char *dir, int n)
{
	char key[64];

	snprintf(key, sizeof(key), "%s/%d", dir, n);
	return open_part(key);
}
static void
close_part(FILE *op)
{
	int error;

	fputs(");\n", op);
	error = ferror(op);
	if (fclose(op) != 0 || error)
		die("cannot write the search index. (disk full?)");
}
/*
 * put_js_string: write a string literal of JavaScript.
 *
 * The string must be valid UTF-8.
 */
static void
put_js_string(FILE *op, const char *s, size_t len)
{
	const char *end = s + len;

	putc('"', op);
	for (; s < end; s++) {
		unsigned char c = *s;

		if (c == '\n')
			fputs("\\n", op);
		else if (c == '\t')
			fputs("\\t", op);
		else if (c == '"' || c == '\\') {
			putc('\\', op);
			putc(c, op);
		} else if (c < 0x20 || c == 0x7f)
			fprintf(op, "\\x%02x", c);
		else
			putc(c, op);
	}
	putc('"', op);
}
/*
 * put_base36: append a number in base 36, which parseInt(s, 36) can read.
 */
static void
put_base36(STRBUF *sb, long n)
{
	char buf[32], *p = buf + sizeof(buf);
	unsigned long u = n < 0 ? 0UL - (unsigned long)n : (unsigned long)n;

	*--p = '\0';
	do {
		*--p = "0123456789abcdefghijklmnopqrstuvwxyz"[u % 36];
		u /= 36;
	} while (u > 0);
	if (n < 0)
		*--p = '-';
	strbuf_puts(sb, p);
}
/*
 * utf8_length: length of the UTF-8 sequence.
 *
 *	@return		length, 0: invalid as UTF-8
 */
static int
utf8_length(const unsigned char *s)
{
	int i, n;

	if (s[0] < 0x80)
		return 1;
	if (s[0] >= 0xc2 && s[0] <= 0xdf)
		n = 2;
	else if (s[0] >= 0xe0 && s[0] <= 0xef)
		n = 3;
	else if (s[0] >= 0xf0 && s[0] <= 0xf4)
		n = 4;
	else
		return 0;
	for (i = 1; i < n; i++)
		if ((s[i] & 0xc0) != 0x80)
			return 0;
	/* overlong forms, surrogates and out of range */
	if ((s[0] == 0xe0 && s[1] < 0xa0) || (s[0] == 0xed && s[1] > 0x9f) ||
	    (s[0] == 0xf0 && s[1] < 0x90) || (s[0] == 0xf4 && s[1] > 0x8f))
		return 0;
	return n;
}
/*
 * put_utf8_withlen: append a string as valid UTF-8.
 *
 * A byte which is invalid as UTF-8 is assumed to be ISO-8859-1.
 */
static void
put_utf8_withlen(STRBUF *sb, const char *string, size_t len)
{
	const unsigned char *s = (const unsigned char *)string;
	const unsigned char *end = s + len;

	/* utf8_length() doesn't go over the terminating NUL. */
	while (s < end) {
		int n = utf8_length(s);

		if (n == 0) {
			strbuf_putc(sb, 0xc0 | (*s >> 6));
			strbuf_putc(sb, 0x80 | (*s & 0x3f));
			s++;
		} else {
			while (n-- > 0) {
				strbuf_putc(sb, *s);
				s++;
			}
		}
	}
}
static void
put_utf8(STRBUF *sb, const char *string)
{
	put_utf8_withlen(sb, string, strlen(string));
}
/*----------------------------------------------------------------------*/
/* Trigram index							*/
/*----------------------------------------------------------------------*/
/*
 * For each trigram, the list of the text blocks which include it is recorded.
 * The trigrams are taken from bytes of UTF-8, ignoring case of ASCII letters.
 * NUL is assumed to be a blank, though it is kept in the text.
 */
struct trigram {
	unsigned char *list;		/* differences in variable length format */
	unsigned int length;
	unsigned int size;
	int count;			/* number of text blocks */
	int last;			/* the last text block + 1 */
};
struct bucket {
	unsigned int part;
	unsigned int trigram;
};
#define PAGE_ENTRIES	256
static struct trigram *trigram_pages[65536];
static int trigram_total;

static void
add_trigram(unsigned int code, int block)
{
	struct trigram **page = &trigram_pages[code >> 8];
	struct trigram *t;
	unsigned int diff;

	if (*page == NULL)
		*page = check_calloc(sizeof(struct trigram), PAGE_ENTRIES);
	t = *page + (code & 0xff);
	if (t->last == block + 1)
		return;
	if (t->count++ == 0)
		trigram_total++;
	if (t->size - t->length < 5) {
		t->size = t->size ? t->size * 2 : 8;
		t->list = check_realloc(t->list, t->size);
	}
	diff = block + 1 - t->last;
	for (; diff >= 0x80; diff >>= 7)
		t->list[t->length++] = (diff & 0x7f) | 0x80;
	t->list[t->length++] = diff;
	t->last = block + 1;
}
static void
add_line_trigrams(const char *line, size_t len, int block)
{
	unsigned int code = 0;
	size_t i;

	for (i = 0; i < len; i++) {
		unsigned char c = line[i];

		if (c >= 'A' && c <= 'Z')
			c += 'a' - 'A';
		else if (c == '\0')
			c = ' ';
		code = ((code << 8) | c) & 0xffffff;
		if (i >= 2)
			add_trigram(code, block);
	}
}
static int
compare_bucket(const void *v1, const void *v2)
{
	const struct bucket *a = v1, *b = v2;

	if (a->part != b->part)
		return a->part < b->part ? -1 : 1;
	return a->trigram < b->trigram ? -1 : a->trigram > b->trigram;
}
/*
 * put_blocks: append the list of the text blocks which include the trigram.
 *
 * The shorter one of the list of numbers and the bitmap is selected.
 *
 *	@param[in]	sb	output
 *	@param[in]	t	trigram
 *	@param[in]	bitmap	work area whose size is a multiple of 3
 *	@param[in]	size	size of the bitmap
 */
static void
put_blocks(STRBUF *sb, const struct trigram *t, unsigned char *bitmap, int size)
{
	static const char base64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const unsigned char *p = t->list, *end = p + t->length;
	size_t start = strbuf_getlen(sb);
	size_t limit = size / 3 * 4 + 1;	/* length of the bitmap in BASE64 */
	int i, block = -1;

	memset(bitmap, 0, size);
	while (p < end) {
		unsigned int diff = 0;
		int shift = 0;

		for (; *p & 0x80; p++, shift += 7)
			diff |= (*p & 0x7f) << shift;
		diff |= *p++ << shift;
		block += diff;
		bitmap[block >> 3] |= 1 << (block & 7);
		if (strbuf_getlen(sb) - start <= limit) {
			put_base36(sb, diff);
			if (p < end)
				strbuf_putc(sb, ',');
		}
	}
	if (strbuf_getlen(sb) - start <= limit)
		return;
	strbuf_setlen(sb, start);
	strbuf_putc(sb, '*');
	for (i = 0; i < size; i += 3) {
		unsigned int n = bitmap[i] << 16 | bitmap[i + 1] << 8 | bitmap[i + 2];

		strbuf_putc(sb, base64[n >> 18]);
		strbuf_putc(sb, base64[(n >> 12) & 0x3f]);
		strbuf_putc(sb, base64[(n >> 6) & 0x3f]);
		strbuf_putc(sb, base64[n & 0x3f]);
	}
}
/*
 * write_trigrams: write out and free the trigram index.
 *
 *	@param[in]	blocks	number of the text blocks
 *	@return				number of the trigram parts
 */
static int
write_trigrams(int blocks)
{
	struct bucket *buckets = check_malloc(sizeof(struct bucket) * (trigram_total + 1));
	STRBUF *sb = strbuf_open(0);
	int bitmap_size = (blocks / 24 + 1) * 3;
	unsigned char *bitmap = check_malloc(bitmap_size);
	double size = 0;
	unsigned int parts, part;
	int i, j, n = 0;

	for (i = 0; i < 65536; i++) {
		if (trigram_pages[i] == NULL)
			continue;
		for (j = 0; j < PAGE_ENTRIES; j++) {
			struct trigram *t = &trigram_pages[i][j];

			if (t->count == 0)
				continue;
			buckets[n++].trigram = i << 8 | j;
			/* rough estimate of the result of put_blocks() */
			size += 6 + (t->length * 2.0 < bitmap_size * 4.0 / 3 ?
				t->length * 2.0 : bitmap_size * 4.0 / 3);
		}
	}
	parts = size / TRIGRAM_PART_SIZE >= MAX_TRIGRAM_PARTS ?
		MAX_TRIGRAM_PARTS : (unsigned int)(size / TRIGRAM_PART_SIZE) + 1;
	/* This must be the same as trigramPart() of search.js. */
	for (i = 0; i < n; i++)
		buckets[i].part = (((buckets[i].trigram * 0x9e3779b1U) & 0xffffffffU) >> 8) % parts;
	qsort(buckets, n, sizeof(struct bucket), compare_bucket);
	for (i = 0, part = 0; part < parts; part++) {
		FILE *op = open_numbered_part("g", part);

		strbuf_reset(sb);
		for (; i < n && buckets[i].part == part; i++) {
			unsigned int code = buckets[i].trigram;

			put_base36(sb, code);
			strbuf_putc(sb, ':');
			put_blocks(sb, &trigram_pages[code >> 8][code & 0xff], bitmap, bitmap_size);
			strbuf_putc(sb, '\n');
		}
		put_js_string(op, strbuf_value(sb), strbuf_getlen(sb));
		close_part(op);
	}
	for (i = 0; i < 65536; i++) {
		if (trigram_pages[i] == NULL)
			continue;
		for (j = 0; j < PAGE_ENTRIES; j++)
			free(trigram_pages[i][j].list);
		free(trigram_pages[i]);
		trigram_pages[i] = NULL;
	}
	trigram_total = 0;
	free(buckets);
	free(bitmap);
	strbuf_close(sb);
	return parts;
}
/*----------------------------------------------------------------------*/
/* File list and source text						*/
/*----------------------------------------------------------------------*/
static int *fid2file;			/* fid => position in the file list + 1 */
static int fid2file_size;

static void
set_file(int fid, int file)
{
	if (fid >= fid2file_size) {
		int size = fid2file_size ? fid2file_size : 1024;

		while (size <= fid)
			size *= 2;
		fid2file = check_realloc(fid2file, sizeof(int) * size);
		memset(fid2file + fid2file_size, 0, sizeof(int) * (size - fid2file_size));
		fid2file_size = size;
	}
	fid2file[fid] = file + 1;
}
static FILE *text_op;			/* the current text part */
static int text_parts;
static size_t text_size;		/* size of the current text part */

/*
 * write_segment: write lines to the current text part.
 *
 *	@param[in]	dir	directory of the text parts for meta.js
 *	@param[in]	file	position in the file list
 *	@param[in]	lineno	line number of the first line
 *	@param[in]	sb	lines
 */
static void
write_segment(STRBUF *dir, int file, int lineno, STRBUF *sb)
{
	if (strbuf_getlen(sb) == 0)
		return;
	if (text_op == NULL) {
		text_op = open_numbered_part("t", text_parts);
		putc('[', text_op);
		strbuf_sprintf(dir, "%s%d,%d", text_parts ? "," : "", file, lineno);
	} else {
		putc(',', text_op);
	}
	fprintf(text_op, "[%d,%d,", file, lineno);
	put_js_string(text_op, strbuf_value(sb), strbuf_getlen(sb));
	putc(']', text_op);
	text_size += strbuf_getlen(sb);
	strbuf_reset(sb);
}
static void
close_text_part(void)
{
	if (text_op) {
		putc(']', text_op);
		close_part(text_op);
		text_op = NULL;
		text_parts++;
		text_size = 0;
	}
}
static void
add_text(STRBUF *dir, const char *path, int file)
{
	STRBUF *ib = strbuf_open(MAXBUFLEN);
	STRBUF *sb = strbuf_open(0);
	const char *line;
	int lineno = 0, first = 1;
	FILE *ip = fopen(path, "r");

	if (ip == NULL) {
		warning("cannot open file '%s'. Not indexed.", path);
	} else {
		/* The line number must be the same as that of the anchors. */
		while ((line = strbuf_fgetline(ib, ip, STRBUF_NOCRLF|STRBUF_KEEPNUL)) != NULL) {
			size_t start = strbuf_getlen(sb);
			size_t block = (text_size + start) / TEXT_BLOCK_SIZE;

			lineno++;
			put_utf8_withlen(sb, line, strbuf_getlen(ib));
			/* A line belongs to the block in which it starts. */
			add_line_trigrams(strbuf_value(sb) + start, strbuf_getlen(sb) - start,
				text_parts * TEXT_BLOCKS + (int)block);
			strbuf_putc(sb, '\n');
			if (text_size + strbuf_getlen(sb) >= TEXT_PART_SIZE) {
				write_segment(dir, file, first, sb);
				close_text_part();
				first = lineno + 1;
			}
		}
		write_segment(dir, file, first, sb);
		fclose(ip);
	}
	strbuf_close(ib);
	strbuf_close(sb);
}
/*
 * make_files: make the file list, and the source text.
 *
 *	@param[out]	dir	directory of the text parts for meta.js
 */
static void
make_files(STRBUF *dir)
{
	STRBUF *files = strbuf_open(0);
	GFIND *gp = gfind_open(dbpath, NULL, other_files ? GPATH_BOTH : GPATH_SOURCE, 0);
	const char *path;
	FILE *op;
	int file = 0;

	text_op = NULL;
	text_parts = 0;
	text_size = 0;
	while ((path = gfind_read(gp)) != NULL) {
		const char *fid = path2fid(path);

		set_file(atoi(fid), file);
		strbuf_sprintf(files, "%s\t%d\t", fid, gp->type == GPATH_OTHER);
		put_utf8(files, path + 2);		/* remove './' */
		strbuf_putc(files, '\n');
		/* The same as gtags(1), source files are not examined whether or not binary. */
		if (enable_grep && test("f", path) &&
		    (gp->type != GPATH_OTHER || !test("b", path)))
			add_text(dir, path, file);
		file++;
	}
	close_text_part();
	gfind_close(gp);
	op = open_part("files");
	put_js_string(op, strbuf_value(files), strbuf_getlen(files));
	close_part(op);
	strbuf_close(files);
}
/*----------------------------------------------------------------------*/
/* Tag index								*/
/*----------------------------------------------------------------------*/
static void
write_tag_part(const char *type, int part, STRBUF *names, STRBUF *postings)
{
	FILE *op = open_numbered_part(type, part);

	putc('[', op);
	put_js_string(op, strbuf_value(names), strbuf_getlen(names));
	putc(',', op);
	put_js_string(op, strbuf_value(postings), strbuf_getlen(postings));
	putc(']', op);
	close_part(op);
	strbuf_reset(names);
	strbuf_reset(postings);
}
/*
 * make_tags: make the index of a tag file.
 *
 *	@param[in]	n	index of tagtypes
 *	@param[in]	meta	FILE to which the directory is written
 */
static void
make_tags(int n, FILE *meta)
{
	const char *type = tagtypes[n].name;
	STRBUF *command = strbuf_open(0);
	STRBUF *ib = strbuf_open(0);
	STRBUF *tmp = strbuf_open(0);
	STRBUF *names = strbuf_open(0);
	STRBUF *postings = strbuf_open(0);
	char tag[IDENTLEN], prev[IDENTLEN];
	const char *ctags_xid;
	int part = 0, sorted = 1, last_file = 0, last_line = 0;
	FILE *ip;

	prev[0] = '\0';
#if defined(_WIN32) && !defined(__CYGWIN__)
	strbuf_putc(command, '"');
#endif
	strbuf_sprintf(command, "%s -x%s --result=ctags-xid --encode-path=\" \t\" --nofilter=path --nosource",
		quote_shell(global_path), tagtypes[n].option);
	if (tagtypes[n].db != GSYMS)
		strbuf_puts(command, " --nofilter=sort");
	strbuf_puts(command, " \".*\"");
#if defined(_WIN32) && !defined(__CYGWIN__)
	strbuf_putc(command, '"');
#endif
	if ((ip = popen(strbuf_value(command), "r")) == NULL)
		die("cannot execute '%s'.", strbuf_value(command));
	fprintf(meta, "\"%s\":{\"first\":[", type);
	while ((ctags_xid = strbuf_fgets(ib, ip, STRBUF_NOCRLF)) != NULL) {
		int fid, file, line;
		const char *ctags_x = parse_xid(ctags_xid, NULL, &fid);

		(void)strcpy_withterm(tag, ctags_x, sizeof(tag), ' ');
		line = atoi(nextelement(ctags_x));
		if (fid >= fid2file_size || fid2file[fid] == 0)
			continue;
		file = fid2file[fid] - 1;
		if (strcmp(prev, tag)) {
			if (strcmp(prev, tag) > 0)
				sorted = 0;
			if (prev[0])
				strbuf_putc(postings, '\n');
			if (strbuf_getlen(names) + strbuf_getlen(postings) >= TAG_PART_SIZE)
				write_tag_part(type, part++, names, postings);
			if (strbuf_getlen(names) == 0) {
				strbuf_reset(tmp);
				put_utf8(tmp, tag);
				if (part > 0)
					putc(',', meta);
				put_js_string(meta, strbuf_value(tmp), strbuf_getlen(tmp));
			}
			put_utf8(names, tag);
			strbuf_putc(names, '\n');
			strlimcpy(prev, tag, sizeof(prev));
			put_base36(postings, file);
			last_line = 0;
		} else if (file != last_file) {
			strbuf_putc(postings, ';');
			put_base36(postings, file - last_file);
			last_line = 0;
		}
		strbuf_putc(postings, ',');
		put_base36(postings, line - last_line);
		last_file = file;
		last_line = line;
	}
	if (pclose(ip) != 0)
		die("terminated abnormally '%s' (errno = %d).", strbuf_value(command), errno);
	if (strbuf_getlen(names) > 0) {
		strbuf_putc(postings, '\n');
		write_tag_part(type, part++, names, postings);
	}
	remove_old_parts(type, part);
	fprintf(meta, "],\"sorted\":%d},\n", sorted);
	strbuf_close(command);
	strbuf_close(ib);
	strbuf_close(tmp);
	strbuf_close(names);
	strbuf_close(postings);
}
/**
 * makejsindex: make the search index for the browser.
 *
 * load_gpath() must be called in advance.
 */
void
makejsindex(void)
{
	STRBUF *dir = strbuf_open(0);
	int i, trigram_parts = 0, icase_path = getconfb("icase_path");
	FILE *meta;

#if defined(_WIN32) || defined(__DJGPP__)
	icase_path = 1;
#endif
	make_subdir(NULL);
	if (enable_grep) {
		make_subdir("t");
		make_subdir("g");
	}
	make_files(dir);
	if (enable_grep)
		trigram_parts = write_trigrams(text_parts * TEXT_BLOCKS);
	remove_old_parts("t", text_parts);
	remove_old_parts("g", trigram_parts);
	meta = open_part("meta");
	fputs("{\n", meta);
	for (i = 0; i < sizeof(tagtypes) / sizeof(tagtypes[0]); i++) {
		make_subdir(tagtypes[i].name);
		make_tags(i, meta);
	}
	fprintf(meta, "\"grep\":%d,\"icasePath\":%d,\"src\":\"%s\",\"suffix\":\"%s\",\"trigramParts\":%d,\"textBlocks\":%d,\n",
		enable_grep, icase_path, SRCS, HTML, trigram_parts, TEXT_BLOCKS);
	/* file and line number at the head of each text part */
	fprintf(meta, "\"text\":[%s]\n}", strbuf_value(dir));
	close_part(meta);
	free(fid2file);
	fid2file = NULL;
	fid2file_size = 0;
	strbuf_close(dir);
}
