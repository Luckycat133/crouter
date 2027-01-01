#!/bin/sh
# Runs in a clean env -i shell. The private pipe is a typed line protocol,
# not shell source: N<name>, zero or more L<line> (with newline), E<last>, X.
# Never evaluate a record; export a validated name/value using a shell builtin.
set -u
_CROUTER_WIRE_NL='
'
_CROUTER_WIRE_SEEN=
_CROUTER_WIRE_COUNT=0
_crouter_wire_fail() { printf '%s\n' 'crouter: invalid or incomplete launch environment' >&2; exit 125; }
[ "$#" -gt 0 ] || _crouter_wire_fail
while IFS= read -r _CROUTER_WIRE_HEADER; do
  case $_CROUTER_WIRE_HEADER in
    X)
      # A deliberate terminal marker distinguishes a complete list from an
      # interrupted producer. Restore the original caller stdin, not the pipe.
      unset PWD OLDPWD SHLVL _ 2>/dev/null || true
      exec "$@" <&3 3<&- ;;
    N*) _CROUTER_WIRE_KEY=${_CROUTER_WIRE_HEADER#N} ;;
    *) _crouter_wire_fail ;;
  esac
  case $_CROUTER_WIRE_KEY in
    ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*|_CROUTER_WIRE_*|IFS|ENV|BASH_ENV) _crouter_wire_fail ;;
  esac
  case " $_CROUTER_WIRE_SEEN " in *" $_CROUTER_WIRE_KEY "*) _crouter_wire_fail ;; esac
  _CROUTER_WIRE_SEEN="$_CROUTER_WIRE_SEEN $_CROUTER_WIRE_KEY"
  _CROUTER_WIRE_COUNT=$((_CROUTER_WIRE_COUNT+1))
  [ "$_CROUTER_WIRE_COUNT" -le 512 ] || _crouter_wire_fail
  _CROUTER_WIRE_VALUE= _CROUTER_WIRE_COMPLETE=0
  while IFS= read -r _CROUTER_WIRE_LINE; do
    case $_CROUTER_WIRE_LINE in
      L*) _CROUTER_WIRE_VALUE="${_CROUTER_WIRE_VALUE}${_CROUTER_WIRE_LINE#L}${_CROUTER_WIRE_NL}" ;;
      E*) _CROUTER_WIRE_VALUE="${_CROUTER_WIRE_VALUE}${_CROUTER_WIRE_LINE#E}"; _CROUTER_WIRE_COMPLETE=1; break ;;
      *) _crouter_wire_fail ;;
    esac
  done
  [ "$_CROUTER_WIRE_COMPLETE" -eq 1 ] || _crouter_wire_fail
  export "$_CROUTER_WIRE_KEY=$_CROUTER_WIRE_VALUE" || _crouter_wire_fail
done
_crouter_wire_fail
