#!/bin/sh
# Run with `sh tst/agy.sh`. Checks that reviewer/agy.sh passes the input on and deletes the profile folder, with a stand-in for agy.

here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export work

cat > "$work/agy" <<'X'
#!/bin/sh
echo "${1#--gemini_dir=}" > "$work/profile"
echo saved > "${1#--gemini_dir=}/conversation"
echo "$$" > "$work/pid"
cat
[ "$2" = slow ] && exec sleep 30
exit 7
X
chmod +x "$work/agy"
PATH="$work:$PATH"

check() {
	if [ "$2" = "$3" ]; then echo "pass: $1"; else echo "FAIL: $1 (expected $2, got $3)"; exit 1; fi
}
gone() { [ -e "$(cat "$work/profile")" ] && echo left || echo gone; }

output=$(echo hello | sh "$here/reviewer/agy.sh" fast)
check 'the exit code is passed on' 7 $?
check 'the input is passed on' hello "$output"
check 'a finished run leaves nothing' gone "$(gone)"

echo hello | sh "$here/reviewer/agy.sh" slow > "$work/output" &
wrapper=$!
while ! [ -s "$work/output" ]; do sleep 0.1; done
kill "$wrapper"
wait "$wrapper"
check 'a stopped run says so' 143 $?
check 'a stopped run leaves nothing' gone "$(gone)"
check 'a stopped run stops agy' gone "$(kill -0 "$(cat "$work/pid")" 2>/dev/null && echo left || echo gone)"
