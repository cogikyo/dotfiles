#!/bin/sh
# Shared env vars sourced by zshenv (and any POSIX shell).

export PATH="$HOME/.config/opencode/clipboard:$HOME/.cargo/bin:$HOME/.go/bin:$HOME/.local/bin:$PATH"
case $OSTYPE in
darwin*) eval "$(/opt/homebrew/bin/brew shellenv)" ;;
*)
	export SSH_AUTH_SOCK="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/gcr/ssh"
	export ANDROID_HOME="$HOME/.local/share/android-sdk"
	export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
	;;
esac
export GOPATH="$HOME/.go"
export GOPRIVATE="git.linecode.dev/*"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

export PAGER=less
export MANPAGER='nvim +Man!'
export EDITOR=nvim
export VISUAL=nvim
export DOTS="$HOME/dotfiles"
export OPENCODE_CONFIG_DIR="$DOTS/config/opencode"
export OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

export FZF_DEFAULT_OPTS="\
--color=bg+:#222536,bg:#222536,spinner:#b29ae8,hl:#f8b486 \
--color=fg:#9db2f4,header:#f8b486,info:#6380ec,pointer:#f8b486 \
--color=marker:#6380ec,fg+:#8aa4f3,prompt:#6380ec,hl+:#f8b486"
