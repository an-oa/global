#!/bin/sh
#
# Git doesn't keep time stamps. This script makes the generated files in this
# repository newer than their sources, so that you can build GLOBAL without
# autoconf, automake and makeinfo. Execute it once after 'git clone'.
#
# Usage: sh touch-generated.sh
#
cd "`dirname "$0"`" || exit 1
sleep 1
touch aclocal.m4
sleep 1
touch configure config-h.in
find . -name Makefile.in -exec touch {} \;
sleep 1
touch doc/stamp-vti doc/version.texi
sleep 1
touch doc/global.info
