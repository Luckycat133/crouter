#!/bin/sh
# Install/reinstall/uninstall share one checked ownership transaction, without
# Node or credential access. The per-directory lock is also the private
# staging and backup directory. Only cooperating crouter writers serialize;
# external replacement is detected by readback and is never intentionally
# overwritten. An uncertain recovery preserves the exact backup and lock.

_ci_error() {
  printf 'crouter: %s\n' "$*" >&2
  [ "${_ci_pending_signal:-0}" -eq 0 ] || exit "$_ci_pending_signal"
  exit 1
}
_ci_signal() {
  [ "$_ci_pending_signal" -ne 0 ] || _ci_pending_signal=$1
}
_ci_checkpoint() {
  [ "$_ci_pending_signal" -eq 0 ] || exit "$_ci_pending_signal"
}
_ci_absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
_ci_owned() { [ -n "$2" ] && [ "$(crouter_inode "$1")" = "$2" ]; }
_ci_lock_owned() { [ -d "$_ci_lock" ] && [ ! -L "$_ci_lock" ] && _ci_owned "$_ci_lock" "$_ci_lock_id"; }
_ci_remove() {
  _ci_absent "$1" && return 0
  _ci_owned "$1" "$2" || return 1
  [ ! -d "$1" ] || [ -L "$1" ] || return 1
  rm -f -- "$1" || return 1
  _ci_absent "$1"
}
_ci_dir_remove() {
  _ci_absent "$1" && return 0
  [ -d "$1" ] && [ ! -L "$1" ] && _ci_owned "$1" "$2" || return 1
  rmdir "$1"
}
_ci_no_clobber_move() {
  # Neither GNU nor BSD may overwrite an intervening destination. GNU -T
  # names the exact target. BSD -h refuses to follow directory symlinks;
  # readback also catches a real directory inserted at the destination.
  _ci_absent "$2" || return 1
  if [ "$(uname -s)" = Darwin ]; then mv -hn "$1" "$2"; else mv -nT "$1" "$2"; fi
}
_ci_publish() {
  # Store outcome separately from the command status: a rename can report
  # failure after actually moving the file. Failure still triggers rollback.
  _ci_published=0 _ci_move_rc=0
  _ci_lock_owned && _ci_owned "$1" "$3" && _ci_absent "$2" || return 1
  _ci_no_clobber_move "$1" "$2" || _ci_move_rc=$?
  if _ci_absent "$1" && _ci_owned "$2" "$3"; then
    _ci_published=1
    [ "$_ci_move_rc" -eq 0 ]
    return $?
  fi
  if _ci_absent "$1"; then
    # macOS mv to a directory created by a concurrent outside actor can
    # move the stage inside that directory. Retire only our exact inode.
    if [ -d "$2" ] && [ ! -L "$2" ] && _ci_owned "$2/${1##*/}" "$3"; then
      _ci_no_clobber_move "$2/${1##*/}" "$1" || true
    fi
    _ci_owned "$1" "$3" || _ci_uncertain=1
  fi
  return 1
}
_ci_retire() {
  # Moving a previous pathname into our lock preserves its exact inode.
  # If somebody supplied a different inode after preflight, leave that
  # replacement in the recovery directory rather than destroy it.
  _ci_retired=0 _ci_move_rc=0
  _ci_lock_owned && _ci_owned "$1" "$3" && _ci_absent "$2" || return 1
  _ci_no_clobber_move "$1" "$2" || _ci_move_rc=$?
  if _ci_absent "$1" && _ci_owned "$2" "$3"; then
    _ci_retired=1
    [ "$_ci_move_rc" -eq 0 ]
    return $?
  fi
  if ! _ci_absent "$2" || ! _ci_owned "$1" "$3"; then _ci_uncertain=1; fi
  return 1
}
_ci_restore() {
  _ci_owned "$1" "$3" || return 1
  _ci_absent "$2" || return 1
  _ci_no_clobber_move "$1" "$2" || true
  _ci_absent "$1" && _ci_owned "$2" "$3"
}
_ci_record_read() {
  _ci_record_state=missing _ci_record_id= _ci_record_link= _ci_record_target=
  _ci_absent "$_ci_record" && return 0
  _ci_record_state=invalid
  [ -f "$_ci_record" ] && [ ! -L "$_ci_record" ] || return 1
  _ci_r_meta=$(crouter_file_meta "$_ci_record") || return 1
  IFS=: read -r _ci_r_dev _ci_r_ino _ci_r_links _ci_r_mode _ci_r_uid _ci_r_size _ci_r_m _ci_r_c <<EOF
$_ci_r_meta
EOF
  [ "$_ci_r_links" = 1 ] && [ "$_ci_r_mode" = 600 ] &&
    [ "$_ci_r_uid" = "$(command -p id -u)" ] && [ "$_ci_r_size" -le 8192 ] || return 1
  {
    IFS= read -r _ci_r_schema && IFS= read -r _ci_record_link && IFS= read -r _ci_record_target &&
      ! IFS= read -r _ci_r_extra && [ -z "$_ci_r_extra" ]
  } < "$_ci_record" || return 1
  [ "$_ci_r_schema" = crouter-install-v1 ] || return 1
  case $_ci_record_link in *[!0-9:]*|''|:*|*:|*:*:*) return 1 ;; *:*) ;; *) return 1 ;; esac
  crouter_path_text_ok "$_ci_record_target" || return 1
  [ "$(crouter_file_meta "$_ci_record")" = "$_ci_r_meta" ] || return 1
  _ci_record_id=$_ci_r_dev:$_ci_r_ino _ci_record_state=valid
}
_ci_link_read() {
  _ci_old_id= _ci_old_target= _ci_relation=missing
  _ci_absent "$_ci_destination" && return 0
  _ci_relation=foreign
  [ -L "$_ci_destination" ] || return 1
  _ci_old_id=$(crouter_inode "$_ci_destination") || return 1
  _ci_old_target=$(crouter_readlink "$_ci_destination") || return 1
  if _ci_resolved=$(crouter_resolve_file "$_ci_destination"); then
    if [ "$_ci_resolved" = "$_ci_target" ]; then _ci_relation=current
    elif [ "${_ci_resolved##*/}" = crouter ] &&
      [ "${_ci_resolved%/*}" != "$_ci_resolved" ] &&
      [ "${_ci_resolved%/bin/crouter}" != "$_ci_resolved" ] &&
      [ -f "${_ci_resolved%/bin/crouter}/VERSION" ] && crouter_router_file "$_ci_resolved"; then
      _ci_relation=checkout
    else return 1; fi
  elif [ "$_ci_record_state" = valid ] && [ "$_ci_record_link" = "$_ci_old_id" ] &&
    [ "$_ci_record_target" = "$_ci_old_target" ]; then
    # A recorded, unchanged symlink is still ours after its checkout moved.
    _ci_relation=moved
  else return 1; fi
  _ci_owned "$_ci_destination" "$_ci_old_id" || return 1
  [ "$(crouter_readlink "$_ci_destination")" = "$_ci_old_target" ]
}
_ci_init() {
  _ci_target=$ROOT_DIR/bin/crouter
  _ci_dir=$1 _ci_destination=$1/crouter _ci_record=$1/.crouter-install-owner
  _ci_lock=$1/.crouter-install.lock _ci_lock_id=
  _ci_uncertain=0 _ci_committed=0 _ci_pending_signal=0 _ci_record_retired=0 _ci_link_retired=0
  _ci_config_installed=0 _ci_link_installed=0 _ci_record_installed=0
  _ci_old_id= _ci_old_target= _ci_record_id=
  _ci_config_dir= _ci_config_dir_id= _ci_config_id= _ci_config_expected_id=
  _ci_stage_link_id= _ci_stage_record_id=
  _ci_exec_mode_before= _ci_exec_mode_after= _ci_exec_id= _ci_exec_size= _ci_exec_mtime=
  _ci_requested=$2
}
_ci_lock_take() {
  (umask 077; mkdir "$_ci_lock") 2>/dev/null || _ci_error "installation is locked or cannot be opened: $_ci_lock"
  _ci_lock_id=$(crouter_inode "$_ci_lock") || _ci_error "cannot verify install lock: $_ci_lock"
  trap '_ci_exit $?' EXIT
  # Defer cancellation until the current filesystem operation has been
  # read back and its ownership flags recorded. Exiting in the trap itself
  # lost a rename that completed immediately before TERM/INT/HUP.
  trap '_ci_signal 130' INT
  trap '_ci_signal 143' TERM
  trap '_ci_signal 129' HUP
}
_ci_config_prepare() {
  _ci_config_path=$ROOT_DIR/config.sh
  _ci_config_meta=$(crouter_config_checked "$_ci_config_path") && _ci_cfg_rc=0 || _ci_cfg_rc=$?
  case $_ci_cfg_rc in
    0) return 0 ;;
    2) ;;
    *) return 1 ;;
  esac
  _ci_example=$ROOT_DIR/config.example.sh
  [ -f "$_ci_example" ] && [ ! -L "$_ci_example" ] && [ -r "$_ci_example" ] || return 1
  _ci_config_dir=$(umask 077; mktemp -d "$ROOT_DIR/.crouter-config-stage.XXXXXX") || return 1
  _ci_config_dir_id=$(crouter_inode "$_ci_config_dir") || return 1
  # Retain exact expected bytes separately to guard compensation if a user
  # edits a newly published config while the command transaction is running.
  if (umask 077; cp "$_ci_example" "$_ci_config_dir/config.new"); then
    [ -f "$_ci_config_dir/config.new" ] && [ ! -L "$_ci_config_dir/config.new" ] || { _ci_uncertain=1; return 1; }
    _ci_config_id=$(crouter_inode "$_ci_config_dir/config.new") || return 1
    _ci_stage_meta=$(crouter_file_meta "$_ci_config_dir/config.new") || return 1
    IFS=: read -r _ci_s_d _ci_s_i _ci_s_links _ci_s_mode _ci_s_uid _ci_s_size _ci_s_m _ci_s_c <<EOF
$_ci_stage_meta
EOF
    [ "$_ci_s_links" = 1 ] && [ "$_ci_s_uid" = "$(command -p id -u)" ] || { _ci_uncertain=1; return 1; }
  else
    [ ! -f "$_ci_config_dir/config.new" ] || _ci_config_id=$(crouter_inode "$_ci_config_dir/config.new")
    return 1
  fi
  _ci_owned "$_ci_config_dir/config.new" "$_ci_config_id" || return 1
  chmod 600 "$_ci_config_dir/config.new" || return 1
  cmp -s "$_ci_example" "$_ci_config_dir/config.new" || return 1
  if (umask 077; cp "$_ci_config_dir/config.new" "$_ci_config_dir/config.expected"); then
    _ci_config_expected_id=$(crouter_inode "$_ci_config_dir/config.expected") || return 1
  else
    [ ! -f "$_ci_config_dir/config.expected" ] || _ci_config_expected_id=$(crouter_inode "$_ci_config_dir/config.expected")
    return 1
  fi
  [ -f "$_ci_config_dir/config.expected" ] && [ ! -L "$_ci_config_dir/config.expected" ] ||
    { _ci_uncertain=1; return 1; }
  cmp -s "$_ci_config_dir/config.new" "$_ci_config_dir/config.expected" || return 1
  _ci_check=$(crouter_config_checked "$_ci_config_dir/config.new") || return 1
  case $_ci_check in *:1:600:*) ;; *) return 1 ;; esac
}
_ci_config_publish() {
  if [ -z "$_ci_config_dir" ]; then
    [ "$(crouter_config_checked "$_ci_config_path")" = "$_ci_config_meta" ] || return 1
    return 0
  fi
  _ci_publish "$_ci_config_dir/config.new" "$_ci_config_path" "$_ci_config_id" && _ci_rc=0 || _ci_rc=$?
  _ci_config_installed=$_ci_published
  [ "$_ci_rc" -eq 0 ] || return 1
  cmp -s "$_ci_config_path" "$_ci_config_dir/config.expected" &&
    crouter_config_checked "$_ci_config_path" >/dev/null
}
_ci_exec_prepare() {
  [ -x "$_ci_target" ] && return 0
  [ -f "$_ci_target" ] && [ ! -L "$_ci_target" ] || return 1
  _ci_exec_meta=$(crouter_file_meta "$_ci_target") || return 1
  IFS=: read -r _ci_e_d _ci_e_i _ci_e_l _ci_exec_mode_before _ci_e_u _ci_e_s _ci_e_m _ci_e_c <<EOF
$_ci_exec_meta
EOF
  [ "$_ci_e_l" -eq 1 ] || return 1
  _ci_exec_id=$_ci_e_d:$_ci_e_i _ci_exec_size=$_ci_e_s _ci_exec_mtime=$_ci_e_m
  _ci_exec_rc=0
  chmod +x "$_ci_target" || _ci_exec_rc=$?
  _ci_owned "$_ci_target" "$_ci_exec_id" && [ ! -L "$_ci_target" ] || { _ci_uncertain=1; return 1; }
  _ci_exec_meta=$(crouter_file_meta "$_ci_target") || { _ci_uncertain=1; return 1; }
  IFS=: read -r _ci_e_d _ci_e_i _ci_e_l _ci_exec_mode_after _ci_e_u _ci_e_s _ci_e_m _ci_e_c <<EOF
$_ci_exec_meta
EOF
  [ "$_ci_exec_rc" -eq 0 ] && [ -x "$_ci_target" ]
}
_ci_stage_command() {
  if ! ln -s "$_ci_target" "$_ci_lock/new-command"; then
    if [ -L "$_ci_lock/new-command" ] && [ "$(crouter_readlink "$_ci_lock/new-command")" = "$_ci_target" ]; then
      _ci_stage_link_id=$(crouter_inode "$_ci_lock/new-command") || true
    fi
    return 1
  fi
  [ -L "$_ci_lock/new-command" ] && [ "$(crouter_readlink "$_ci_lock/new-command")" = "$_ci_target" ] || return 1
  _ci_stage_link_id=$(crouter_inode "$_ci_lock/new-command") || return 1
}
_ci_stage_record() {
  _ci_expected_record=$(printf 'crouter-install-v1\n%s\n%s\n' "$1" "$2")
  if (umask 077; set -C; printf '%s\n' "$_ci_expected_record" > "$_ci_lock/new-owner"); then
    _ci_stage_record_id=$(crouter_inode "$_ci_lock/new-owner") || return 1
  else
    [ ! -f "$_ci_lock/new-owner" ] || _ci_stage_record_id=$(crouter_inode "$_ci_lock/new-owner")
    return 1
  fi
  [ "$(cat "$_ci_lock/new-owner")" = "$_ci_expected_record" ]
}
_ci_rollback() {
  _ci_lock_owned || { _ci_uncertain=1; return; }
  if [ "$_ci_record_installed" -eq 1 ]; then
    if _ci_owned "$_ci_record" "$_ci_stage_record_id" && [ "$(cat "$_ci_record")" = "$_ci_expected_record" ]; then
      _ci_remove "$_ci_record" "$_ci_stage_record_id" || _ci_uncertain=1
    else _ci_uncertain=1; fi
  fi
  if [ "$_ci_link_installed" -eq 1 ]; then
    if _ci_owned "$_ci_destination" "$_ci_stage_link_id" &&
       [ "$(crouter_readlink "$_ci_destination")" = "$_ci_target" ]; then
      _ci_remove "$_ci_destination" "$_ci_stage_link_id" || _ci_uncertain=1
    else _ci_uncertain=1; fi
  fi
  if [ "$_ci_link_retired" -eq 1 ]; then
    _ci_restore "$_ci_lock/old-command" "$_ci_destination" "$_ci_old_id" || _ci_uncertain=1
  fi
  if [ "$_ci_record_retired" -eq 1 ]; then
    _ci_restore "$_ci_lock/old-owner" "$_ci_record" "$_ci_record_id" || _ci_uncertain=1
  fi
  if [ -n "$_ci_exec_mode_after" ] && [ "$_ci_exec_mode_after" != "$_ci_exec_mode_before" ]; then
    _ci_now_meta=$(crouter_file_meta "$_ci_target") || _ci_uncertain=1
    IFS=: read -r _ci_e_d _ci_e_i _ci_e_l _ci_now_mode _ci_e_u _ci_e_s _ci_e_m _ci_e_c <<EOF
${_ci_now_meta:-}
EOF
    if _ci_owned "$_ci_target" "$_ci_exec_id" && [ ! -L "$_ci_target" ] &&
       [ "$_ci_now_mode" = "$_ci_exec_mode_after" ] &&
       [ "$_ci_e_s" = "$_ci_exec_size" ] && [ "$_ci_e_m" = "$_ci_exec_mtime" ]; then
      chmod "$_ci_exec_mode_before" "$_ci_target" || _ci_uncertain=1
    else _ci_uncertain=1; fi
  fi
  if [ "$_ci_config_installed" -eq 1 ]; then
    if _ci_owned "$_ci_config_path" "$_ci_config_id" &&
       _ci_owned "$_ci_config_dir/config.expected" "$_ci_config_expected_id" &&
       cmp -s "$_ci_config_path" "$_ci_config_dir/config.expected"; then
      _ci_remove "$_ci_config_path" "$_ci_config_id" || _ci_uncertain=1
    else _ci_uncertain=1; fi
  fi
}
_ci_cleanup() {
  _ci_lock_owned || { _ci_uncertain=1; return; }
  if [ "$_ci_uncertain" -eq 0 ]; then
    _ci_remove "$_ci_lock/new-command" "$_ci_stage_link_id" || _ci_uncertain=1
    _ci_remove "$_ci_lock/new-owner" "$_ci_stage_record_id" || _ci_uncertain=1
    if [ "$_ci_committed" -eq 1 ]; then
      _ci_remove "$_ci_lock/old-command" "$_ci_old_id" || _ci_uncertain=1
      _ci_remove "$_ci_lock/old-owner" "$_ci_record_id" || _ci_uncertain=1
    fi
  fi
  if [ "$_ci_uncertain" -eq 0 ] && [ -n "$_ci_config_dir" ]; then
    if _ci_owned "$_ci_config_dir" "$_ci_config_dir_id"; then
      _ci_remove "$_ci_config_dir/config.new" "$_ci_config_id" || _ci_uncertain=1
      _ci_remove "$_ci_config_dir/config.expected" "$_ci_config_expected_id" || _ci_uncertain=1
      [ "$_ci_uncertain" -ne 0 ] || _ci_dir_remove "$_ci_config_dir" "$_ci_config_dir_id" || _ci_uncertain=1
    else _ci_uncertain=1; fi
  fi
  [ "$_ci_uncertain" -ne 0 ] || _ci_dir_remove "$_ci_lock" "$_ci_lock_id" || _ci_uncertain=1
}
_ci_exit() {
  _ci_exit_rc=$1
  trap - EXIT
  trap '' INT TERM HUP
  if [ "$_ci_committed" -eq 0 ]; then _ci_rollback; fi
  _ci_cleanup
  if [ "$_ci_uncertain" -ne 0 ]; then
    printf 'crouter: installation recovery required; preserved verified staging/backups at %s\n' "$_ci_lock" >&2
    [ -z "$_ci_config_dir" ] || printf 'crouter: config staging: %s\n' "$_ci_config_dir" >&2
    exit 1
  fi
  exit "$_ci_exit_rc"
}
_ci_finish() {
  _ci_checkpoint
  _ci_committed=1
  trap '' INT TERM HUP
  _ci_cleanup
  trap - EXIT INT TERM HUP
  if [ "$_ci_uncertain" -ne 0 ]; then
    _ci_error "installation committed, but owned cleanup requires inspection: $_ci_lock"
  fi
}
_ci_install_dir() (
  crouter_path_text_ok "$1" || return 1
  case $1 in /*) _ci_d=$1 ;; *) _ci_d=$(pwd -P)/$1 ;; esac
  if [ "${2:-}" = create ]; then mkdir -p "$_ci_d" || return 1; fi
  [ -d "$_ci_d" ] || return 1
  CDPATH= cd -- "$_ci_d" && pwd -P
)
crouter_install() (
  _ci_absolute=$(_ci_install_dir "$1" create) || _ci_error 'cannot create or resolve installation directory'
  _ci_init "$_ci_absolute" "$1"
  [ -f "$_ci_target" ] && [ ! -L "$_ci_target" ] && crouter_router_file "$_ci_target" ||
    _ci_error 'checkout crouter executable is missing or invalid'
  _ci_lock_take
  _ci_checkpoint
  _ci_record_read || _ci_error "unrecognized installer ownership record: $_ci_record"
  _ci_link_read || _ci_error "install refused; this path is not crouter-owned: $_ci_destination"
  _ci_checkpoint
  _ci_config_prepare || _ci_error 'cannot prepare checked config.sh'
  _ci_checkpoint
  _ci_exec_prepare || _ci_error 'cannot make checkout crouter executable'
  _ci_checkpoint
  _ci_config_publish || _ci_error 'cannot publish checked config.sh'
  _ci_checkpoint
  if [ "$_ci_relation" != current ]; then
    _ci_stage_command || _ci_error 'cannot stage crouter shortcut'
    _ci_checkpoint
    if [ "$_ci_relation" != missing ]; then
      _ci_owned "$_ci_destination" "$_ci_old_id" &&
        [ "$(crouter_readlink "$_ci_destination")" = "$_ci_old_target" ] || _ci_error 'shortcut changed before replacement'
      _ci_retire "$_ci_destination" "$_ci_lock/old-command" "$_ci_old_id" && _ci_rc=0 || _ci_rc=$?
      _ci_link_retired=$_ci_retired
      _ci_checkpoint
      [ "$_ci_rc" -eq 0 ] || _ci_error 'could not retire previous crouter shortcut'
    fi
    _ci_publish "$_ci_lock/new-command" "$_ci_destination" "$_ci_stage_link_id" && _ci_rc=0 || _ci_rc=$?
    _ci_link_installed=$_ci_published
    _ci_checkpoint
    [ "$_ci_rc" -eq 0 ] || _ci_error 'could not publish crouter shortcut'
    _ci_final_link=$_ci_stage_link_id _ci_final_target=$_ci_target
  else
    _ci_final_link=$_ci_old_id _ci_final_target=$_ci_old_target
  fi
  if [ "$_ci_record_state" != valid ] || [ "$_ci_record_link" != "$_ci_final_link" ] ||
     [ "$_ci_record_target" != "$_ci_final_target" ]; then
    _ci_stage_record "$_ci_final_link" "$_ci_final_target" || _ci_error 'cannot stage installer ownership record'
    _ci_checkpoint
    if [ "$_ci_record_state" = valid ]; then
      _ci_retire "$_ci_record" "$_ci_lock/old-owner" "$_ci_record_id" && _ci_rc=0 || _ci_rc=$?
      _ci_record_retired=$_ci_retired
      _ci_checkpoint
      [ "$_ci_rc" -eq 0 ] || _ci_error 'cannot retire prior installer ownership record'
    fi
    _ci_publish "$_ci_lock/new-owner" "$_ci_record" "$_ci_stage_record_id" && _ci_rc=0 || _ci_rc=$?
    _ci_record_installed=$_ci_published
    _ci_checkpoint
    [ "$_ci_rc" -eq 0 ] || _ci_error 'cannot publish installer ownership record'
  fi
  [ "$(_ci_install_dir "$_ci_requested")" = "$_ci_dir" ] &&
    _ci_owned "$_ci_destination" "$_ci_final_link" &&
    [ "$(crouter_readlink "$_ci_destination")" = "$_ci_final_target" ] &&
    [ "$(crouter_resolve_file "$_ci_destination")" = "$_ci_target" ] || _ci_error 'installed shortcut readback failed'
  _ci_finish
  [ "$_ci_config_installed" -ne 1 ] || printf '%s\n' 'Created config.sh from config.example.sh (edit as needed; it is gitignored).'
  printf 'Installed: %s -> %s\n' "$_ci_destination" "$_ci_final_target"
)
crouter_uninstall() (
  _ci_yes=0
  while [ "$#" -gt 0 ]; do
    case $1 in -y|--yes) _ci_yes=1 ;; -h|--help) printf 'usage: crouter uninstall [-y]\n'; return 0 ;;
      *) _ci_error "uninstall: unknown argument '$1'" ;; esac
    shift
  done
  # An explicit INSTALL_DIR wins. Otherwise an actually invoked crouter
  # shortcut knows its own location; direct checkout calls use the default.
  _ci_requested=${CROUTER_INVOKED_INSTALL_DIR:-}
  if [ -z "$_ci_requested" ] && [ "${CROUTER_INVOKED_PATH##*/}" = crouter ] &&
     [ -L "$CROUTER_INVOKED_PATH" ] && [ "$(crouter_resolve_file "$CROUTER_INVOKED_PATH")" = "$ROOT_DIR/bin/crouter" ]; then
    _ci_requested=$(dirname -- "$CROUTER_INVOKED_PATH")
  fi
  if [ -z "$_ci_requested" ]; then
    [ -n "${HOME:-}" ] || _ci_error 'INSTALL_DIR or HOME is required'
    _ci_requested=$HOME/.local/bin
    # Old direct-checkout invocations could specify the installation path in
    # config. Prefer a real default shortcut; consult only checked config in a
    # subshell for this compatibility case, never for an invoked/explicit path.
    if [ "$(crouter_resolve_file "$_ci_requested/crouter" 2>/dev/null)" != "$ROOT_DIR/bin/crouter" ]; then
      _ci_saved_dir=$(
        INSTALL_DIR= LOG_DIR=${LOG_DIR:-$ROOT_DIR/logs} STATE_DIR=${STATE_DIR:-$ROOT_DIR/.state}
        crouter_source_pair "$ROOT_DIR/.state/migration-env.sh" "$ROOT_DIR/config.sh" >/dev/null 2>&1 || exit 1
        printf '%s' "$INSTALL_DIR"
      ) || _ci_saved_dir=
      [ -z "$_ci_saved_dir" ] || _ci_requested=$_ci_saved_dir
    fi
  fi
  [ -e "$_ci_requested" ] || [ -L "$_ci_requested" ] || return 0
  _ci_absolute=$(_ci_install_dir "$_ci_requested") || _ci_error 'cannot resolve uninstall directory'
  _ci_init "$_ci_absolute" "$_ci_requested"
  _ci_record_read || true # an unrelated/invalid record remains untouched
  if ! _ci_link_read || [ "$_ci_relation" != current ]; then
    [ "$_ci_relation" = missing ] || printf 'skipped non-crouter shortcut: %s\n' "$_ci_destination"
    return 0
  fi
  _ci_confirm_id=$_ci_old_id _ci_confirm_target=$_ci_old_target
  if [ "$_ci_yes" -eq 0 ]; then
    printf 'remove crouter from %s? [y/N] ' "$_ci_dir" >/dev/tty || return 0
    _ci_answer=; IFS= read -r _ci_answer </dev/tty || _ci_answer=
    case $_ci_answer in y|Y|yes|YES) ;; *) printf 'aborted\n'; return 0 ;; esac
  fi
  _ci_lock_take
  _ci_checkpoint
  _ci_record_read || true
  _ci_link_read && [ "$_ci_relation" = current ] &&
    [ "$_ci_old_id" = "$_ci_confirm_id" ] && [ "$_ci_old_target" = "$_ci_confirm_target" ] ||
      _ci_error 'shortcut changed after inspection; retry uninstall'
  _ci_retire "$_ci_destination" "$_ci_lock/old-command" "$_ci_old_id" && _ci_rc=0 || _ci_rc=$?
  _ci_link_retired=$_ci_retired
  _ci_checkpoint
  [ "$_ci_rc" -eq 0 ] || _ci_error 'could not retire owned crouter shortcut'
  if [ "$_ci_record_state" = valid ] && [ "$_ci_record_link" = "$_ci_old_id" ] &&
     [ "$_ci_record_target" = "$_ci_old_target" ]; then
    _ci_retire "$_ci_record" "$_ci_lock/old-owner" "$_ci_record_id" && _ci_rc=0 || _ci_rc=$?
    _ci_record_retired=$_ci_retired
    _ci_checkpoint
    [ "$_ci_rc" -eq 0 ] || _ci_error 'could not retire owned installer record'
  fi
  _ci_absent "$_ci_destination" || _ci_error 'shortcut reappeared during uninstall'
  _ci_finish
  printf 'removed %s\n' "$_ci_destination"
)
