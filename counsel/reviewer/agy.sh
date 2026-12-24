# Runs agy with a profile folder of its own and deletes the folder however the run ends, because agy saves the whole conversation there.
# The plugin can't do the deleting: once the person presses Esc, Claude Code refuses its calls.

profile=$(mktemp -d) || exit 1
trap 'kill "$agy" 2>/dev/null; wait; rm -rf "$profile"' EXIT
trap 'exit 143' HUP INT TERM

# A background job gets no standard input unless it is passed on by number.
exec 3<&0
agy --gemini_dir="$profile" "$@" <&3 &
agy=$!
wait "$agy"
