#!/usr/bin/env sh
# Refuses commit messages that credit Claude: GitHub turns such a line into a contributor, and only
# rewriting history takes it back out. Run by .githooks/commit-msg, .githooks/pre-push and ci.yml.
#   no-ai-credit.sh --message <file>       messages in a file: the one being committed, a pull request's
#   no-ai-credit.sh --commits <rev-list>   commits, by git rev-list arguments
CREDIT='^[[:space:]]*(co-authored-by|signed-off-by|assisted-by):.*(claude|anthropic)|generated with .*claude'

case "$1" in
--message)
	found="$(grep -iE "$CREDIT" "$2")" || exit 0
	;;
--commits)
	shift
	commits="$(git rev-list "$@")" || exit 1
	found="$(for c in $commits; do
		git log -1 --format=%B "$c" | grep -iE "$CREDIT" | sed "s/^/$(git log -1 --format=%h "$c") /"
	done)"
	[ -n "$found" ] || exit 0
	;;
*)
	echo "usage: no-ai-credit.sh --message <file> | --commits <rev-list arguments>" >&2
	exit 2
	;;
esac

echo "Refused: Claude is never credited in this repository. Take out:" >&2
echo "$found" >&2
exit 1
