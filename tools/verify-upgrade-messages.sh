#!/usr/bin/env bash
# Exercise the real lifecycle wrappers and safe fnOS dialog writer without
# touching /var/apps, stopping a service, or requiring fnOS/root.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
lab="$(mktemp -d /tmp/nwt-upgrade-messages.XXXXXXXX)"
trap 'rm -rf -- "$lab"' EXIT
mkdir "$lab/cmd"
cp "$repo"/cmd/{upgrade_init,upgrade_callback,write_appcenter_message} "$lab/cmd/"
export TRIM_TEMP_LOGFILE="$lab/dialog" TRIM_APP_STATUS=UPGRADE NWT_TEST_DIR="$lab"
cat >"$lab/cmd/main" <<'FIXTURE'
#!/bin/bash
printf '%s\n' 'private-fixture-stdout'
printf '%s\n' 'private-fixture-stderr' >&2
case "$1" in
    __upgrade_prepare)
        if [[ "${NWT_TEST_CODE:-}" == NWT-ACL-TOOL ]]; then printf '%s: private-fixture-reason\n' "$NWT_TEST_CODE" >&2;
        elif [[ -n "${NWT_TEST_CODE:-}" ]]; then printf '%s：private-fixture-reason\n' "$NWT_TEST_CODE" >&2; fi
        exit "$NWT_TEST_RC" ;;
    __clear_upgrade_proof) touch "$NWT_TEST_DIR/cleanup-ran"; exit 9 ;;
    *) exit 88 ;;
esac
FIXTURE
cat >"$lab/cmd/save_settings" <<'FIXTURE'
#!/bin/bash
printf '%s\n' 'private-fixture-value' >&2
[[ "$1" == --upgrade ]] || exit 88
exit "$NWT_TEST_RC"
FIXTURE
export NWT_TEST_RC=0
for pair in upgrade_init:U01 upgrade_callback:U02; do
    hook="${pair%:*}"; code="NWT-${pair#*:}："
    NWT_TEST_RC=0 bash "$lab/cmd/$hook" >"$lab/std" 2>&1
    [[ ! -s "$lab/std" && ! -e "$TRIM_TEMP_LOGFILE" ]]
    rc=0; NWT_TEST_RC=41 bash "$lab/cmd/$hook" >"$lab/std" 2>&1 || rc=$?
    [[ "$rc" == 41 && "$(wc -l < "$TRIM_TEMP_LOGFILE")" == 1 ]]
    grep -q "^$code" "$TRIM_TEMP_LOGFILE"; cmp -s "$lab/std" "$TRIM_TEMP_LOGFILE"
    if grep -q private-fixture "$lab/std"; then exit 1; fi
    rm -- "$TRIM_TEMP_LOGFILE"
done
[[ -f "$lab/cleanup-ran" ]]
rc=0; NWT_TEST_RC=41 NWT_TEST_CODE=NWT-ACL-TOOL bash "$lab/cmd/upgrade_init" >"$lab/std" 2>&1 || rc=$?
[[ "$rc" == 41 ]]; grep -q "^NWT-I07：" "$TRIM_TEMP_LOGFILE"
! grep -q private-fixture "$lab/std"
rm -- "$TRIM_TEMP_LOGFILE"

# Granular reasons are allowlisted; do not echo even an apparently trusted
# line's suffix. An unknown reason falls back to the fixed prehook message.
for code in U11 U12 U13 U99; do
    rc=0
    NWT_TEST_RC=41 NWT_TEST_CODE="NWT-$code" bash "$lab/cmd/upgrade_init" >"$lab/std" 2>&1 || rc=$?
    [[ "$rc" == 41 ]]
    expected="$code"; [[ "$code" != U99 ]] || expected=U01
    grep -q "^NWT-$expected：" "$TRIM_TEMP_LOGFILE"
    ! grep -q private-fixture "$lab/std"
    cmp -s "$lab/std" "$TRIM_TEMP_LOGFILE"
    rm -- "$TRIM_TEMP_LOGFILE"
done

# A refused log destination neither exposes private output nor turns the
# failure into success or changes a file linked from the dialog location.
printf 'unchanged\n' >"$lab/other"
ln -s "$lab/other" "$TRIM_TEMP_LOGFILE"
rc=0; NWT_TEST_RC=43 bash "$lab/cmd/upgrade_init" >"$lab/std" 2>&1 || rc=$?
[[ "$rc" == 43 && "$(<"$lab/other")" == unchanged ]]
grep -q '^NWT-U01：' "$lab/std"
echo 'OK: upgrade failure stage, original status, private output, cleanup and unsafe log path'
