# Clean Development 2026.12.3 environment routing for macOS.
# Loaded by EVERY zsh through ~/.zshenv (interactive or not, login or not; agent tool shells included) and sourced by
# bash 3.2 scripts. macOS path_helper reorders PATH in login shells, so the last line of ~/.zprofile puts it right again
# without the rest of the work: DEV_ENV_PATH_ONLY=1; . "$HOME/dev/machine/env.zsh"
# Keep it to what zsh and bash 3.2 share. Idempotent. Never prints to stdout, never exits, last command succeeds, and an
# ordinary start needs no fork. Messages go to stderr, in interactive shells only.
# It writes three things: missing routed folders below the cache root (private to the user), a missing work folder and the
# empty probe file in the external cache. With DEV_ENV_INSPECT_ONLY=1 (which also skips env.private.zsh) and in a root
# shell it writes none of them: folders that root made in the user's cache would be closed to the user afterwards.
#
# CONTRACT.md lists every exported variable. The rules behind them, all from ~/dev/machine/storage.conf:
# Mode: external when the configured volume is mounted and $EXTERNAL_CACHE on it accepts writes, otherwise internal, which
#   is normal and not an error. Every shell decides for itself, so storage follows the drive. Caches, builds and agent
#   scratch all go to the selected root; nothing falls back to the defaults of the tools.
# Agent shells: CLAUDE_CODE_SESSION_ID (Claude Code sets it in every Bash tool and hook process) or CODEX_THREAD_ID (Codex
#   sets it in every exec command) names the key, c-<last 12 characters> or x-<last 12 characters>. A non-empty
#   CLAUDE_CODE_SESSION_ID wins, so Codex's shell_environment_policy.set blanks it. An ID that is short or holds a
#   placeholder word gets no key.
# Terminal shells (Warp, launchd, scripts) keep the macOS per-user TMPDIR, repaired only when it is missing, on removable
#   media or in agent scratch.
# Work root: CLEAN_DEV_WORK holds worktrees and jobs. With DEV_EXTERNAL set: $DEV_EXTERNAL/work in external mode. Without
#   it: in external mode the parent of LAB_ROOT below the mounted volume, then EXTERNAL_ROOT. Otherwise ~/dev/work. Never
#   ~/dev/machine, whose files every shell runs.
# Layout: a DEV_LAYOUT or DEV_EXTERNAL_LAYOUT entry that names a DEV_ variable exports it. Layout values are literal text,
#   and a problem in a layout line never changes routing. The runtime reads the rest of the layout.
#
# Precedence: CLEAN_DEV_STAMP="<mode>|<root>|<key>" is exported. When an inherited stamp equals the one computed here, the
#   shell sits in a tree this file already routed: a routing variable that arrives non-empty is KEPT (a script's deliberate
#   override survives nested zsh -c), and the routed folders are not looked at again. Otherwise the routing variables are
#   reset (a sloppy parent is corrected; a mode change re-routes everything). An agent shell always resets
#   CLEAN_DEV_SCRATCH, CLEAN_DEV_BUILDS and TMPDIR, so that every command of a session shares one private place: a script
#   that wants its own TMPDIR sets it inside the shell that uses it. Locale, toolchain homes, application settings and
#   other machine preferences are left to the host.
# Test only: DEV_STORAGE_VOLUME_TEST=mounted (alias present) skips the mount check, for fixture volumes on the test's own
#   disk; =absent treats the volume as absent; any other value is the normal check.

# ---- PATH: expose the installed Clean Development command; preserve host toolchain and application paths. -----------
__cd_path_front() {
  __np=""
  for __e in "$@"; do
    [ -n "$__e" ] || continue
    case ":$__np:" in *":$__e:"*) ;; *) __np="${__np:+$__np:}$__e" ;; esac
  done
  __old="${PATH:-}"
  while [ -n "$__old" ]; do
    case $__old in *:*) __e="${__old%%:*}"; __old="${__old#*:}" ;; *) __e="$__old"; __old="" ;; esac
    [ -n "$__e" ] || continue
    case "$__e" in "$HOME/Library/Application Support/clean-development/bin") continue ;; esac
    case ":$__np:" in *":$__e:"*) ;; *) __np="${__np:+$__np:}$__e" ;; esac
  done
  PATH="$__np"
  unset __np __old __e
}
if [ "${DEV_ENV_PATH_ONLY:-}" = 1 ]; then
  unset DEV_ENV_PATH_ONLY
  __cd_path_front "$HOME/dev/machine/bin"
  export PATH
  unset -f __cd_path_front
  return 0
fi

export DEV="$HOME/dev"
export DEVMACHINE="$DEV/machine"
export CLEAN_DEV_VERSION=2026.12.3

# ---- storage.conf (defaults first; the file may override every key) -------------------------------------------
# The accepted key set matches the runtime's reader, so one file stays valid for both. Only the path keys route here;
# the other keys are validated and ignored (keys the sample no longer carries stay accepted for existing files).
# The keys are ordinary names that the host may use itself, even as readonly ones. The value of KEY is therefore kept in
# __cd_c_KEY, and only env.private.zsh gets to see the ordinary names; see __cd_host below.
unset __cd_c_DEV_EXTERNAL
__cd_c_EXTERNAL_VOLUME=External
__cd_c_EXTERNAL_VOLUME_ID=
__cd_c_EXTERNAL_ROOT=/Volumes/External/dev
__cd_c_EXTERNAL_CACHE=/Volumes/External/dev/cache
__cd_c_INTERNAL_ROOT="$DEVMACHINE/cache"
__cd_c_LAB_ROOT=/Volumes/External/dev/lab
__cd_c_MODELS_ROOT=/Volumes/External/models
__cd_conf_ok=1
# __cd_writable NAME: NAME takes any text; its value is then lost. Otherwise NAME keeps its value. A refused assignment to a
#   readonly name ends this file, a POSIX-mode Bash and a shell with errexit. "printf -v" inside eval only fails there; Bash
#   3.2 does not even say so, so the value decides. Two words, because a readonly name can hold one of them. An integer name
#   takes them for variables, so they have to exist.
__cd_yes=''; __cd_no=''
__cd_writable() {
  eval "__cd_was=\${$1-}"
  for __cd_try in __cd_yes __cd_no; do
    eval "printf -v $1 %s $__cd_try" 2>/dev/null || :
    if eval "[ \"\${$1-}\" != $__cd_try ]"; then
      eval "printf -v $1 %s \"\$__cd_was\"" 2>/dev/null || :
      return 1
    fi
  done
}
# Writes are for the user's own shells: an inspection promises none, and what root creates here the user cannot change.
__cd_write=1
if [ "${DEV_ENV_INSPECT_ONLY:-}" = 1 ] || [ "${EUID:-}" = 0 ]; then __cd_write=0; fi
# storage.conf is data, not a shell programme. Parse without forks or evaluating file contents.
# Only validated variable NAMES enter eval; substituted values are never parsed as shell syntax.
__cd_defined='|HOME|'
__cd_lay=''
# __cd_layvar NAME: NAME may be exported for a layout folder (DEV_ plus capitals, digits and _; not a reserved name).
__cd_layvar() {
  case "$1" in DEV_[ABCDEFGHIJKLMNOPQRSTUVWXYZ]*) ;; *) return 1 ;; esac
  case "$1" in *[!ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_]*) return 1 ;; esac
  case "$1" in DEV_ENV_*|DEV_STORAGE_*|DEV_CACHE_*|DEV_EXTERNAL|DEV_EXTERNAL_*|DEV_LAYOUT*|DEV_IGNORE*|DEV_RULE*|\
    DEV_REPO_DIRS|DEV_SIZE_DIRS|DEV_TOP_*|DEV_DOT_*) return 1 ;; esac
  return 0
}
# A problem on a layout line is a layout error (the runtime reports it); it never changes routing.
__cd_bad() { [ "$__cd_lk" = 1 ] || __cd_conf_ok=0; }
# The white space both readers trim. [[:space:]] would depend on the locale. A byte order mark is none of it, so it makes
# the first line, and with it the policy, invalid.
__cd_ws=$' \t\r\v\f'
if [ -f "$DEVMACHINE/storage.conf" ] && [ -r "$DEVMACHINE/storage.conf" ]; then
  while IFS= read -r __cd_line || [ -n "$__cd_line" ]; do
    case "$__cd_line" in ''|\#*) continue ;; esac
    __cd_line="${__cd_line#"${__cd_line%%[!$__cd_ws]*}"}"
    __cd_line="${__cd_line%"${__cd_line##*[!$__cd_ws]}"}"
    case "$__cd_line" in ''|\#*) continue ;; *=*) ;; *) __cd_conf_ok=0; continue ;; esac
    __cd_k="${__cd_line%%=*}"; __cd_v="${__cd_line#*=}"; __cd_lk=0
    case "$__cd_k" in
      STORAGE_CONF_VERSION|EXTERNAL_VOLUME|EXTERNAL_VOLUME_ID|EXTERNAL_ROOT|EXTERNAL_CACHE|INTERNAL_ROOT|LAB_ROOT|MODELS_ROOT|SD_VOLUME|\
      DEPS_CAP_GB|DEPS_MIN_IDLE_HOURS|EXTERNAL_BUILD_DAYS|EXTERNAL_PRUNE_EVERY_DAYS|INTERNAL_BUILD_IDLE_HOURS|\
      SESSION_STALE_HOURS|BIG_DOWNLOAD_GB|INTERNAL_MIN_FREE_GB|DEV_TOP_ALLOW|HOME_DOT_ALLOW|HOME_DOTFILE_ALLOW|DEV_DOT_ALLOW|\
      DEV_EXTERNAL|DEV_LAYOUT|DEV_EXTERNAL_LAYOUT|DEV_RULE|DEV_IGNORE|DEV_EXTERNAL_IGNORE|DEV_REPO_DIRS|DEV_SIZE_DIRS) ;;
      *) __cd_conf_ok=0; continue ;;
    esac
    case "$__cd_k" in DEV_LAYOUT|DEV_EXTERNAL_LAYOUT|DEV_RULE|DEV_IGNORE|DEV_EXTERNAL_IGNORE|DEV_REPO_DIRS|DEV_SIZE_DIRS) __cd_lk=1 ;; esac
    case "$__cd_v" in *'`'*|*'$('* ) __cd_bad; continue ;; esac
    # Layout values are literal text. Elsewhere $NAME and ${NAME} name an earlier key (or HOME), a $ before any
    # other character is literal, and a ${ that does not form ${NAME} is invalid (the runtime applies the same rule).
    __cd_expand=1
    [ "$__cd_lk" = 1 ] && __cd_expand=0
    case "$__cd_v" in
      \') __cd_bad; continue ;;
      \'*) case "$__cd_v" in *\') __cd_v="${__cd_v#\'}"; __cd_v="${__cd_v%\'}"; __cd_expand=0 ;; *) __cd_bad; continue ;; esac ;;
      \") __cd_bad; continue ;;
      \"*) case "$__cd_v" in *\") __cd_v="${__cd_v#\"}"; __cd_v="${__cd_v%\"}" ;; *) __cd_bad; continue ;; esac ;;
      *[$__cd_ws]*) __cd_bad; continue ;;
    esac
    if [ "$__cd_expand" = 1 ]; then
      __cd_rest="$__cd_v"; __cd_result=''
      while :; do
        case "$__cd_rest" in *'$'*) ;; *) break ;; esac
        __cd_result="$__cd_result${__cd_rest%%\$*}"; __cd_rest="${__cd_rest#*\$}"
        case "$__cd_rest" in
          \{*\}*) __cd_name="${__cd_rest%%\}*}"; __cd_name="${__cd_name#\{}"; __cd_rest="${__cd_rest#*\}}" ;;
          \{*) __cd_conf_ok=0; __cd_rest=''; break ;;
          [_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz]*)
            __cd_name="${__cd_rest%%[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_]*}"; __cd_rest="${__cd_rest#"$__cd_name"}" ;;
          *) __cd_result="$__cd_result\$"; continue ;;
        esac
        case "$__cd_name" in ''|[0123456789]*|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_]*) __cd_conf_ok=0; __cd_rest=''; break ;; esac
        case "$__cd_defined" in *"|$__cd_name|"*) if [ "$__cd_name" = HOME ]; then __cd_repl="$HOME"; else eval "__cd_repl=\${__cd_c_$__cd_name-}"; fi ;; *) __cd_conf_ok=0; __cd_repl='' ;; esac
        __cd_result="$__cd_result$__cd_repl"
      done
      __cd_v="$__cd_result$__cd_rest"
    fi
    # Repeatable layout keys add one entry per line and cannot be referenced as $KEY. A layout entry is
    # "<folder> <class> [DEV_VAR] <purpose>" with single spaces; a valid, unreserved DEV_VAR is exported below, for the first
    # entry that names it.
    case $__cd_k in
      DEV_LAYOUT|DEV_EXTERNAL_LAYOUT)
        __cd_ln="${__cd_v%% *}"; __cd_lr="${__cd_v#"$__cd_ln"}"; __cd_lr="${__cd_lr# }"
        __cd_lc="${__cd_lr%% *}"; __cd_lr="${__cd_lr#"$__cd_lc"}"; __cd_lr="${__cd_lr# }"
        __cd_lv="${__cd_lr%% *}"
        case "$__cd_ln" in ''|.|..|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*) __cd_lv='' ;; esac
        case "$__cd_lc" in keep|managed|rebuild|scratch) ;; *) __cd_lv='' ;; esac
        __cd_layvar "$__cd_lv" || __cd_lv=''
        case "$__cd_lay" in *":$__cd_lv:"*) __cd_lv='' ;; esac
        if [ -n "$__cd_lv" ]; then
          if [ "$__cd_k" = DEV_LAYOUT ]; then __cd_lay="${__cd_lay}m:$__cd_lv:$__cd_ln;"; else __cd_lay="${__cd_lay}e:$__cd_lv:$__cd_ln;"; fi
        fi
        continue ;;
      DEV_RULE) continue ;;
    esac
    eval "__cd_c_$__cd_k=\$__cd_v"
    __cd_defined="$__cd_defined$__cd_k|"
  done < "$DEVMACHINE/storage.conf"
elif [ -e "$DEVMACHINE/storage.conf" ]; then
  # A policy that is there but cannot be read is not the default policy.
  __cd_conf_ok=0
fi
# The runtime computes dependent defaults in the same order when keys are omitted.
case "$__cd_defined" in *'|EXTERNAL_ROOT|'*) ;; *) __cd_c_EXTERNAL_ROOT="/Volumes/$__cd_c_EXTERNAL_VOLUME/dev" ;; esac
case "$__cd_defined" in *'|EXTERNAL_CACHE|'*) ;; *) __cd_c_EXTERNAL_CACHE="$__cd_c_EXTERNAL_ROOT/cache" ;; esac
case "$__cd_defined" in *'|LAB_ROOT|'*) ;; *) __cd_c_LAB_ROOT="/Volumes/$__cd_c_EXTERNAL_VOLUME/dev/lab" ;; esac
case "$__cd_defined" in *'|MODELS_ROOT|'*) ;; *) __cd_c_MODELS_ROOT="/Volumes/$__cd_c_EXTERNAL_VOLUME/models" ;; esac
case "$__cd_c_EXTERNAL_VOLUME" in ''|*/*|.|..) __cd_conf_ok=0 ;; esac
case "$__cd_defined" in *'|EXTERNAL_VOLUME_ID|'*)
  case "$__cd_c_EXTERNAL_VOLUME_ID" in *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-]*) __cd_conf_ok=0 ;; esac
  if [ "${#__cd_c_EXTERNAL_VOLUME_ID}" -lt 8 ] || [ "${#__cd_c_EXTERNAL_VOLUME_ID}" -gt 64 ]; then __cd_conf_ok=0; fi ;;
esac
# __cd_norm NAME: absolute path without . or .. components; collapse // and drop trailing slashes.
__cd_norm() {
  eval "__cd_p=\${$1-}"
  case "$__cd_p" in /*) ;; *) __cd_conf_ok=0 ;; esac
  case "/$__cd_p/" in */../*|*/./*) __cd_conf_ok=0 ;; esac
  while :; do
    case "$__cd_p" in *//*) __cd_p="${__cd_p%%//*}/${__cd_p#*//}" ;; *) break ;; esac
  done
  while [ "$__cd_p" != / ]; do
    case "$__cd_p" in */) __cd_p="${__cd_p%/}" ;; *) break ;; esac
  done
  eval "$1=\$__cd_p"
}
for __cd_k in EXTERNAL_ROOT EXTERNAL_CACHE INTERNAL_ROOT LAB_ROOT MODELS_ROOT; do __cd_norm "__cd_c_$__cd_k"; done
case "$__cd_c_EXTERNAL_ROOT" in */Volumes/"$__cd_c_EXTERNAL_VOLUME"|*/Volumes/"$__cd_c_EXTERNAL_VOLUME"/*) ;; *) __cd_conf_ok=0 ;; esac
__cd_mp="${__cd_c_EXTERNAL_ROOT%%/Volumes/"$__cd_c_EXTERNAL_VOLUME"*}/Volumes/$__cd_c_EXTERNAL_VOLUME"
# DEV_EXTERNAL: the external dev root, at or below the mount point (default: the volume's dev folder).
case "$__cd_defined" in
  *'|DEV_EXTERNAL|'*)
    __cd_norm __cd_c_DEV_EXTERNAL
    case "$__cd_c_DEV_EXTERNAL" in "$__cd_mp"|"$__cd_mp"/*) ;; *) __cd_conf_ok=0 ;; esac ;;
  *) __cd_c_DEV_EXTERNAL="$__cd_mp/dev" ;;
esac
case "$__cd_c_EXTERNAL_CACHE" in "$__cd_c_EXTERNAL_ROOT"/*) ;; *) __cd_conf_ok=0 ;; esac
for __cd_k in DEPS_CAP_GB DEPS_MIN_IDLE_HOURS EXTERNAL_BUILD_DAYS EXTERNAL_PRUNE_EVERY_DAYS INTERNAL_BUILD_IDLE_HOURS SESSION_STALE_HOURS BIG_DOWNLOAD_GB INTERNAL_MIN_FREE_GB; do
  # Absent numeric keys use the runtime defaults; supplied values are non-negative plain decimals.
  case "$__cd_defined" in *"|$__cd_k|"*)
    eval "__cd_v=\${__cd_c_$__cd_k-}"
    case "$__cd_v" in ''|.|*[!0-9.]*|*.*.*) __cd_conf_ok=0 ;; esac ;;
  esac
done
for __cd_cache in "$__cd_c_INTERNAL_ROOT" "$__cd_c_EXTERNAL_CACHE"; do
  case "$__cd_cache" in /) __cd_conf_ok=0 ;; esac
  for __cd_p in "$HOME" "$DEV" "$DEVMACHINE" "$DEV/source" "$__cd_c_LAB_ROOT" "$__cd_c_MODELS_ROOT"; do
    case "$__cd_p/" in "$__cd_cache/"*) __cd_conf_ok=0 ;; esac
  done
  case "$__cd_cache/" in /|"$DEV/source/"*|"$DEVMACHINE/state/"*|"$DEVMACHINE/toolchains/"*|"$__cd_c_LAB_ROOT/"*|"$__cd_c_MODELS_ROOT/"*) __cd_conf_ok=0 ;; esac
done
case "$__cd_c_INTERNAL_ROOT/" in "$__cd_c_EXTERNAL_CACHE/"*) __cd_conf_ok=0 ;; esac
case "$__cd_c_EXTERNAL_CACHE/" in "$__cd_c_INTERNAL_ROOT/"*) __cd_conf_ok=0 ;; esac
if [ "$__cd_conf_ok" != 1 ]; then
  case $- in *i*) printf 'env.zsh: storage.conf is invalid; external storage disabled. For the cause, run: clean-development report --check\n' >&2 ;; esac
  __cd_c_INTERNAL_ROOT="$DEVMACHINE/cache"
  case "$__cd_c_DEV_EXTERNAL" in /*) ;; *) __cd_c_DEV_EXTERNAL="/Volumes/$__cd_c_EXTERNAL_VOLUME/dev" ;; esac
fi

# ---- agent key ----------------------------------------------------------------------------------------------------
__cd_id=""; __cd_h=""; __cd_key=""; __cd_idbad=""
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then __cd_id="$CLAUDE_CODE_SESSION_ID"; __cd_h=c
elif [ -n "${CODEX_THREAD_ID:-}" ]; then __cd_id="$CODEX_THREAD_ID"; __cd_h=x
fi
# 12+ ASCII letters/digits/_/-, no lower- or uppercase placeholder token at hyphen/underscore boundaries.
if [ -n "$__cd_id" ]; then
  [ "${#__cd_id}" -ge 12 ] || __cd_idbad="shorter than 12 characters"
  # Explicit ASCII list: bracket ranges are locale-dependent (bash 3.2 under UTF-8 accepted "é" in A-Z).
  case "$__cd_id" in *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*) __cd_idbad="non-ASCII or invalid character" ;; esac
  case "-$__cd_id-" in
    *[-_]unset[-_]*|*[-_]UNSET[-_]*|*[-_]placeholder[-_]*|*[-_]PLACEHOLDER[-_]*|*[-_]changeme[-_]*|*[-_]CHANGEME[-_]*|\
    *[-_]dummy[-_]*|*[-_]DUMMY[-_]*|*[-_]example[-_]*|*[-_]EXAMPLE[-_]*|*[-_]stub[-_]*|*[-_]STUB[-_]*|\
    *[-_]undefined[-_]*|*[-_]UNDEFINED[-_]*|*[-_]null[-_]*|*[-_]NULL[-_]*|*[-_]none[-_]*|*[-_]NONE[-_]*|*[-_]todo[-_]*|*[-_]TODO[-_]*)
      __cd_idbad="placeholder value" ;;
  esac
fi
if [ -n "$__cd_id" ] && [ -z "$__cd_idbad" ]; then
  __cd_pre="${__cd_id%????????????}"
  if [ "$__cd_pre" = "$__cd_id" ]; then __cd_tail="$__cd_id"; else __cd_tail="${__cd_id#"$__cd_pre"}"; fi
  __cd_key="$__cd_h-$__cd_tail"
elif [ -n "$__cd_idbad" ]; then
  case $- in *i*) printf 'env.zsh: agent id rejected (%s); this shell gets no agent scratch\n' "$__cd_idbad" >&2 ;; esac
fi

# ---- mode (without a fork) ------------------------------------------------------------------------------------------
# __cd_plain ANCHOR PATH: PATH is ANCHOR or below it, and ANCHOR and every component below it are directories that are
#   not symlinks (the runtime applies the same rule before it uses a cache or work root).
__cd_plain() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  case "$2" in "$1") return 0 ;; "$1"/*) ;; *) return 1 ;; esac
  __cd_pp="$1"; __cd_pr="${2#"$1"/}"
  while [ -n "$__cd_pr" ]; do
    __cd_pc="${__cd_pr%%/*}"
    if [ "$__cd_pc" = "$__cd_pr" ]; then __cd_pr=''; else __cd_pr="${__cd_pr#*/}"; fi
    [ -n "$__cd_pc" ] || continue
    __cd_pp="$__cd_pp/$__cd_pc"
    if [ -L "$__cd_pp" ] || [ ! -d "$__cd_pp" ]; then return 1; fi
  done
  return 0
}
# __cd_wdir ANCHOR PATH: __cd_plain, and PATH is writable and searchable.
__cd_wdir() { __cd_plain "$1" "$2" && [ -w "$2" ] && [ -x "$2" ]; }
# __cd_id_ok FILE: without EXTERNAL_VOLUME_ID the volume's name is the only check; with it, the first line of the regular
#   FILE must be that value, so that another volume of the same name cannot supply the caches.
__cd_id_ok() {
  [ -n "$__cd_c_EXTERNAL_VOLUME_ID" ] || return 0
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  __cd_line=''
  { IFS= read -r __cd_line < "$1" || :; } 2>/dev/null
  [ "$__cd_line" = "$__cd_c_EXTERNAL_VOLUME_ID" ]
}
# __cd_probe FILE: FILE opens for writing. test -w answers from the permission bits and misses a volume that macOS keeps
#   this app from writing to. Appending nothing changes no byte; only a missing file is created (">|" for noclobber). The
#   redirection is on a brace group because a failed one on ":" itself ends a POSIX-mode Bash.
__cd_probe() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    [ -f "$1" ] && [ ! -L "$1" ] || return 1
    { { :; } >> "$1"; } 2>/dev/null
  else
    { { :; } >| "$1"; } 2>/dev/null
  fi
}
__cd_ext_ok() {
  [ "${DEV_STORAGE_VOLUME_TEST:-}" = absent ] && return 1
  [ "$__cd_conf_ok" = 1 ] || return 1
  __cd_wdir "$__cd_mp" "$__cd_c_EXTERNAL_CACHE" || return 1
  # A parent shell that this file routed to the same external root has passed the checks that cost a write or that bash
  # cannot make for itself.
  case "${CLEAN_DEV_STAMP:-}" in "external|$__cd_c_EXTERNAL_CACHE|"*) __cd_seen=1 ;; *) __cd_seen=0 ;; esac
  # Mount identity (a stale mount point must not pass). zsh, which runs every agent shell, compares devices with the zstat
  # builtin as the runtime does: the mount point must sit on a different device from its parent and the cache on the mount
  # point's. Bash 3.2 has no fork-free stat: it wants the .fseventsd folder macOS keeps at the root of a mounted writable
  # local volume, or the parent shell's word for a volume without one. Known limit: a stale directory on its parent's
  # device that holds a real .fseventsd, or that replaced the volume after the parent started, passes in bash.
  case "${DEV_STORAGE_VOLUME_TEST:-}" in mounted|present) ;; *)
    if [ -n "${ZSH_VERSION:-}" ] && zmodload -F zsh/stat b:zstat 2>/dev/null; then
      __cd_dm=""; __cd_dp=""; __cd_dc=""
      zstat -A __cd_dm +device -- "$__cd_mp" 2>/dev/null; zstat -A __cd_dp +device -- "${__cd_mp%/*}" 2>/dev/null
      zstat -A __cd_dc +device -- "$__cd_c_EXTERNAL_CACHE" 2>/dev/null
      if [ -z "$__cd_dm" ] || [ "$__cd_dm" = "$__cd_dp" ] || [ "$__cd_dc" != "$__cd_dm" ]; then return 1; fi
    elif [ "$__cd_seen" != 1 ]; then
      [ -d "$__cd_mp/.fseventsd" ] && [ ! -L "$__cd_mp/.fseventsd" ] || return 1
    fi ;;
  esac
  __cd_id_ok "$__cd_c_EXTERNAL_CACHE/.clean-development-volume" || return 1
  if [ "$__cd_write" = 1 ] && [ "$__cd_seen" != 1 ]; then __cd_probe "$__cd_c_EXTERNAL_CACHE/.clean-development-probe" || return 1; fi
  return 0
}
if __cd_ext_ok; then __cd_mode=external; __cd_root="$__cd_c_EXTERNAL_CACHE"; else __cd_mode=internal; __cd_root="$__cd_c_INTERNAL_ROOT"; fi

__cd_stamp="$__cd_mode|$__cd_root|$__cd_key"
__cd_keep=0
if [ "${CLEAN_DEV_STAMP:-}" = "$__cd_stamp" ]; then __cd_keep=1; fi
# __cd_want NAME: note NAME when its folder is missing, for the one mkdir below. A matching stamp means that the parent
# shell has made this check for the same folders, so a nested shell does not repeat it on the drive.
__cd_new=''
__cd_want() {
  if [ "$__cd_write" = 1 ] && [ "$__cd_keep" = 0 ]; then
    eval "__cd_cur=\$$1"
    [ -d "$__cd_cur" ] || __cd_new="$__cd_new$1 "
  fi
  return 0
}
# __cd_route NAME VALUE [nofolder]: export NAME=VALUE, except inside an already-routed tree (same stamp) where a non-empty
# inherited NAME is kept, and have the folder created unless the caller says otherwise.
__cd_route() {
  __cd_cur=""
  if [ "$__cd_keep" = 1 ]; then eval "__cd_cur=\${$1:-}"; fi
  if [ -z "$__cd_cur" ]; then __cd_cur="$2"; fi
  eval "$1=\$__cd_cur; export $1"
  [ "${3:-}" = nofolder ] || __cd_want "$1"
}
# __cd_mkdirs: create the noted folders with one mkdir, private to the user as the installer makes them. The tools create
#   what is still missing or say why they cannot, so a failure stops nothing here.
__cd_mkdirs() {
  set --
  while [ -n "$__cd_new" ]; do
    __cd_name="${__cd_new%% *}"; __cd_new="${__cd_new#* }"
    eval "__cd_p=\$$__cd_name"
    if [ "$#" = 0 ]; then set -- "$__cd_p"; else set -- "$@" "$__cd_p"; fi
  done
  [ "$#" -gt 0 ] || return 0
  (umask 077; mkdir -p "$@") 2>/dev/null && return 0
  case $- in *i*) ;; *) return 0 ;; esac
  for __cd_p in "$@"; do
    case "${__cd_tmp:-}" in "$__cd_p"|"$__cd_p"/*) continue ;; esac  # agent scratch has a message of its own
    if [ ! -d "$__cd_p" ]; then
      printf 'env.zsh: could not create the cache folder %s; to list all folders with a problem, run: clean-development report --check\n' "$__cd_p" >&2
      break
    fi
  done
  return 0
}
CLEAN_DEV_MODE="$__cd_mode"; CLEAN_DEV_STAMP="$__cd_stamp"
# Work root. A candidate is used only when it and every component below its anchor (the mount point, or HOME) is a real
# directory, not a symlink, and the candidate is writable; a missing work folder is created first when its parent
# qualifies (a shell that writes nothing takes it as it would be created). With no usable candidate, CLEAN_DEV_WORK is unset.
# __cd_pickwork ANCHOR PARENT LEAF: set __cd_work to PARENT/LEAF when it qualifies.
__cd_pickwork() {
  __cd_wdir "$1" "$2" || return 1
  if [ ! -e "$2/$3" ] && [ ! -L "$2/$3" ]; then
    if [ "$__cd_write" != 1 ]; then __cd_work="$2/$3"; return 0; fi
    mkdir "$2/$3" 2>/dev/null || :
  fi
  __cd_wdir "$1" "$2/$3" || return 1
  __cd_work="$2/$3"
}
__cd_work=""
if [ "$__cd_mode" = external ]; then
  case "$__cd_defined" in
    *'|DEV_EXTERNAL|'*) __cd_pickwork "$__cd_mp" "$__cd_c_DEV_EXTERNAL" work || : ;;
    *)
      case "${__cd_c_LAB_ROOT%/*}" in "$__cd_mp"/*) __cd_wdir "$__cd_mp" "${__cd_c_LAB_ROOT%/*}" && __cd_work="${__cd_c_LAB_ROOT%/*}" ;; esac
      if [ -z "$__cd_work" ] && __cd_wdir "$__cd_mp" "$__cd_c_EXTERNAL_ROOT"; then __cd_work="$__cd_c_EXTERNAL_ROOT"; fi ;;
  esac
fi
if [ -z "$__cd_work" ]; then __cd_pickwork "$HOME" "$DEV" work || :; fi
if [ -n "$__cd_work" ]; then CLEAN_DEV_WORK="$__cd_work"; export CLEAN_DEV_WORK; else unset CLEAN_DEV_WORK; fi
export CLEAN_DEV_MODE CLEAN_DEV_STAMP
if __cd_writable DEV_EXTERNAL; then DEV_EXTERNAL="$__cd_c_DEV_EXTERNAL"; export DEV_EXTERNAL; fi
# Layout folder variables (always the configured paths, whether or not the folder exists or the drive is mounted).
# CLEAN_DEV_LAYOUT_VARS names the ones exported last time: they are dropped first, so a removed declaration disappears.
__cd_old="${CLEAN_DEV_LAYOUT_VARS:-}"
while [ -n "$__cd_old" ]; do
  __cd_lv="${__cd_old%% *}"
  if [ "$__cd_lv" = "$__cd_old" ]; then __cd_old=''; else __cd_old="${__cd_old#* }"; fi
  if __cd_layvar "$__cd_lv" && __cd_writable "$__cd_lv"; then unset "$__cd_lv"; fi
done
CLEAN_DEV_LAYOUT_VARS=''
while [ -n "$__cd_lay" ]; do
  __cd_item="${__cd_lay%%;*}"; __cd_lay="${__cd_lay#*;}"
  __cd_lw="${__cd_item%%:*}"; __cd_item="${__cd_item#*:}"
  __cd_lv="${__cd_item%%:*}"; __cd_ln="${__cd_item#*:}"
  if [ "$__cd_lw" = m ]; then __cd_lb="$DEV"; else __cd_lb="$__cd_c_DEV_EXTERNAL"; fi
  __cd_writable "$__cd_lv" || continue
  eval "$__cd_lv=\$__cd_lb/\$__cd_ln; export $__cd_lv"
  CLEAN_DEV_LAYOUT_VARS="${CLEAN_DEV_LAYOUT_VARS:+$CLEAN_DEV_LAYOUT_VARS }$__cd_lv"
done
export CLEAN_DEV_LAYOUT_VARS
__cd_route DEVCACHE "$__cd_root"
unset CLEAN_DEV_SESSION  # retired 0.6.x name; nothing reads it

# ---- agent scratch and builds; terminal TMPDIR -------------------------------------------------------------------
if [ -n "$__cd_key" ]; then
  CLEAN_DEV_SCRATCH="$__cd_root/scratch/$__cd_key"
  CLEAN_DEV_BUILDS="$__cd_root/builds/$__cd_key"
  export CLEAN_DEV_SCRATCH CLEAN_DEV_BUILDS
  __cd_want CLEAN_DEV_BUILDS
  # The one folder that every shell checks: without it a command has no TMPDIR. TMPDIR itself is set once it exists.
  __cd_tmp="$CLEAN_DEV_SCRATCH/tmp"
  if [ "$__cd_write" = 1 ] && [ ! -d "$__cd_tmp" ]; then __cd_new="${__cd_new}__cd_tmp "; fi
  __cd_route CLEAN_DEVELOPMENT_SCRATCH_ROOT "$CLEAN_DEV_SCRATCH"
else
  unset CLEAN_DEV_SCRATCH
  __cd_route CLEAN_DEV_BUILDS "$__cd_root/builds/shell"
  # Terminal shells keep the macOS per-user TMPDIR. Repair an inherited TMPDIR that is missing, on removable media or
  # an agent scratch path.
  case "${TMPDIR:-}" in
    '') __cd_fix_tmp=1 ;;
    /Volumes/*|"$DEV/cache"|"$DEV/cache/"*|"$__cd_c_INTERNAL_ROOT/scratch"|"$__cd_c_INTERNAL_ROOT/scratch/"*|"$__cd_c_EXTERNAL_CACHE/scratch"|"$__cd_c_EXTERNAL_CACHE/scratch/"*) __cd_fix_tmp=1 ;;
    *) if [ -d "$TMPDIR" ]; then __cd_fix_tmp=0; else __cd_fix_tmp=1; fi ;;
  esac
  if [ "${__cd_fix_tmp:-0}" = 1 ]; then
    TMPDIR="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)"
    if [ -n "$TMPDIR" ]; then export TMPDIR; else unset TMPDIR; fi
  fi
  __cd_route CLEAN_DEVELOPMENT_SCRATCH_ROOT "$__cd_root/scratch/shell"
fi

# ---- names the repos and scripts already read (kept for compatibility; no logic change in any repo) ---------------
__cd_route CLEAN_DEVELOPMENT_ROOT "$__cd_root"
__cd_route CLEAN_DEVELOPMENT_CACHE_ROOT "$__cd_root/deps"
__cd_route CLEAN_DEVELOPMENT_BUILD_ROOT "$__cd_root/builds"
# These four are policy paths, not cache routes: they follow storage.conf on every source, whatever the stamp says.
# DEVDRIVE, DEV_CACHE_VOLUME and DEVLIBRARY are deprecated: use DEV_EXTERNAL and DEVCACHE. A script that still needs them
# can set them in env.private.zsh.
export DEVDRIVE="$__cd_c_DEV_EXTERNAL"
export DEV_CACHE_VOLUME="/Volumes/$__cd_c_EXTERNAL_VOLUME"
export DEVLAB="$__cd_c_LAB_ROOT"
export DEVMODELS="$__cd_c_MODELS_ROOT"
__cd_route DEVLIBRARY "$__cd_root/deps/library" nofolder
__cd_route XCODE_DERIVED_DATA_PATH "$__cd_root/builds/DerivedData"
__cd_route SWIFTPM_SHARED_CACHE "$__cd_root/deps/swiftpm"
__cd_route CLANG_MODULE_CACHE_PATH "$__cd_root/deps/clang-modules"

# ---- application cache roots that Clean Development manages (follow the selected mode) ----------------------------
__cd_route HOMEBREW_CACHE "$__cd_root/deps/homebrew"
__cd_route XDG_CACHE_HOME "$__cd_root/deps/xdg"
__cd_route GOCACHE "$__cd_root/deps/go-build"
__cd_route GOMODCACHE "$__cd_root/deps/go-mod"
__cd_route BUN_INSTALL_CACHE_DIR "$__cd_root/deps/bun"
# pnpm 12 reads pnpm_config_store_dir (`pnpm store path`); npm_config_store_dir is ignored. Keep the store separate
# from the user's existing PNPM_HOME.
__cd_route pnpm_config_store_dir "$__cd_root/deps/pnpm-store"
__cd_route npm_config_cache "$__cd_root/deps/npm"
# Yarn Classic reads YARN_CACHE_FOLDER. Berry's globalFolder is a host tool home and remains unchanged.
__cd_route YARN_CACHE_FOLDER "$__cd_root/deps/yarn"
__cd_route UV_CACHE_DIR "$__cd_root/deps/uv"
__cd_route PIP_CACHE_DIR "$__cd_root/deps/pip"
# HF_HOME may contain an access token, so leave it unchanged and route only cache directories.
__cd_route HF_HUB_CACHE "$__cd_root/deps/huggingface/hub"
__cd_route HF_ASSETS_CACHE "$__cd_root/deps/huggingface/assets"
__cd_route TORCH_HOME "$__cd_root/deps/torch"
__cd_route NUGET_PACKAGES "$__cd_root/deps/nuget"
# Python bytecode goes to the cache, not __pycache__ in repos (bytecode in a tree changes its content identity).
__cd_route PYTHONPYCACHEPREFIX "$__cd_root/deps/pycache"
__cd_route PLAYWRIGHT_BROWSERS_PATH "$__cd_root/deps/playwright"

__cd_mkdirs
if [ -n "$__cd_key" ]; then
  # A TMPDIR that does not exist breaks every command that needs one, so it is set for an existing folder only.
  if [ -d "$__cd_tmp" ] || [ "${DEV_ENV_INSPECT_ONLY:-}" = 1 ]; then TMPDIR="$__cd_tmp"; export TMPDIR
  else
    case $- in *i*) printf 'env.zsh: the agent scratch folder %s is missing and could not be created; TMPDIR left unchanged\n' "$__cd_tmp" >&2 ;; esac
  fi
fi

# ---- PATH and private settings -----------------------------------------------------------------------------------
__cd_path_front "$DEVMACHINE/bin"
export PATH

# Optional host-specific settings are trusted shell code. Inspection mode must remain read-only and side-effect free.
# __cd_host lend: keep the host's values of the policy keys and show the policy's under the ordinary names. restore: a name
#   that env.private.zsh changed or unset stays as it left it, a host value returns (assigning, never unsetting, keeps its
#   export attribute) and every other name is unset. A readonly or integer name is left alone both times. drop: forget the policy
#   values. STORAGE_CONF_VERSION is storage.conf's own and DEV_EXTERNAL is exported. Known limit: a zsh array with one of
#   these names returns as one string.
__cd_host() {
  for __cd_k in EXTERNAL_VOLUME EXTERNAL_VOLUME_ID EXTERNAL_ROOT EXTERNAL_CACHE INTERNAL_ROOT LAB_ROOT MODELS_ROOT \
    SD_VOLUME DEPS_CAP_GB DEPS_MIN_IDLE_HOURS EXTERNAL_BUILD_DAYS EXTERNAL_PRUNE_EVERY_DAYS INTERNAL_BUILD_IDLE_HOURS \
    SESSION_STALE_HOURS BIG_DOWNLOAD_GB INTERNAL_MIN_FREE_GB DEV_TOP_ALLOW HOME_DOT_ALLOW HOME_DOTFILE_ALLOW DEV_DOT_ALLOW \
    DEV_LAYOUT DEV_EXTERNAL_LAYOUT DEV_RULE DEV_IGNORE DEV_EXTERNAL_IGNORE DEV_REPO_DIRS DEV_SIZE_DIRS; do
    if [ "$1" = drop ]; then unset "__cd_c_$__cd_k"
    elif [ "$1" = lend ]; then
      eval "__cd_had_$__cd_k=\${$__cd_k+1}; __cd_own_$__cd_k=\${$__cd_k-}"
      if __cd_writable "$__cd_k"; then eval "$__cd_k=\${__cd_c_$__cd_k-}"; else eval "__cd_had_$__cd_k=fixed"; fi
    else
      eval "__cd_cur=\${$__cd_k-}; __cd_v=\${__cd_c_$__cd_k-}; __cd_rest=\$__cd_had_$__cd_k; __cd_name=\${$__cd_k+1}"
      if [ "$__cd_rest" = fixed ] || [ -z "$__cd_name" ] || [ "$__cd_cur" != "$__cd_v" ]; then :
      elif ! __cd_writable "$__cd_k"; then :
      elif [ -n "$__cd_rest" ]; then eval "$__cd_k=\$__cd_own_$__cd_k"
      else unset "$__cd_k"; fi
      unset "__cd_had_$__cd_k" "__cd_own_$__cd_k"
    fi
  done
}
# "|| :" keeps a last line such as "[ -d DIR ] && export X=DIR" from ending a shell that runs with set -e. Known limit:
#   Bash 3.2 still ends such a shell when a plain command inside the file fails.
if [ "${DEV_ENV_INSPECT_ONLY:-}" != 1 ] && [ -r "$DEVMACHINE/env.private.zsh" ]; then
  __cd_host lend
  __cd_k=STORAGE_CONF_VERSION
  if __cd_writable "$__cd_k"; then
    case "$__cd_defined" in *"|$__cd_k|"*) eval "$__cd_k=\$__cd_c_$__cd_k" ;; *) unset "$__cd_k" ;; esac
  fi
  . "$DEVMACHINE/env.private.zsh" || :
  __cd_host restore
fi

if __cd_writable STORAGE_CONF_VERSION; then unset STORAGE_CONF_VERSION; fi
__cd_host drop
unset __cd_c_DEV_EXTERNAL __cd_c_STORAGE_CONF_VERSION
unset -f __cd_host __cd_writable __cd_want __cd_route __cd_mkdirs __cd_id_ok __cd_probe __cd_ext_ok __cd_path_front __cd_norm __cd_layvar __cd_bad \
  __cd_plain __cd_wdir __cd_pickwork
unset __cd_conf_ok __cd_p __cd_id __cd_idbad __cd_h __cd_key __cd_pre __cd_tail __cd_mode __cd_root __cd_mp __cd_dm __cd_dp __cd_dc \
  __cd_stamp __cd_keep __cd_cur __cd_fix_tmp __cd_defined __cd_line __cd_k __cd_v __cd_expand __cd_rest __cd_result __cd_name __cd_repl \
  __cd_cache __cd_work __cd_write __cd_ws __cd_seen __cd_new __cd_tmp __cd_lay __cd_ln __cd_lr __cd_lc __cd_lv __cd_lw __cd_lb __cd_item \
  __cd_yes __cd_no __cd_was __cd_try __cd_lk __cd_old __cd_pp __cd_pr __cd_pc

# Marker: this file ran to the end in this process (not fed to launchd).
export DEV_ENV_LOADED=1
:
