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
#ifndef _JSINDEX_H_
#define _JSINDEX_H_

#define JSEARCH		"jsearch"	/* directory for the index, and base name of the result page */
#define JSEARCH_COMPLETION_LIMIT	100	/* default limit of --auto-completion */

void makejsindex(void);

#endif /* ! _JSINDEX_H_ */
