#!/bin/sh
# Shell-only compatibility for target selection and old installations without
# Node.js. Own the same publication lock as the Node model state transaction.
_crouter_state_dir() {
  _csd_base=${XDG_STATE_HOME:-${HOME:-}/.local/state}
  [ -n "${XDG_STATE_HOME:-}${HOME:-}" ] || return 1
  case $_csd_base in /*) ;; *) return 1 ;; esac
  _csd_dir=$_csd_base/crouter
  [ ! -L "$_csd_dir" ] || return 1
  if [ -e "$_csd_dir" ] && [ ! -d "$_csd_dir" ]; then return 1; fi
  printf '%s' "$_csd_dir"
}
_crouter_state_unlocked() {
  [ ! -e "$1/.model-state.lock" ] && [ ! -L "$1/.model-state.lock" ]
}
_crouter_state_lock() {
  _csl_dir=$1
  (umask 077; mkdir -p "$_csl_dir") || return 1
  [ ! -L "$_csl_dir" ] && [ -d "$_csl_dir" ] || return 1
  _csl_lock=$_csl_dir/.model-state.lock
  (umask 077; mkdir "$_csl_lock") 2>/dev/null || return 1
  _csl_owner=$(printf '{"schema":1,"pid":%s,"token":"shell-%s","kind":"shell"}' "$$" "$$")
  (umask 077; printf '%s' "$_csl_owner" > "$_csl_lock/owner.json") || { rmdir "$_csl_lock" 2>/dev/null || true; return 1; }
  _csl_preserve=0
  trap '_crouter_state_unlock' EXIT
  trap '_csl_preserve=1; exit 130' INT
  trap '_csl_preserve=1; exit 143' TERM HUP
}
_crouter_state_unlock() {
  [ "${_csl_preserve:-1}" -eq 0 ] || return 0
  if [ -n "${_csl_lock:-}" ] && [ -d "$_csl_lock" ] && [ ! -L "$_csl_lock" ] &&
     [ "$(cat "$_csl_lock/owner.json" 2>/dev/null || true)" = "${_csl_owner:-}" ]; then
    rm -f "$_csl_lock/owner.json" "$_csl_lock/selection.new" "$_csl_lock/model.new" || return 1
    rmdir "$_csl_lock" || return 1
  else return 1; fi
  trap - EXIT INT TERM HUP
}
