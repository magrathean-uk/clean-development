#!/bin/zsh
# clean-development: hermetic tests of machine/env.zsh in both storage modes, zsh and bash 3.2.
# Usage: test/env-modes.sh SIMDIR   (SIMDIR is created and must not exist; nothing outside it is written)
# The simulated external volume is SIMDIR/Volumes/External. It is no mount, so every shell gets DEV_STORAGE_VOLUME_TEST=present,
# which skips the device check; the cases that test that check set another value.
emulate -L zsh
set -u
here="${0:A:h}"
plugin="${here:h}"
sim="${1:?usage: env-modes.sh SIMDIR}"; sim="${sim:a}"
[[ -e "$sim" ]] && { print -u2 "refusing: $sim exists"; exit 2; }
# env.zsh takes the mount point as EXTERNAL_ROOT up to its first /Volumes/External, so a fixture below the real volume
# would be checked against the real mount (section U then routes external). Run it from the internal disk.
[[ "${sim:A}" == */Volumes/External* ]] && { print -u2 "refusing: $sim is below /Volumes/External; put CLEAN_DEV_TEST_DIR on the internal disk"; exit 2; }
[[ $EUID == 0 ]] && { print -u2 "refusing: root reads and writes everything, and env.zsh creates nothing for it; run this as an ordinary user"; exit 2; }
mkdir -p "$sim/home/dev/machine" "$sim/Volumes/External/dev/cache" || exit 2
H="$sim/home"; V="$sim/Volumes/External"
sed -e "s#^EXTERNAL_ROOT=.*#EXTERNAL_ROOT=$V/dev#" -e "s#^LAB_ROOT=.*#LAB_ROOT=$V/dev/lab#" -e "s#^MODELS_ROOT=.*#MODELS_ROOT=$V/models#" \
  "$plugin/machine/storage.conf" > "$H/dev/machine/storage.conf"
cp "$plugin/machine/env.zsh" "$H/dev/machine/env.zsh"
print -r -- '[ -r "$HOME/dev/machine/env.zsh" ] && . "$HOME/dev/machine/env.zsh"' > "$H/.zshenv"
EXT="$V/dev/cache"; INT="$H/dev/machine/cache"; STATE="$H/dev/machine/state"
WORK="$H/dev/work"; PROBE="$EXT/.clean-development-probe"
DEF="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)"
pass=0; fail=0
ok() { if [[ "$2" == "$3" ]]; then pass=$((pass+1)); else fail=$((fail+1)); print -r -- "FAIL $1: got [$2] want [$3]"; fi; }
z() { env -i HOME="$H" PATH=/usr/bin:/bin HOMEBREW_PREFIX=/opt/homebrew DEV_STORAGE_VOLUME_TEST=present "$@"; }
get() { z "${@:2}" /bin/zsh -c "print -r -- \${$1-UNSET}" 2>/dev/null; }

# Every variable env.zsh must route to the cache root (the list report --check reads), plus
# any further route the file adds (read from it, so a new route is covered too).
routed=(DEVCACHE CLEAN_DEVELOPMENT_ROOT CLEAN_DEVELOPMENT_CACHE_ROOT CLEAN_DEVELOPMENT_BUILD_ROOT
  CLEAN_DEVELOPMENT_SCRATCH_ROOT CLEAN_DEV_BUILDS XCODE_DERIVED_DATA_PATH DEVLIBRARY SWIFTPM_SHARED_CACHE
  CLANG_MODULE_CACHE_PATH HOMEBREW_CACHE XDG_CACHE_HOME GOCACHE GOMODCACHE BUN_INSTALL_CACHE_DIR pnpm_config_store_dir
  npm_config_cache YARN_CACHE_FOLDER UV_CACHE_DIR PIP_CACHE_DIR HF_HUB_CACHE HF_ASSETS_CACHE TORCH_HOME NUGET_PACKAGES
  PYTHONPYCACHEPREFIX PLAYWRIGHT_BROWSERS_PATH)
routed=(${(u)routed} ${(f)"$(sed -n 's/^__cd_route \([A-Za-z_][A-Za-z0-9_]*\) "\$__cd_root.*/\1/p' "$plugin/machine/env.zsh")"})
routed=(${(u)routed})
SID=aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab; KEY=c-0123456789ab  # gitleaks:allow
TID=019a2b3c-4d5e-7f60-8a9b-c0d1e2f3a4b5; XKEY=x-c0d1e2f3a4b5  # gitleaks:allow

# M matrix: terminal, Claude and Codex shells in both modes (zsh and bash 3.2).
#   Every routed variable is set and under the chosen root (nothing falls back to tool defaults), agent TMPDIR is its
#   scratch, terminal TMPDIR stays the macOS default, stdout and stderr are silent and a second source changes nothing.
for mode in present absent; do
  if [[ $mode == present ]]; then root="$EXT"; want=external; else root="$INT"; want=internal; fi
  for kind in terminal claude codex; do
    case $kind in
      terminal) ids=(TMPDIR="$DEF"); key="" ;;
      claude) ids=(CLAUDE_CODE_SESSION_ID=$SID TMPDIR="$DEF"); key=$KEY ;;
      codex) ids=(CODEX_THREAD_ID=$TID TMPDIR="$DEF"); key=$XKEY ;;
    esac
    c="$mode.$kind"; cell=(DEV_STORAGE_VOLUME_TEST=$mode $ids)
    ok $c.mode "$(get CLEAN_DEV_MODE $cell)" $want
    for sh in zsh bash; do
      if [[ $sh == zsh ]]; then run=(/bin/zsh -c); else run=(/bin/bash -c '. "$HOME/dev/machine/env.zsh"; "$@"' _ /bin/bash -c); fi
      # Fresh roots for every shell, mode and harness. External routing needs only its empty root present.
      rm -rf "$EXT" "$INT" "$WORK"
      mkdir -p "$EXT"
      # Inspection must create no folder or private-settings side effect, even on fresh roots.
      print -r -- ': > "$HOME/inspection-private-ran"' > "$H/dev/machine/env.private.zsh"
      before="$(find "$H" "$V" -print | LC_ALL=C sort)"
      z $cell DEV_ENV_INSPECT_ONLY=1 $run ':' >/dev/null 2>&1
      after="$(find "$H" "$V" -print | LC_ALL=C sort)"
      ok $c.$sh.inspect "$after" "$before"
      rm "$H/dev/machine/env.private.zsh"
      out="$(z $cell $run env 2>"$sim/stderr")"
      ok $c.$sh.stderr "$(<"$sim/stderr")" ""
      bad=""
      for v in $routed; do
        val="$(print -r -- "$out" | sed -n "s|^$v=||p")"
        [[ "$val" == "$root" || "$val" == "$root/"* ]] || bad="$bad $v=$val"
      done
      ok $c.$sh.routed "${bad:-none}" none
      # Check every exported path under the root, including direct exports such as agent scratch and TMPDIR.
      # DEVLIBRARY is a deprecated name: exported, but without a folder.
      missing=""
      for entry in ${(f)out}; do
        val="${entry#*=}"
        if [[ "$val" == "$root" || "$val" == "$root/"* ]]; then
          if [[ "$entry" == DEVLIBRARY=* ]]; then [[ -e "$val" ]] && missing="$missing unwanted=$val"
          elif [[ ! -d "$val" ]]; then missing="$missing ${entry%%=*}=$val"; fi
        fi
      done
      ok $c.$sh.folders "${missing:-none}" none
      ok $c.$sh.private "$(find "$root" -mindepth 1 -type d ! -perm 700)" ""
      ok $c.$sh.nomkdir "$(z $cell $run 'mkdir() { printf "unexpected mkdir\n"; return 1; }; unset CLEAN_DEV_STAMP; . "$HOME/dev/machine/env.zsh"' 2>/dev/null)" ""
      tmp="$(z $cell $run 'printf %s "${TMPDIR-UNSET}|${CLEAN_DEV_SCRATCH-UNSET}|${CLEAN_DEV_BUILDS-UNSET}"' 2>/dev/null)"
      if [[ -n $key ]]; then
        ok $c.$sh.tmp "$tmp" "$root/scratch/$key/tmp|$root/scratch/$key|$root/builds/$key"
      else
        ok $c.$sh.tmp "$tmp" "$DEF|UNSET|$root/builds/shell"
      fi
      ok $c.$sh.stdout "$(z $cell $run ':' 2>/dev/null)" ""
      a="$(z $cell $run 'env | LC_ALL=C sort' 2>/dev/null)"
      b="$(z $cell $run '. "$HOME/dev/machine/env.zsh"; env | LC_ALL=C sort' 2>/dev/null)"
      ok $c.$sh.idem "$( [[ -n "$a" && "$a" == "$b" ]] && print same || print differs)" same
    done
    [[ -n $key ]] && ok $c.scratchdir "$( [[ -d $root/scratch/$key/tmp ]] && print yes)" yes
    # Negative: a sloppy parent (no matching stamp) points routed variables outside the root; env.zsh corrects them.
    ok $c.sloppy "$(get npm_config_cache $cell npm_config_cache=/sloppy/npm)" "$root/deps/npm"
    ok $c.sloppyxdg "$(get XDG_CACHE_HOME $cell XDG_CACHE_HOME=$H/.cache)" "$root/deps/xdg"
    ok $c.sloppystamp "$(get DEVCACHE $cell DEVCACHE=/sloppy CLEAN_DEV_STAMP='other|/sloppy|')" "$root"
  done
done
# A failed mkdir leaves the shell usable; the next fresh shell retries after the obstruction is removed. All missing folders
#   take one mkdir, also when one of them fails.
mkdir "$sim/bin"
print -r -- '#!/bin/sh
echo run >> "'"$sim"'/mkdir.log"
exec /bin/mkdir "$@"' > "$sim/bin/mkdir"
chmod 755 "$sim/bin/mkdir"
for sh in zsh bash; do
  if [[ $sh == zsh ]]; then run=(/bin/zsh -c); else run=(/bin/bash -c '. "$HOME/dev/machine/env.zsh"; "$@"' _ /bin/bash -c); fi
  rm -rf "$INT"
  mkdir -p "$INT/deps" "$WORK"
  : > "$INT/deps/npm"
  : > "$sim/mkdir.log"
  z DEV_STORAGE_VOLUME_TEST=absent PATH="$sim/bin:/usr/bin:/bin" $run ':' >/dev/null 2>&1
  ok R.$sh.onemkdir "$(( $(wc -l < "$sim/mkdir.log") ))|$( [[ -d $INT/deps/go-mod ]] && print made)" '1|made'
  ok R.$sh.blocked "$(z DEV_STORAGE_VOLUME_TEST=absent TMPDIR="$DEF" $run 'unset CLEAN_DEV_STAMP DEV_ENV_LOADED; set -e; . "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEV_ENV_LOADED" "$([ -d "$npm_config_cache" ] && printf directory || printf blocked)"' 2>/dev/null)" '1|blocked'
  rm "$INT/deps/npm"
  ok R.$sh.retry "$(z DEV_STORAGE_VOLUME_TEST=absent TMPDIR="$DEF" $run '[ -d "$npm_config_cache" ] && printf directory' 2>/dev/null)" directory
  # A nested shell with a matching stamp leaves the routed folders to its parent; without the stamp they are created again.
  ok R.$sh.nested "$(z $run 'd="$npm_config_cache"; rmdir "$d"; . "$HOME/dev/machine/env.zsh"; [ -d "$d" ] && printf made || printf none; unset CLEAN_DEV_STAMP; . "$HOME/dev/machine/env.zsh"; [ -d "$d" ] && printf "|made" || printf "|none"' 2>/dev/null)" 'none|made'
  # An agent scratch folder that cannot be created leaves TMPDIR as it was, also under set -e.
  mkdir -p "$INT/scratch"
  : > "$INT/scratch/$KEY"
  ok R.$sh.blockedscratch "$(z DEV_STORAGE_VOLUME_TEST=absent CLAUDE_CODE_SESSION_ID=$SID TMPDIR="$sim" $run 'unset DEV_ENV_LOADED; set -e; . "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEV_ENV_LOADED" "$TMPDIR"' 2>/dev/null)" "1|$sim"
  rm "$INT/scratch/$KEY"
  # A private file whose last command fails does not end a set -e shell.
  printf '%s\n' 'export PRIVATE_RAN=1' '[ -d "$HOME/missing" ] && export PRIVATE_DIR="$HOME/missing"' > "$H/dev/machine/env.private.zsh"
  ok R.$sh.privatefails "$(z $run 'unset DEV_ENV_LOADED PRIVATE_RAN; set -e; . "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEV_ENV_LOADED" "$PRIVATE_RAN"' 2>/dev/null)" '1|1'
  [[ $sh == zsh ]] && ok R.zsh.privatefails-option "$(z /bin/zsh -f -e -c '. "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEV_ENV_LOADED" "$PRIVATE_RAN"' 2>/dev/null)" '1|1'
  rm "$H/dev/machine/env.private.zsh"
  # The policy key names belong to the host: its values come back, and what the private file changes or unsets stays so.
  if [[ $sh == zsh ]]; then bare=(/bin/zsh -f -c); else bare=(/bin/bash -c); fi
  ok R.$sh.hostnames "$(z MODELS_ROOT=/data/models LAB_ROOT=/data/lab $bare '. "$HOME/dev/machine/env.zsh"; printf "%s|%s|%s|%s|%s" "$LAB_ROOT" "$(printenv MODELS_ROOT)" "$DEVLAB" "$DEVMODELS" "${EXTERNAL_ROOT-unset}"' 2>/dev/null)" "/data/lab|/data/models|$V/dev/lab|$V/models|unset"
  printf '%s\n' 'export LAB_ROOT=/private/lab' 'unset DEV_IGNORE' > "$H/dev/machine/env.private.zsh"
  ok R.$sh.hostnames-private "$(z DEV_IGNORE=foo LAB_ROOT=/data/lab MODELS_ROOT=/data/models $bare '. "$HOME/dev/machine/env.zsh"; printf "%s|%s|%s" "$LAB_ROOT" "${DEV_IGNORE-unset}" "$MODELS_ROOT"' 2>/dev/null)" "/private/lab|unset|/data/models"
  rm "$H/dev/machine/env.private.zsh"
  # A readonly policy name of the host ends no shell, whatever its options; Bash in POSIX mode is what sh runs on macOS.
  for opt in -c -ec -uc ${${(M)sh:#bash}:+--posix\ -c}; do
    ok "R.$sh.readonly $opt" "$(z ${bare[1]} ${${(M)sh:#zsh}:+-f} ${=opt} 'readonly DEV_IGNORE=5; . "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEV_IGNORE" "$DEV_ENV_LOADED"' 2>/dev/null)" '5|1'
  done
  # A shell that sources the file again after a policy edit gets the new lab and model folders.
  cp "$H/dev/machine/storage.conf" "$sim/storage.conf.reload.bak"
  sed -e "s#^LAB_ROOT=.*#LAB_ROOT=$V/dev/lab2#" -e "s#^MODELS_ROOT=.*#MODELS_ROOT=$V/models2#" "$sim/storage.conf.reload.bak" > "$sim/storage.conf.reload"
  ok R.$sh.policyreload "$(z CHANGED="$sim/storage.conf.reload" $run '. "$HOME/dev/machine/env.zsh"; printf "%s|%s|" "$DEVLAB" "$DEVMODELS"; cp "$CHANGED" "$HOME/dev/machine/storage.conf"; . "$HOME/dev/machine/env.zsh"; printf "%s|%s" "$DEVLAB" "$DEVMODELS"' 2>/dev/null)" "$V/dev/lab|$V/models|$V/dev/lab2|$V/models2"
  cp "$sim/storage.conf.reload.bak" "$H/dev/machine/storage.conf"
done
# Terminal TMPDIR unset or empty is repaired to the macOS default in both modes and shells.
for mode in present absent; do
  for sh in zsh bash; do
    if [[ $sh == zsh ]]; then run=(/bin/zsh -c); else run=(/bin/bash -c '. "$HOME/dev/machine/env.zsh"; "$@"' _ /bin/bash -c); fi
    ok T.$mode.$sh.unset "$(z DEV_STORAGE_VOLUME_TEST=$mode $run 'printf %s "${TMPDIR-UNSET}"' 2>/dev/null)" "$DEF"
    ok T.$mode.$sh.empty "$(z DEV_STORAGE_VOLUME_TEST=$mode TMPDIR= $run 'printf %s "${TMPDIR-UNSET}"' 2>/dev/null)" "$DEF"
  done
done
ok M.nostate "$( [[ -e $STATE ]] && print written || print none)" none

# A host settings are left alone
ok A.hfhome "$(get HF_HOME)" UNSET
ok A.hfpreserve "$(get HF_HOME HF_HOME=/private/huggingface)" /private/huggingface
ok A.yarnglobal "$(get YARN_GLOBAL_FOLDER)" UNSET
ok A.cargo "$(get CARGO_HOME)" UNSET
ok A.hosttool "$(get CARGO_HOME CARGO_HOME=/custom/cargo)" /custom/cargo
ok A.xdgconfig "$(get XDG_CONFIG_HOME XDG_CONFIG_HOME=/custom/config)" /custom/config
ok A.xdgdata "$(get XDG_DATA_HOME XDG_DATA_HOME=/custom/data)" /custom/data
ok A.docker "$(get DOCKER_CONFIG DOCKER_CONFIG=/custom/docker)" /custom/docker
ok A.locale "$(get LANG LANG=fr_FR.UTF-8)" fr_FR.UTF-8
ok A.ollama "$(get OLLAMA_MODELS)" UNSET
ok A.ollamapreserve "$(get OLLAMA_MODELS OLLAMA_MODELS=/custom/models)" /custom/models
ok A.tart "$(get TART_HOME DEV_STORAGE_VOLUME_TEST=absent)" UNSET
ok A.colima "$(get COLIMA_HOME)" UNSET
ok A.lima "$(get LIMA_HOME DEV_STORAGE_VOLUME_TEST=absent)" UNSET
ok A.notmp "$(get TMPDIR)" "$DEF"
ok A.retiredsession "$(get CLEAN_DEV_SESSION CLEAN_DEV_SESSION=$KEY)" UNSET

# F precedence: an inherited matching stamp keeps a deliberate override; a mode change re-routes everything
ok F.keep "$(z /bin/zsh -c 'export npm_config_cache=/custom; /bin/zsh -c "print -r -- \$npm_config_cache"' 2>/dev/null)" /custom
ok F.modechange "$(z /bin/zsh -c 'export npm_config_cache=/custom; DEV_STORAGE_VOLUME_TEST=absent /bin/zsh -c "print -r -- \$npm_config_cache"' 2>/dev/null)" "$INT/deps/npm"
ok F.agentchild "$(z /bin/zsh -c 'export npm_config_cache=/custom; CLAUDE_CODE_SESSION_ID='$SID' /bin/zsh -c "print -r -- \$npm_config_cache"' 2>/dev/null)" "$EXT/deps/npm"
# An agent shell always resets its scratch, builds and TMPDIR; a terminal keeps an overridden builds folder.
for sh in zsh bash; do
  if [[ $sh == zsh ]]; then run=(/bin/zsh -c); else run=(/bin/bash -c '. "$HOME/dev/machine/env.zsh"; "$@"' _ /bin/bash -c); fi
  override='export TMPDIR="$1" CLEAN_DEV_BUILDS="$1" CLEAN_DEV_SCRATCH="$1"; . "$HOME/dev/machine/env.zsh"; printf "%s|%s|%s" "$TMPDIR" "$CLEAN_DEV_BUILDS" "${CLEAN_DEV_SCRATCH-UNSET}"'
  ok F.$sh.agentreset "$(z CLAUDE_CODE_SESSION_ID=$SID $run "$override" _ "$sim/bin" 2>/dev/null)" "$EXT/scratch/$KEY/tmp|$EXT/builds/$KEY|$EXT/scratch/$KEY"
  ok F.$sh.terminalkeep "$(z $run "$override" _ "$sim/bin" 2>/dev/null)" "$sim/bin|$sim/bin|UNSET"
done

# H inspection never writes
ok H.mode "$(get CLEAN_DEV_MODE CLAUDE_CODE_SESSION_ID=ffffffff-0000-4000-8000-feedfacecafe DEV_ENV_INSPECT_ONLY=1)" external
ok H.nodir "$( [[ -e $EXT/scratch/c-feedfacecafe ]] && print made || print none)" none

# J PATH: machine command first, retired shim removed, user-managed paths retained
p="$(z PATH="$H/Library/Application Support/clean-development/bin:$H/dev/bin:/usr/bin:/bin" /bin/zsh -c 'print -r -- $PATH' 2>/dev/null)"
ok J.first "${p%%:*}" "$H/dev/machine/bin"
ok J.noshim "$( [[ ":$p:" == *"clean-development/bin"* ]] && print present || print gone)" gone
ok J.userbin "$( [[ ":$p:" == *":$H/dev/bin:"* ]] && print present || print gone)" present
# The line for the end of ~/.zprofile repairs PATH and does nothing else.
for bare in "/bin/zsh -f" /bin/bash; do
  ok "J.pathonly $bare" "$(z ${=bare} -euc 'PATH="/first:/usr/bin:/bin:$HOME/dev/machine/bin"; DEV_ENV_PATH_ONLY=1; . "$HOME/dev/machine/env.zsh"; printf "%s|%s|%s" "$PATH" "${DEV_ENV_PATH_ONLY-unset}" "${DEVCACHE-unrouted}"' 2>/dev/null)" \
    "$H/dev/machine/bin:/first:/usr/bin:/bin|unset|unrouted"
done

# K terminal shell repairs an inherited TMPDIR on removable media, in agent scratch or missing
ok K.volumes "$(get TMPDIR TMPDIR=/Volumes/External/cache/scratch/tmp)" "$DEF"
ok K.scratch "$(get TMPDIR TMPDIR=$INT/scratch/$XKEY/tmp)" "$DEF"
ok K.missing "$(get TMPDIR TMPDIR=$sim/no-such-tmp)" "$DEF"

# L invalid storage.conf disables external storage without breaking the shell; retired keys stay valid
cp "$H/dev/machine/storage.conf" "$sim/storage.conf.bak"
print 'EXTERNAL_ROOT=relative/path' >> "$H/dev/machine/storage.conf"
ok L.mode "$(get CLEAN_DEV_MODE)" internal
ok L.loaded "$(get DEV_ENV_LOADED)" 1
cp "$sim/storage.conf.bak" "$H/dev/machine/storage.conf"
print 'UNKNOWN_POLICY_KEY=1' >> "$H/dev/machine/storage.conf"
ok L.unknown "$(get CLEAN_DEV_MODE)" internal
cp "$sim/storage.conf.bak" "$H/dev/machine/storage.conf"
printf '%s\n' STORAGE_CONF_VERSION=1 SD_VOLUME=SD DEPS_CAP_GB=1000000 DEPS_MIN_IDLE_HOURS=2 EXTERNAL_BUILD_DAYS=14 \
  EXTERNAL_PRUNE_EVERY_DAYS=7 INTERNAL_BUILD_IDLE_HOURS=24 SESSION_STALE_HOURS=24 'DEV_TOP_ALLOW="machine source"' \
  'HOME_DOTFILE_ALLOW=".zshrc .zshenv"' >> "$H/dev/machine/storage.conf"
ok L.retired "$(get CLEAN_DEV_MODE)" external
cp "$sim/storage.conf.bak" "$H/dev/machine/storage.conf"
# A policy that is there but cannot be read is not the default policy.
chmod 000 "$H/dev/machine/storage.conf"
ok L.unreadable "$(z /bin/zsh -c '. "$HOME/dev/machine/env.zsh" 2>/dev/null; print -r -- "$CLEAN_DEV_MODE"' 2>/dev/null)" internal
chmod 600 "$H/dev/machine/storage.conf"
# The class "managed" exports a variable like the others, and of two entries that name one variable the first counts.
#   DEVDRIVE is an old name for DEV_EXTERNAL and follows it.
print -r -- "DEV_EXTERNAL=$V/projects"'
DEV_LAYOUT="work managed DEV_JOBS Worktrees and jobs"
DEV_EXTERNAL_LAYOUT="work managed DEV_JOBS The same name again"' >> "$H/dev/machine/storage.conf"
ok L.managed "$(z /bin/zsh -c 'print -r -- "$DEV_JOBS|$CLEAN_DEV_LAYOUT_VARS|$DEVDRIVE"' 2>/dev/null)" "$WORK|DEV_JOBS|$V/projects"
cp "$sim/storage.conf.bak" "$H/dev/machine/storage.conf"

# P DEV_STORAGE_VOLUME_TEST=present|mounted skips the device check only: without the cache folder there is no external mode
ok P.mounted "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST=mounted)" external
mv "$V/dev/cache" "$V/dev/cache.unplugged"
ok P.presentnofake "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST=present)" internal
ok P.agentaway "$(get TMPDIR CLAUDE_CODE_SESSION_ID=$SID)" "$INT/scratch/$KEY/tmp"
mv "$V/dev/cache.unplugged" "$V/dev/cache"
ok P.agentback "$(get TMPDIR CLAUDE_CODE_SESSION_ID=$SID)" "$EXT/scratch/$KEY/tmp"
# One long-lived shell holds its selected paths while newly started shells see loss and return.
outage="$(z DEV_STORAGE_VOLUME_TEST=present CODEX_THREAD_ID=$TID /bin/zsh -c '
  set -e
  fresh() {
    /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin DEV_STORAGE_VOLUME_TEST=present CODEX_THREAD_ID="$CODEX_THREAD_ID" \
      /bin/zsh -c '\''print -r -- "$CLEAN_DEV_MODE|$DEVCACHE|$TMPDIR"'\''
  }
  cache="$1/dev/cache"
  trap '\''[[ ! -d "$cache.unplugged" ]] || /bin/mv "$cache.unplugged" "$cache"'\'' EXIT
  print -r -- "$CLEAN_DEV_MODE|$DEVCACHE|$TMPDIR"
  /bin/mv "$cache" "$cache.unplugged"
  fresh
  print -r -- "$CLEAN_DEV_MODE|$DEVCACHE|$TMPDIR"
  /bin/mv "$cache.unplugged" "$cache"
  fresh
' fixture "$V")"
outage_rows=("${(@f)outage}")
beforeOutage="external|$EXT|$EXT/scratch/$XKEY/tmp"
ok P.inflight-start "${outage_rows[1]-missing}" "$beforeOutage"
ok P.new-shell-away "${outage_rows[2]-missing}" "internal|$INT|$INT/scratch/$XKEY/tmp"
ok P.inflight-retains "${outage_rows[3]-missing}" "$beforeOutage"
ok P.new-shell-back "${outage_rows[4]-missing}" "$beforeOutage"
print -rl -- "outage fixture (mode|cache root|agent TMPDIR)" "${outage_rows[@]}"

# N both harness variables set keys on Claude; with CLAUDE_CODE_SESSION_ID blanked Codex's own thread id is used
NS=bbbbbbbb-bbbb-4bbb-8bbb-aabbccddeeff; NT=019a2b3c-4d5e-7f60-8a9b-112233445566
ok N.both "$(get CLEAN_DEV_BUILDS CLAUDE_CODE_SESSION_ID=$NS CODEX_THREAD_ID=$NT)" "$EXT/builds/c-aabbccddeeff"
ok N.blank "$(get TMPDIR CLAUDE_CODE_SESSION_ID= CODEX_THREAD_ID=$NT)" "$EXT/scratch/x-112233445566/tmp"

# O placeholder, short and non-ASCII ids get no key (terminal routing); deliberate 12+ character ids stay valid
ok O.placeholder "$(get TMPDIR CLAUDE_CODE_SESSION_ID=aaaaaaaa-to-be-unset)" "$DEF"
ok O.short "$(get CLEAN_DEV_SCRATCH CODEX_THREAD_ID=KEY1)" UNSET
ok O.stubtoken "$(get CLEAN_DEV_SCRATCH CODEX_THREAD_ID=ol2-stub-key)" UNSET
ok O.handset "$(get CLEAN_DEV_SCRATCH CODEX_THREAD_ID=maintree0001)" "$EXT/scratch/x-maintree0001"
ok O.utf8 "$(z LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 CODEX_THREAD_ID=019a2b3c-4d5e-7f60-8a9b-00000000000é /bin/bash -c '. "$HOME/dev/machine/env.zsh"; printf %s "${CLEAN_DEV_SCRATCH-UNSET}"' 2>/dev/null)" UNSET

# Agent ID rule matches report: each harness rejects short/placeholder/non-ASCII IDs, and accepts 12+ ASCII IDs.
for sh in zsh bash; do
  if [[ $sh == zsh ]]; then run=(/bin/zsh -c); else run=(/bin/bash -c '. "$HOME/dev/machine/env.zsh"; "$@"' _ /bin/bash -c); fi
  for harness in CODEX_THREAD_ID CLAUDE_CODE_SESSION_ID; do
    [[ $harness == CODEX_THREAD_ID ]] && prefix=x || prefix=c
    for id in '' KEY1 12345678901 aaaaaaaa-to-be-unset placeholder-123456789012 123456789012-STUB 123456789012_null_id é123456789012 bad/123456789012; do
      ok ID.$sh.$harness.$id "$(z "$harness=$id" TMPDIR="$DEF" $run 'printf %s "${CLEAN_DEV_SCRATCH-UNSET}|$TMPDIR"' 2>/dev/null)" "UNSET|$DEF"
    done
    for id in maintree0001 $TID myplaceholder123 id-MixedCase123; do
      tail="${id[-12,-1]}"
      ok ID.$sh.$harness.$id "$(z "$harness=$id" TMPDIR="$DEF" $run 'printf %s "${CLEAN_DEV_SCRATCH-UNSET}|$TMPDIR"' 2>/dev/null)" "$EXT/scratch/$prefix-$tail|$EXT/scratch/$prefix-$tail/tmp"
    done
    ok ID.$sh.precedence "$(z CLAUDE_CODE_SESSION_ID=KEY1 CODEX_THREAD_ID=$TID TMPDIR="$DEF" $run 'printf %s "${CLEAN_DEV_SCRATCH-UNSET}"' 2>/dev/null)" UNSET
  done
done

# R Python bytecode goes to the cache, never __pycache__ in the tree
if [[ -x /usr/bin/python3 ]] && /usr/bin/python3 -c 1 2>/dev/null; then
  mkdir -p "$sim/pyrepo" && print 'X = 1' > "$sim/pyrepo/pymod.py"
  z /bin/zsh -c "cd '$sim/pyrepo' && /usr/bin/python3 -c 'import pymod'" 2>/dev/null
  ok R.notree "$( [[ -e $sim/pyrepo/__pycache__ ]] && print present || print absent)" absent
  ok R.cached "$( ls $EXT/deps/pycache/**/pymod*.pyc(DN) 2>/dev/null | head -1 | grep -c pymod)" 1
fi

# U mount identity, fork-free: the fixture volume is a plain directory (a stale mount point), so the normal check routes
#   it internal in zsh (zstat device check) and in bash 3.2 (no .fseventsd at the volume root). Bash accepts a volume
#   root that has the .fseventsd folder macOS keeps on mounted writable volumes, or one that the parent shell routed to
#   already; zsh still compares devices.
ok U.strictzsh "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST=strict)" internal
ok U.strictsession "$(get TMPDIR CLAUDE_CODE_SESSION_ID=$SID DEV_STORAGE_VOLUME_TEST=strict)" "$INT/scratch/$KEY/tmp"
# The zsh device check with simulated devices: devmode PARENT MOUNT CACHE gives the device of the mount point's parent,
#   the mount point and the cache. zsh runs a function before the builtin of the same name, so env.zsh calls this zstat.
devmode() {
  z DEV_STORAGE_VOLUME_TEST=strict /bin/zsh -f -c '
    vol="$1"; cache="$2"; devs=("${@:3}")
    zstat() {
      case "$3 $5" in
        "+device ${vol%/*}") set -A "$2" $devs[1] ;;
        "+device $vol") set -A "$2" $devs[2] ;;
        "+device $cache") set -A "$2" $devs[3] ;;
        *) return 1 ;;
      esac
    }
    . "$HOME/dev/machine/env.zsh"; printf %s "$CLEAN_DEV_MODE"' fixture "$V" "$EXT" "$@" 2>/dev/null
}
ok U.device-mounted "$(devmode 1 2 2)" external
ok U.device-stale "$(devmode 1 1 1)" internal
ok U.device-cache-elsewhere "$(devmode 1 2 3)" internal
bmode() { z "$@" /bin/bash -c '. "$HOME/dev/machine/env.zsh"; printf %s "$CLEAN_DEV_MODE"' 2>/dev/null; }
ok U.strictbash "$(bmode DEV_STORAGE_VOLUME_TEST=strict)" internal
ok U.normalzsh "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST=)" internal
ok U.normalbash "$(bmode DEV_STORAGE_VOLUME_TEST=)" internal
ok U.stampbash "$(bmode DEV_STORAGE_VOLUME_TEST= CLEAN_DEV_STAMP="external|$EXT|$KEY")" external
ok U.otherstampbash "$(bmode DEV_STORAGE_VOLUME_TEST= CLEAN_DEV_STAMP="external|$sim/other|$KEY")" internal
ok U.stampzsh "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST= CLEAN_DEV_STAMP="external|$EXT|")" internal
mkdir "$V/.fseventsd"
ok U.strictbash-fseventsd "$(bmode DEV_STORAGE_VOLUME_TEST=strict)" external
ok U.strictzsh-fseventsd "$(get CLEAN_DEV_MODE DEV_STORAGE_VOLUME_TEST=strict)" internal
rmdir "$V/.fseventsd"; ln -s "$sim" "$V/.fseventsd"
ok U.strictbash-linked "$(bmode DEV_STORAGE_VOLUME_TEST=strict)" internal
rm "$V/.fseventsd"
# A redirected cache component routes internal in both shells, as the runtime refuses it.
mv "$V/dev/cache" "$sim/real-cache"; ln -s "$sim/real-cache" "$V/dev/cache"
ok U.linkedcache-zsh "$(get CLEAN_DEV_MODE)" internal
ok U.linkedcache-bash "$(bmode)" internal
rm "$V/dev/cache"; mv "$sim/real-cache" "$V/dev/cache"
ok U.restored "$(bmode)" external

# W a cache that does not open for writing routes internal although its permission bits look right: the probe file stands in
#   for a volume that macOS keeps the app from. Opening it keeps its content, and a parent shell's word is not checked again.
# X with EXTERNAL_VOLUME_ID in the policy the first line of the marker file must be that value.
MARK="$EXT/.clean-development-volume"
for sh in zsh bash; do
  if [[ $sh == zsh ]]; then bare=(/bin/zsh -f -o noclobber -c); else bare=(/bin/bash -C -c); fi
  smode() { z "$@" $bare '. "$HOME/dev/machine/env.zsh"; printf %s "$CLEAN_DEV_MODE"' 2>&1; }
  rm -f "$PROBE"
  ok W.$sh.create "$(smode)|$( [[ -f $PROBE && ! -s $PROBE ]] && print empty)" 'external|empty'
  print keep > "$PROBE"
  ok W.$sh.content "$(smode)|$(<"$PROBE")" 'external|keep'
  chmod 400 "$PROBE"
  ok W.$sh.denied "$(smode)" internal
  ok W.$sh.stamp "$(smode CLEAN_DEV_STAMP="external|$EXT|")" external
  rm -f "$PROBE"; ln -s "$sim/probe-target" "$PROBE"
  ok W.$sh.linked "$(smode)|$( [[ -e $sim/probe-target ]] && print made)" 'internal|'
  rm "$PROBE"
  cp "$H/dev/machine/storage.conf" "$sim/storage.conf.id.bak"
  print 'EXTERNAL_VOLUME_ID=my-drive-0001' >> "$H/dev/machine/storage.conf"
  ok X.$sh.missing "$(smode)" internal
  print -l my-drive-0001 'a note' > "$MARK"; ok X.$sh.match "$(smode)" external
  print -n my-drive-0001 > "$MARK"; ok X.$sh.nonewline "$(smode)" external
  { print my-drive-0001; printf '%070000d' 0; } > "$MARK"; ok X.$sh.large "$(smode)" external
  { print -n my-drive-0001; printf '%070000d' 0; } > "$MARK"; ok X.$sh.longline "$(smode)" internal
  print my-drive-00012 > "$MARK"; ok X.$sh.differs "$(smode)" internal
  print my-drive-0001 > "$sim/marker"; ln -sf "$sim/marker" "$MARK"; ok X.$sh.linked "$(smode)" internal
  rm "$MARK"
  cp "$sim/storage.conf.id.bak" "$H/dev/machine/storage.conf"
done

# Q messages: one line on stderr for each problem in an interactive shell, none in the others. The answer comes last.
talk() { z TERM=dumb TMPDIR="$DEF" "${@:2}" /bin/zsh -f $1 -c '. "$HOME/dev/machine/env.zsh"; print -r -- "$CLEAN_DEV_MODE|$TMPDIR"' 2>&1; }
says() {
  local lines=("${(@f)$(talk -i "${@:4}")}")
  ok $1.message "${(M)#lines:#env.zsh: *}|${${(M)lines:#env.zsh: *$2*}:+found}" '1|found'
  ok $1.result "$lines[-1]" "$3"
  ok $1.quiet "$(talk +i "${@:4}")" "$3"
}
ok Q.valid "$(talk -i | grep -c '^env.zsh:')" 0
says Q.id 'agent id rejected (shorter than 12 characters)' "external|$DEF" CODEX_THREAD_ID=KEY1
cp "$H/dev/machine/storage.conf" "$sim/storage.conf.q.bak"
print 'UNKNOWN_POLICY_KEY=1' >> "$H/dev/machine/storage.conf"
says Q.policy 'storage.conf is invalid; external storage disabled' "internal|$DEF"
cp "$sim/storage.conf.q.bak" "$H/dev/machine/storage.conf"
rm -rf "$EXT/deps/npm" "$EXT/scratch/$KEY"; : > "$EXT/deps/npm"
says Q.folder "could not create the cache folder $EXT/deps/npm;" "external|$DEF"
rm "$EXT/deps/npm"; : > "$EXT/scratch/$KEY"
says Q.scratch "agent scratch folder $EXT/scratch/$KEY/tmp is missing" "external|$DEF" CLAUDE_CODE_SESSION_ID=$SID
rm "$EXT/scratch/$KEY"

# S a root shell selects the same paths and writes nothing. This copy of the file believes that it runs as root.
sed 's/"${EUID:-}" = 0/0 = 0/' "$H/dev/machine/env.zsh" > "$sim/env-root.zsh"
ok S.fixture "$(grep -c '0 = 0' "$sim/env-root.zsh")" 1
for sh in zsh bash; do
  if [[ $sh == zsh ]]; then bare=(/bin/zsh -f -c); else bare=(/bin/bash -c); fi
  for mode in present absent; do
    rm -rf "$EXT" "$INT" "$WORK"; mkdir -p "$EXT"
    if [[ $mode == present ]]; then want="external|$EXT|$V/dev"; else want="internal|$INT|$WORK"; fi
    before="$(find "$H" "$V" -print | LC_ALL=C sort)"
    ok S.$sh.$mode "$(z DEV_STORAGE_VOLUME_TEST=$mode CLAUDE_CODE_SESSION_ID=$SID TMPDIR="$DEF" $bare '. "$1"; printf "%s|%s|%s|%s" "$CLEAN_DEV_MODE" "$DEVCACHE" "$CLEAN_DEV_WORK" "$TMPDIR"' _ "$sim/env-root.zsh" 2>&1)" "$want|$DEF"
    ok S.$sh.$mode.nowrite "$(find "$H" "$V" -print | LC_ALL=C sort)" "$before"
  done
done

# T CLEAN_DEV_WORK prefers a writable LAB_ROOT parent below the mount, then writable EXTERNAL_ROOT, else ~/dev/work.
cp "$H/dev/machine/storage.conf" "$sim/storage.conf.worktree.bak"
sed "s#^LAB_ROOT=.*#LAB_ROOT=$V/not-created/lab#" "$sim/storage.conf.worktree.bak" > "$H/dev/machine/storage.conf"
ok T.customlab "$(get CLEAN_DEV_WORK)" "$V/dev"
sed "s#^LAB_ROOT=.*#LAB_ROOT=$V/work/lab#" "$sim/storage.conf.worktree.bak" > "$H/dev/machine/storage.conf"
mkdir -p "$V/work"
ok T.labparent "$(get CLEAN_DEV_WORK)" "$V/work"
chmod 500 "$V/work"
ok T.labparent-readonly "$(get CLEAN_DEV_WORK)" "$V/dev"
chmod 700 "$V/work"
chmod 500 "$V/dev"
ok T.labparent-extroot-readonly "$(get CLEAN_DEV_WORK)" "$V/work"
chmod 700 "$V/dev"
cp "$sim/storage.conf.worktree.bak" "$H/dev/machine/storage.conf"
ok T.external "$(get CLEAN_DEV_WORK)" "$V/dev"
ok T.session "$(get CLEAN_DEV_WORK CLAUDE_CODE_SESSION_ID=$SID)" "$V/dev"
rm -rf "$WORK"
ok T.absent "$(get CLEAN_DEV_WORK DEV_STORAGE_VOLUME_TEST=absent)|$( [[ -d $WORK ]] && print made)" "$WORK|made"
chmod 500 "$V/dev"
ok T.readonly "$(get CLEAN_DEV_WORK)" "$WORK"
chmod 600 "$V/dev"
ok T.nosearch "$(get CLEAN_DEV_WORK)" "$WORK"
chmod 700 "$V/dev"
# Without a usable work folder there is none: ~/dev/machine holds the files that every shell runs.
rmdir "$WORK"; : > "$WORK"
ok T.none "$(get CLEAN_DEV_WORK DEV_STORAGE_VOLUME_TEST=absent)" UNSET
rm "$WORK"

ok Z.nostate "$( [[ -e $STATE ]] && print written || print none)" none
print "env-modes: $pass passed, $fail failed"
exit $(( fail > 0 ))
