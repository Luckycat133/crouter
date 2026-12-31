# Zsh completion for crouter.
# Source it from your .zshrc, or drop it into a directory on your $fpath
# (named `_crouter` there).

_crouter_providers() {
  local dir="${CROUTER_PROVIDERS_DIR:-$(cd "$(dirname "${(%):-%x}")/../providers" && pwd)}"
  [[ -d "$dir" ]] || return
  local f
  for f in "$dir"/*.sh; do
    [[ -f "$f" ]] || continue
    case "$(basename "$f")" in
      lib*) continue ;;
    esac
    basename "$f" .sh
  done
}

_crouter_complete() {
  local -a cmds providers native_apps candidates
  local app i model_action model_refresh
  cmds=(use state claude app all models list doctor add remove provider config migrate logs uninstall help --version)
  providers=(${(f)"$(_crouter_providers)"})
  native_apps=(claude codex gemini opencode copilot cursor kiro qoder kimi qwen amp vibe muse kilo)
  if (( CURRENT == 2 )); then
    # Position 1 is either a subcommand or a provider name (`crouter deepseek`).
    compadd -- $cmds $providers
    return
  fi
  candidates=()
  case "$words[2]" in
    app)
      (( CURRENT != 3 )) || candidates=(list $native_apps) ;;
    use)
      if (( CURRENT == 3 )); then
        candidates=(--clear $providers)
        for app in $native_apps; do candidates+=("app/$app"); done
      fi ;;
    state)
      (( CURRENT != 3 )) || candidates=(recover) ;;
    models)
      if (( CURRENT == 3 )); then
        candidates=(--local-json $providers)
      elif [[ "$words[3]" != --local-json && "${words[4]:-}" != --add-local &&
              "${words[CURRENT-1]}" != --set ]]; then
        model_action=0 model_refresh=0
        for ((i = 4; i < CURRENT; i++)); do
          case "${words[i]}" in
            --list|--list-free|--current|--set) model_action=1 ;;
            --refresh) model_refresh=1 ;;
          esac
        done
        (( model_action )) || candidates=(--list --list-free --current --set)
        (( model_refresh )) || candidates+=(--refresh)
        if (( CURRENT == 4 )); then
          case "$words[3]" in
            mlx-vlm|llama-cpp|splash|bonsai) candidates+=(--add-local) ;;
          esac
        fi
      fi ;;
    doctor)
      (( CURRENT != 3 )) || candidates=($providers) ;;
    remove)
      if (( CURRENT == 3 )); then
        candidates=($providers)
      elif [[ "${words[CURRENT-1]}" == --surface ]]; then
        candidates=(plan api)
      else
        candidates=(--surface --name -y --yes)
      fi ;;
    add)
      if (( CURRENT == 3 )); then
        candidates=(--all -a $providers)
      elif [[ "${words[CURRENT-1]}" == --surface ]]; then
        candidates=(plan api)
      else
        candidates=(--all --surface --name --stdin)
      fi ;;
    provider)
      if (( CURRENT == 3 )); then
        candidates=(show $providers)
      elif (( CURRENT == 4 )) && [[ "$words[3]" == show ]]; then
        candidates=($providers)
      fi ;;
    migrate)
      if (( CURRENT == 3 )); then
        candidates=(export import verify)
      elif (( CURRENT >= 5 )); then
        candidates=(--password-stdin --state-dir)
        [[ "$words[3]" != import ]] || candidates+=(--yes)
        [[ "$words[3]" == export ]] || candidates+=(--portable)
      fi ;;
    config)
      (( CURRENT != 3 )) || candidates=(show path) ;;
    logs)
      if (( CURRENT == 3 )); then
        candidates=(list tail)
      elif (( CURRENT == 4 )) && [[ "$words[3]" == tail ]]; then
        candidates=($providers)
      fi ;;
    list)
      if (( CURRENT == 3 )); then
        candidates=(--all -a keys $providers)
      elif (( CURRENT == 4 )) && [[ "$words[3]" == keys ]]; then
        candidates=($providers)
      fi ;;
    all)
      (( CURRENT != 3 )) || candidates=(--check) ;;
    uninstall)
      (( CURRENT != 3 )) || candidates=(-y --yes) ;;
  esac
  if (( ${#candidates} )); then compadd -- $candidates; fi
  return 0
}
compdef _crouter_complete crouter
