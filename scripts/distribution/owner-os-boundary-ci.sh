#!/bin/bash
set -eu

exec 3>&2 2>/dev/null
phase=guard
report_failure() {
    printf 'HUB_OWNER_OS_BOUNDARY_FIXTURE=FAIL phase=%s\n' "$phase" >&3
}
fail() { report_failure; exit 1; }
trap fail ERR

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == Linux && $(uname -s) == Linux ]] || fail

phase=identity
owner=$(id -u)
[[ $owner =~ ^[1-9][0-9]*$ && $owner == "$UID" && $owner == "$EUID" ]] || fail
other=$(id -u nobody)
[[ $other =~ ^[1-9][0-9]*$ && $other != "$owner" ]] || fail

phase=fixture
[[ -d /tmp && $(realpath -e -- /tmp) == /tmp ]] || fail
root= dir= marker= db=
cleanup() {
    local status=$? cleanup_failed=0
    trap - EXIT ERR HUP INT TERM
    if [[ -n $db ]]; then rm -f -- "$db" "${db}-journal" || cleanup_failed=1; fi
    if [[ -n $marker ]]; then rm -f -- "$marker" || cleanup_failed=1; fi
    if [[ -n $dir ]]; then rmdir -- "$dir" || cleanup_failed=1; fi
    if [[ -n $root ]]; then rmdir -- "$root" || cleanup_failed=1; fi
    if (( cleanup_failed )); then
        if [[ $phase != cleanup ]]; then
            phase=cleanup
            report_failure
        fi
        exit 1
    fi
    exit "$status"
}
trap cleanup EXIT
trap fail HUP INT TERM
umask 077
root=$(mktemp -d -- /tmp/hub-owner.XXXXXXXXXX)
[[ ${root%/*} == /tmp ]] || fail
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

phase=consent-path
[[ $(realpath -e -- "$dir") == "$dir" &&
   ! -e $dir/owner-consent.sqlite && ! -L $dir/owner-consent.sqlite &&
   ! -e $dir/owner-consent.sqlite-journal && ! -L $dir/owner-consent.sqlite-journal ]] || fail
db=$dir/owner-consent.sqlite

phase=consent-approve
node scripts/distribution/owner-consent-lifecycle-fixture.mjs approve "$db" >/dev/null || fail
[[ -f $db && ! -L $db && $(stat -c '%u:%a' -- "$db") == "$owner:600" ]] || fail

phase=consent-check-approved
node scripts/distribution/owner-consent-lifecycle-fixture.mjs check-approved "$db" >/dev/null || fail

phase=identity
sudo -n -u nobody -- /bin/bash -p -c '
    [[ $UID == "$1" && $EUID == "$1" ]] || exit 21
    [[ -x /tmp && -x $2 ]] || exit 22
    [[ ! -r $3 && ! -w $3 && ! -x $3 && ! -r $4 && ! -w $4 &&
       ! -r $5 && ! -w $5 ]] || exit 23
' bash "$other" "$root" "$dir" "$marker" "$db" >/dev/null || {
    case $? in
        22) phase=traversal ;;
        23) phase=denial ;;
    esac
    fail
}
phase=integrity
printf '%s\n' 'synthetic-marker' | cmp -s -- "$marker" - || fail

phase=peer-identity
/usr/bin/python3 -I -B -S scripts/distribution/owner-peer-identity-ci.py "$root" "$other" >/dev/null || fail
printf '%s\n' 'HUB_OWNER_LOCAL_PEER_IDENTITY=PASS scope=github-hosted-linux'

phase=consent-revoke
node scripts/distribution/owner-consent-lifecycle-fixture.mjs revoke "$db" >/dev/null || fail

phase=consent-check-revoked
node scripts/distribution/owner-consent-lifecycle-fixture.mjs check-revoked "$db" >/dev/null || fail

phase=cleanup
rm -f -- "$db" "${db}-journal"; db=
rm -- "$marker"; marker=
rmdir -- "$dir"; dir=
rmdir -- "$root"; root=
printf '%s\n' 'HUB_OWNER_OS_BOUNDARY_FIXTURE=PASS scope=github-hosted-linux'
printf '%s\n' 'HUB_OWNER_CONSENT_LIFECYCLE_FIXTURE=PASS scope=github-hosted-linux'
