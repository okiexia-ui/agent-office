#!/bin/zsh
cd "${0:A:h}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"
if [[ "$PWD" == */Contents/Resources/runtime && -x ../bin/node ]]; then
  export PATH="$PWD/../bin:$PATH"
fi
if ! command -v node >/dev/null && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh"
  nvm use --silent >/dev/null 2>&1
fi

echo "选择任务中提示需要重新登录的工具。登录成功后，等待该工具的任务会自动继续。"
echo "1) Codex"
echo "2) Claude"
read -r "choice?输入 1 或 2，按回车取消："
case "$choice" in
  1) provider=Codex ;;
  2) provider=Claude ;;
  *) exit 0 ;;
esac
if ! command -v node >/dev/null; then
  echo "没有找到 Node.js。请先安装 Node.js 22.19 或更新版本。"
  exit 1
fi
node scripts/project-login.mjs "$provider"
code=$?
if [[ -t 0 ]]; then
  read -k 1 "?按任意键关闭这个窗口…"
  echo
fi
exit $code
