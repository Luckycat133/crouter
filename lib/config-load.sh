#!/bin/sh
# Checked local shell configuration. A deliberately sourced file is trusted
# code, not a sandbox: validate the named regular file and the opened inode
# before executing it, and never silently switch to pathname sourcing.
crouter_config_checked() (
  _ccc_path=$1
  if [ ! -e "$_ccc_path" ] && [ ! -L "$_ccc_path" ]; then
    _ccc_parent=$(dirname -- "$_ccc_path")
    if [ -e "$_ccc_parent" ] && { [ ! -d "$_ccc_parent" ] || [ ! -x "$_ccc_parent" ]; }; then
      printf 'crouter: cannot inspect configuration directory: %s\n' "$_ccc_parent" >&2
      return 1
    fi
    return 2
  fi
  if [ -L "$_ccc_path" ] || [ ! -f "$_ccc_path" ] || [ ! -r "$_ccc_path" ]; then
    printf 'crouter: refusing linked, nonregular or unreadable config file: %s\n' "$_ccc_path" >&2
    return 1
  fi
  _ccc_meta=$(crouter_file_meta "$_ccc_path") || {
    printf 'crouter: cannot verify config metadata: %s\n' "$_ccc_path" >&2; return 1;
  }
  IFS=: read -r _ccc_dev _ccc_inode _ccc_links _ccc_mode _ccc_uid _ccc_size _ccc_mtime _ccc_ctime <<EOF
$_ccc_meta
EOF
  case $_ccc_mode in ''|*[!0-7]*) return 1 ;; esac
  case $_ccc_uid in ''|*[!0-9]*) return 1 ;; esac
  _ccc_current=$(command -p id -u 2>/dev/null) || return 1
  if [ "$_ccc_uid" != "$_ccc_current" ] && [ "$_ccc_uid" != 0 ]; then
    printf 'crouter: refusing untrusted config owner: %s\n' "$_ccc_path" >&2; return 1
  fi
  case $_ccc_mode in
    *2|*3|*6|*7) printf 'crouter: refusing world-writable config file: %s\n' "$_ccc_path" >&2; return 1 ;;
  esac
  printf '%s' "$_ccc_meta"
)
_crouter_config_fd_matches() {
  # Some systems expose /dev/fd/N through a descriptor device node rather
  # than a procfs-style symlink. Do not require path-stat semantics to be
  # identical: compare an actual fstat of a duplicated open descriptor
  # when direct stat cannot establish the expected regular-file identity.
  if [ -f /dev/fd/9 ] && [ "$(crouter_file_meta /dev/fd/9 follow)" = "$1" ]; then return 0; fi
  _ccf_meta=
  if command -p -v perl >/dev/null 2>&1; then
    _ccf_meta=$(command -p perl -e '@s=stat(STDIN); exit 1 unless @s && -f STDIN; printf "%d:%d:%d:%o:%d:%d:%d:%d",$s[0],$s[1],$s[3],$s[2]&07777,$s[4],$s[7],$s[9],$s[10]' <&9 2>/dev/null) || _ccf_meta=
  fi
  if [ -z "$_ccf_meta" ]; then
    _ccf_node=$(command -v node 2>/dev/null) || return 1
    _ccf_meta=$("$_ccf_node" -e 'const s=require("node:fs").fstatSync(0,{bigint:true}); if(!s.isFile())process.exit(1); process.stdout.write([s.dev,s.ino,s.nlink,(s.mode&0o7777n).toString(8),s.uid,s.size,s.mtimeNs/1000000000n,s.ctimeNs/1000000000n].join(":"))' <&9 2>/dev/null) || return 1
  fi
  [ "$_ccf_meta" = "$1" ]
}
_crouter_source_opened() {
  # A function redirection temporarily owns fd 9 and restores any caller's
  # existing descriptor after return. No unsafe fallback to the filename.
  if ! _crouter_config_fd_matches "$2" ||
     [ -L "$1" ] || [ "$(crouter_file_meta "$1")" != "$2" ]; then
    printf 'crouter: config identity changed before source: %s\n' "$1" >&2
    return 1
  fi
  . /dev/fd/9
}
crouter_config_snapshot() {
  _ccs_checked=$(crouter_config_checked "$1") && _ccs_rc=0 || _ccs_rc=$?
  case $_ccs_rc in
    0) printf '%s' "$_ccs_checked" ;;
    2) printf '%s' - ;;
    *) return 1 ;;
  esac
}
crouter_source_snapshot() {
  if [ "$2" = - ]; then
    # Absence is part of the checked snapshot too. Do not introduce a
    # newly published config into an older mixed configuration pair.
    [ ! -e "$1" ] && [ ! -L "$1" ] || {
      printf 'crouter: config appeared after inspection: %s\n' "$1" >&2; return 1;
    }
    return 0
  fi
  _crouter_source_opened "$1" "$2" 9< "$1" || {
    printf 'crouter: could not load checked configuration: %s\n' "$1" >&2
    return 1
  }
}
crouter_safe_source() {
  _css_snapshot=$(crouter_config_snapshot "$1") || return 1
  crouter_source_snapshot "$1" "$_css_snapshot"
}
crouter_source_pair() {
  # Check BOTH source identities and ownership before evaluating either.
  # Source order remains migration overlay first, explicit config second.
  _csp_first=$(crouter_config_snapshot "$1") || return 1
  _csp_second=$(crouter_config_snapshot "$2") || return 1
  _crouter_source_two "$1" "$_csp_first" "$2" "$_csp_second"
}
_crouter_source_two() {
  # Function positional parameters are separate from the sourced file's
  # helper globals, so the first file cannot accidentally shadow the second
  # snapshot variable.
  crouter_source_snapshot "$1" "$2" || return 1
  crouter_source_snapshot "$3" "$4"
}
