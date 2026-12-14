# agx Setup Guide (Gemini Web Bridge for T3 Code)

이 저장소에는 Gemini 공홈(`gemini.google.com/agent`) 세션을 T3 Code의 MCP 및 OpenCode 모델 선택기에 연결하는 **`agx`**([`tools/agx/`](../tools/agx/))가 함께 포함되어 있습니다.

## 가장 빠른 설치 방법 (Claude Code / Antigravity / T3 Code)
이 저장소를 연 상태에서 Claude Code, Antigravity 또는 T3 Code 에이전트에게 아래처럼 말하면 `.agents/skills/agx-setup/SKILL.md`를 보고 자동으로 설치·연결합니다:

> `"tools/agx랑 .agents/skills/agx-setup/SKILL.md 보고 agx 설치해서 T3 Code에 붙여줘"`

## 수동 설치 요약
1. **설치**
   ```bash
   ./tools/agx/install.sh
   ~/.local/bin/agx --help
   ```
2. **Gemini 공홈 로그인 연동**
   ```bash
   ~/.local/bin/agx login --chrome
   ```
   *(로컬 Chrome에 로그인이 없거나 원격 환경이면 브라우저에서 `https://gemini.google.com` 로그인 후 재시도하거나, `Copy as cURL` / Cookie 문자열로 `agx login --from-stdin` 실행)*
3. **T3 Code MCP 등록**
   * T3 Code 에이전트에게 `t3_mcp_server_update`로 `~/.local/bin/agx mcp-serve` 등록 요청 (또는 T3 Code MCP 설정에 추가).
   * 새 스레드부터 `agx_task_start`, `agx_task_status`, `agx_relay_chat` 등 사용 가능.
4. **(선택) T3 Code 모델 선택기(`OpenCode`)에 `agx/gemini-4-carbon-max` 등 띄우기**
   ```bash
   ~/.local/bin/agx gateway start --daemon
   ~/.local/bin/agx connect opencode --write
   ```
   이후 T3 Code **Settings → Providers → OpenCode**를 새로고침/재시작하면 드롭다운에 `agx/*` 모델이 표시됩니다. (해제: `agx connect opencode --remove`)
