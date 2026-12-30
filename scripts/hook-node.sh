# Sourced by the Claude Code hook wrappers before they run a checker. Hook processes do not
# inherit the login shell PATH, so node has to be located first (nodenv on this Mac,
# Homebrew elsewhere; Git Bash already has it). The wrapper sets $hook_name before sourcing, and
# $missing_node_status to the status the hook exits with when node is not found: 1 unless set,
# which lets the tool call go ahead and shows the message to the operator only. A PostToolUse
# wrapper sets 2, which hands the message to Claude without refusing anything, since the tool
# has already run; in a PreToolUse wrapper, 2 would refuse every call it matches.
# The nodenv shim starts many processes, so the version it would pick globally is tried before it.
nodenv="$HOME/.anyenv/envs/nodenv" version=
read -r version 2>/dev/null <"$nodenv/version"
for dir in "$nodenv/shims" "$nodenv/versions/$version/bin" /opt/homebrew/bin /usr/local/bin; do
  [ -x "$dir/node" ] && PATH="$dir:$PATH"
done
command -v node >/dev/null 2>&1 || {
  echo "$hook_name: node not found, checks skipped" >&2
  exit "${missing_node_status:-1}"
}
