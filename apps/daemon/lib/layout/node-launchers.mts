/** The same host Node selection for standalone bundles and managed installations. */
export function nodeLaunchers(managed = false): Record<'wrenyard' | 'wrenyard.cmd', string> {
  const posix = `#!/bin/sh
set -e
self="$0"
while [ -L "$self" ]; do
  target=$(readlink "$self")
  case "$target" in
    /*) self="$target" ;;
    *) self="$(dirname -- "$self")/$target" ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd -P)
node="\${WRENYARD_NODE:-$(command -v node || true)}"
if [ -z "$node" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ]; then node="$candidate"; break; fi
  done
fi
if [ -z "$node" ]; then
  echo "wrenyard: node was not found on PATH; set WRENYARD_NODE" >&2
  exit 127
fi
${managed ? `IFS= read -r version < "$dir/current"
if ! printf '%s\\n' "$version" | grep -Eq '^[0-9]+\\.[0-9]+\\.[0-9]+$'; then
  echo "wrenyard: invalid current version" >&2
  exit 1
fi
exec "$node" "$dir/versions/$version/wrenyard/cli.mjs" "$@"
` : 'exec "$node" "$dir/cli.mjs" "$@"\n'}`
  const windows = [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "WRENYARD_NODE_EXE=%WRENYARD_NODE%"',
    'if not defined WRENYARD_NODE_EXE set "WRENYARD_NODE_EXE=node.exe"',
    ...(managed ? [
      'set "WRENYARD_VERSION="',
      'set /p "WRENYARD_VERSION=" < "%~dp0current"',
      'setlocal EnableDelayedExpansion',
      // Delayed expansion keeps the contents of current out of cmd's syntax.
      'for /f "delims=0123456789." %%V in ("!WRENYARD_VERSION!") do exit /b 1',
      'if not defined WRENYARD_VERSION exit /b 1',
      'for %%V in ("!WRENYARD_VERSION!") do (',
      '  setlocal DisableDelayedExpansion',
      '  "%WRENYARD_NODE_EXE%" "%~dp0versions\\%%~V\\wrenyard\\cli.mjs" %*',
      '  exit /b',
      ')',
    ] : ['"%WRENYARD_NODE_EXE%" "%~dp0cli.mjs" %*', 'exit /b %errorlevel%']),
    '',
  ].join('\r\n')
  return { wrenyard: posix, 'wrenyard.cmd': windows }
}
