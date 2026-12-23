#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

in_extension=$(ls -d "$HOME"/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)
in_terminal="$HOME/.local/bin/claude"
if [ -z "$in_extension" ] || [ ! -x "$in_terminal" ]; then
  echo "Claude Code 를 찾지 못했습니다 — mod 는 VS Code 확장에 든 판과 ~/.local/bin/claude 로 점검합니다. 둘을 설치한 뒤 다시 돌리세요." >&2
  exit 1
fi

lay_mod_types() {
  lab=$(mktemp -d)
  mkdir "$lab/home"
  cp -R mod "$lab/mod"
  laid="$lab/mod/.claude-plugin/types"
  { tries=0; while [ ! -f "$laid/tsconfig.json" ] && [ "$tries" -lt 100 ]; do sleep 0.2; tries=$((tries + 1)); done; } |
    env -i PATH="$PATH" HOME="$lab/home" CLAUDE_CONFIG_DIR="$lab/home/.claude" CLAUDE_CODE_OAUTH_TOKEN=FAKE \
      ANTHROPIC_BASE_URL=http://127.0.0.1:9 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_PLUGIN_DIR_WATCH=1 \
      "$in_extension" -p --input-format stream-json --output-format stream-json --verbose --plugin-dir "$lab/mod" >/dev/null 2>&1 || true
  mkdir -p "$1"
  cp -R "$laid/." "$1/" || { echo "mod 의 타입 선언을 만들지 못했습니다 — $in_extension 이 mod 를 싣는지 확인하세요." >&2; exit 1; }
  rm -rf "$lab"
}

check_mod() {
  version=$("$in_extension" --version | cut -d' ' -f1)
  types="out/mod-types/$version"
  [ -f "$types/tsconfig.json" ] || lay_mod_types "$types"
  cat > out/mod-types/tsconfig.json <<JSON
{
  "extends": "./$version/tsconfig.json",
  "compilerOptions": { "noUnusedLocals": true, "noUnusedParameters": true },
  "include": ["../../mod/hooks", "../../mod/types"]
}
JSON
  node node_modules/typescript/lib/tsc.js -p out/mod-types
  for claude in "$in_extension" "$in_terminal"; do
    said=$("$claude" plugin validate mod 2>&1) || { echo "$said" >&2; exit 1; }
  done
  "$in_extension" plugin test mod
}

rm -rf out/test
npm run --silent build

set -- $(find out/test -name '*.test.js' -type f 2>/dev/null | sort)
if [ "$#" -eq 0 ]; then
  echo "시험 0건 — test/ 에 <모듈>.test.ts 가 없습니다. 시험을 더한 뒤 다시 돌리세요." >&2
  exit 1
fi
check_mod >out/mod-check.txt 2>&1 &
mod_check=$!
tests=0
node --require ./out/support/guard.js --test "$@" || tests=$?
mod=0
wait "$mod_check" || mod=$?
cat out/mod-check.txt
[ "$tests" -eq 0 ] && [ "$mod" -eq 0 ]
