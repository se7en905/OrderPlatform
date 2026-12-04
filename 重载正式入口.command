#!/bin/zsh -f
set -u
cd -- "${0:A:h}" || exit 1
export PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin
if ! command -v node >/dev/null; then
  print -u2 '没有找到部署使用的 Node.js。'
  exit 1
fi
node scripts/reload-formal.mjs "$@"
result=$?
if (( $# == 0 )) && [[ -t 0 ]]; then
  print '按回车关闭本次操作。'
  read -r _
fi
exit $result
