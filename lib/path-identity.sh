#!/bin/sh
# POSIX path/descriptor identity primitives shared by installation, config
# loading and native executable discovery. Do not follow a data-file symlink
# to establish ownership; resolve executable chains only when requested.
crouter_path_text_ok() {
  _cpt_nl='
'
  _cpt_cr=$(printf '\r')
  _cpt_tab=$(printf '\t')
  case $1 in ''|*"$_cpt_nl"*|*"$_cpt_cr"*|*"$_cpt_tab"*) return 1 ;; esac
}
crouter_readlink() (
  # Preserve an actual trailing newline in the link target so the caller
  # rejects unsupported control characters instead of resolving a different
  # filename after command substitution stripped them.
  _crl_target=$(readlink "$1"; _crl_rc=$?; printf x; exit "$_crl_rc") || return 1
  _crl_target=${_crl_target%x}
  _crl_nl='
'
  _crl_target=${_crl_target%"$_crl_nl"}
  crouter_path_text_ok "$_crl_target" || return 1
  printf '%s' "$_crl_target"
)
crouter_resolve_file() (
  crouter_path_text_ok "$1" || return 1
  case $1 in /*) _crf_path=$1 ;; *) _crf_path=$(pwd -P)/$1 ;; esac
  _crf_hops=0
  while :; do
    _crf_dir=$(CDPATH= cd -- "$(dirname -- "$_crf_path")" 2>/dev/null && pwd -P) || return 1
    _crf_path=$_crf_dir/${_crf_path##*/}
    if [ -L "$_crf_path" ]; then
      _crf_hops=$((_crf_hops+1))
      [ "$_crf_hops" -le 40 ] || return 1
      _crf_target=$(crouter_readlink "$_crf_path") || return 1
      case $_crf_target in /*) _crf_path=$_crf_target ;; *) _crf_path=$_crf_dir/$_crf_target ;; esac
    else
      [ -f "$_crf_path" ] || return 1
      printf '%s' "$_crf_path"
      return 0
    fi
  done
)
# Some callers intentionally restrict PATH (e.g. testing that cloud SDKs
# are absent). Missing metadata tools must not turn into skipped checks.
crouter_stat() {
  if command -v stat >/dev/null 2>&1; then stat "$@"
  else command -p stat "$@"; fi
}
crouter_inode() {
  if [ "$(command -p uname -s)" = Darwin ]; then crouter_stat -f '%d:%i' "$1" 2>/dev/null
  else crouter_stat -c '%d:%i' -- "$1" 2>/dev/null; fi
}
crouter_file_meta() {
  # dev:inode:link-count:permissions:uid:size:mtime:ctime, no-follow by
  # default. /dev/fd/N is followed only to inspect a descriptor already held.
  if [ "$(command -p uname -s)" = Darwin ]; then
    if [ "${2:-}" = follow ]; then crouter_stat -Lf '%d:%i:%l:%Lp:%u:%z:%m:%c' "$1" 2>/dev/null
    else crouter_stat -f '%d:%i:%l:%Lp:%u:%z:%m:%c' "$1" 2>/dev/null; fi
  else
    if [ "${2:-}" = follow ]; then crouter_stat -Lc '%d:%i:%h:%a:%u:%s:%Y:%Z' -- "$1" 2>/dev/null
    else crouter_stat -c '%d:%i:%h:%a:%u:%s:%Y:%Z' -- "$1" 2>/dev/null; fi
  fi
}
crouter_router_file() {
  [ -f "$1" ] && [ -r "$1" ] || return 1
  # A fixed, bounded signature at the actual script header; not a grep of an
  # unrelated executable that happens to mention crouter somewhere in it.
  command -p dd if="$1" bs=256 count=1 2>/dev/null |
    LC_ALL=C command -p awk 'NR==1 {first=$0} NR==2 {ok=(first=="#!/bin/sh" && $0=="# crouter - Claude Code model and credential routing."); exit} END {exit !ok}'
}
crouter_native_file() (
  [ -n "$1" ] && [ -x "$1" ] || return 127
  _cnf_path=$(crouter_resolve_file "$1") || return 127
  _cnf_inode=$(crouter_inode "$_cnf_path") || return 127
  _cnf_self=$(crouter_inode "$SELF") || return 127
  [ "$_cnf_inode" != "$_cnf_self" ] || return 126
  # Different checkout copies and hardlinks must not re-enter our dispatcher.
  crouter_router_file "$_cnf_path" && return 126
  return 0
)
