#!/bin/bash
set -eu

exec 3>&2 2>/dev/null
fail() { printf '%s\n' 'HUB_OWNER_OS_BOUNDARY_FIXTURE=FAIL' >&3; exit 1; }
trap fail ERR

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == Linux && $(uname -s) == Linux ]] || fail
owner=$(id -u)
[[ $owner =~ ^[1-9][0-9]*$ && $owner == "$UID" && $owner == "$EUID" ]] || fail
temp=${RUNNER_TEMP:-}
[[ $temp == /* && $temp != / && -d $temp ]] || fail
[[ $(realpath -e -- "$temp") == "$temp" ]] || fail
other=$(id -u nobody)
[[ $other =~ ^[1-9][0-9]*$ && $other != "$owner" ]] || fail

root= dir= marker=
cleanup() {
    local status=$?
    trap - EXIT ERR HUP INT TERM
    if [[ -n $marker ]]; then rm -f -- "$marker" || status=1; fi
    if [[ -n $dir ]]; then rmdir -- "$dir" || status=1; fi
    if [[ -n $root ]]; then rmdir -- "$root" || status=1; fi
    (( status == 0 )) || exit 1
}
trap cleanup EXIT
trap fail HUP INT TERM
umask 077
root=$(mktemp -d -- "$temp/hub-owner.XXXXXXXXXX")
[[ ${root%/*} == "$temp" ]] || fail
dir=$root/protected
mkdir -- "$dir"
marker=$dir/marker
printf '%s\n' 'synthetic-marker' > "$marker"
chmod 0711 -- "$root"
chmod 0700 -- "$dir"
chmod 0600 -- "$marker"
[[ $(stat -c '%u:%a' -- "$root") == "$owner:711" &&
   $(stat -c '%u:%a' -- "$dir") == "$owner:700" &&
   $(stat -c '%u:%a' -- "$marker") == "$owner:600" ]] || fail
sudo -n -u nobody -- /bin/bash -p -c '
    [[ $UID == "$1" && $EUID == "$1" && -x $2 &&
       ! -r $3 && ! -w $3 && ! -x $3 && ! -r $4 && ! -w $4 ]]
' bash "$other" "$root" "$dir" "$marker" || fail
printf '%s\n' 'synthetic-marker' | cmp -s -- "$marker" - || fail
rm -- "$marker"; marker=
rmdir -- "$dir"; dir=
rmdir -- "$root"; root=
printf '%s\n' 'HUB_OWNER_OS_BOUNDARY_FIXTURE=PASS scope=github-hosted-linux'
