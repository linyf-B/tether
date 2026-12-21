/**
 * Build public/index.html from design/ui/v2.html (production shell, no demo data).
 * 做法：保留 v2 的整套 CSS，只把 #panels 里 10 个 panel 的正文替换为生产结构，
 * 保留 tabbar / sheets / toast。按 section 整段替换，避免嵌套错位。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const v2Path = path.resolve(root, '../design/ui/v2.html')
const outPath = path.join(root, 'public/index.html')

const v2 = fs.readFileSync(v2Path, 'utf8')

const styleMatch = v2.match(/<style>([\s\S]*?)<\/style>/)
if (!styleMatch) throw new Error('no <style> in v2')
let css = styleMatch[1]

// 生产环境补充样式（v2 原型里没有的）
css += `
  /* ---------- production additions ---------- */
  .screen{width:100vw;height:100dvh;min-height:100dvh}
  html,body{overflow:hidden;background:var(--screen)}
  .diff-file{background:var(--card);border:1px solid var(--line-soft);border-radius:13px;overflow:hidden;margin-bottom:9px}
  .diff-file.open{border-color:var(--line)}
  .diff-file .df-body{display:none;border-top:1px solid var(--line-soft)}
  .diff-file.open .df-body{display:block}
  .diff-file.open .df-head .t-chev{transform:rotate(90deg)}
  .diff-sum{display:flex;align-items:center;gap:8px;padding:9px 11px;margin-bottom:9px;border-radius:12px;background:var(--card-2);border:1px solid var(--line-soft);font-size:11.5px}
  .diff-sum .p{color:var(--diff-add-fg)}.diff-sum .m{color:var(--diff-del-fg)}
  .df-acts{display:flex;align-items:center;gap:6px;padding:8px 11px;border-top:1px solid var(--line-soft);background:var(--card-2)}
  .df-acts .btn{width:auto;flex:none}
  .df-body .df-acts{border-top:1px solid var(--line-soft)}
  .dsplit{display:grid;grid-template-columns:1fr 1fr;font-family:var(--mono);font-size:10.5px;line-height:1.55}
  .dsplit .drow{display:contents}
  .dsplit .dcell{display:flex;gap:6px;padding:0 6px;white-space:pre-wrap;word-break:break-word;min-height:1.55em}
  .dsplit .dcell.add{background:var(--diff-add-bg);color:var(--diff-add-fg)}
  .dsplit .dcell.del{background:var(--diff-del-bg);color:var(--diff-del-fg)}
  .dsplit .dcell.ctx{color:var(--text-2)}
  .dsplit .dcell.empty{background:rgba(255,255,255,.012)}
  .dsplit .dcell .gn{color:var(--diff-gutter);flex:none;width:22px;text-align:right;user-select:none}
  .dsplit .dcell .tx{flex:1;min-width:0}
  .dsplit .dfold{grid-column:1/-1;padding:5px 8px;background:var(--card-2);border:0;border-top:1px solid var(--line-soft);border-bottom:1px solid var(--line-soft);color:var(--text-3);font-family:var(--mono);font-size:9.5px;text-align:left;width:100%}
  .detail-fab{position:absolute;right:14px;bottom:188px;z-index:12;width:38px;height:38px;border-radius:50%;background:var(--card);border:1px solid var(--line);display:none;place-items:center;box-shadow:0 4px 16px rgba(0,0,0,.4);color:var(--text-2);font-size:13px}
  .detail-fab.show{display:grid}
  .detail-fab.has-new{border-color:var(--amber);color:var(--amber)}
  .thinking.streaming{border-color:rgba(233,166,78,.35)}
  .thinking.streaming .thinking-head{color:var(--amber)}
  .dot-pulse{width:6px;height:6px;border-radius:50%;background:var(--amber);display:inline-block;animation:dotPulse 1.1s ease-in-out infinite;flex:none}
  @keyframes dotPulse{0%,100%{opacity:.3;transform:scale(.8)}50%{opacity:1;transform:scale(1.15)}}
  .plan-card{border-radius:13px;background:var(--card);border:1px solid var(--line-soft);padding:10px 11px}
  .plan-card .ph{display:flex;align-items:center;gap:6px;font-family:var(--mono);font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-3);margin-bottom:7px}
  .plan-card .pi{display:flex;gap:7px;font-size:12px;line-height:1.5;padding:2px 0;color:var(--text-2)}
  .plan-card .pi .pm{flex:none;width:13px;color:var(--text-3)}
  .plan-card .pi.completed{color:var(--text-3);text-decoration:line-through}
  .plan-card .pi.completed .pm{color:var(--lime)}
  .plan-card .pi.in_progress{color:var(--amber)}
  .plan-card .pi.in_progress .pm{color:var(--amber)}
  .attach-row{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:7px}
  .attach-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 8px;border-radius:9px;background:var(--card);border:1px solid var(--line);font-size:10.5px;max-width:100%}
  .attach-chip .an{font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px}
  .attach-chip .as{color:var(--text-3);font-family:var(--mono);font-size:9px}
  .attach-chip .ax{color:var(--text-3);padding:0 1px}
  .attach-chip .athumb{width:20px;height:20px;border-radius:5px;flex:none;background:linear-gradient(135deg,var(--steel),var(--clay))}
  mark{background:rgba(233,166,78,.28);color:inherit;border-radius:3px;padding:0 1px}
  .msg.agent .md-pre,.agent-text .md-pre{font-family:var(--mono);font-size:10.5px;line-height:1.65;padding:11px 12px;border-radius:10px;background:#0A0C0F;border:1px solid var(--line-soft);overflow:auto;margin:10px 0;white-space:pre}
  .agent-text .md-code,.agent-text code{font-family:var(--mono);font-size:11px;padding:1.5px 5px;border-radius:4px;background:rgba(143,166,196,.14);color:var(--steel)}
  .agent-text .md-p{margin:0 0 10px;line-height:1.65}
  .agent-text .md-p:last-child{margin-bottom:0}
  .md-h{margin:10px 0 4px;font-weight:600;color:var(--text)}
  .md-h1{font-size:15px}.md-h2{font-size:14px}.md-h3{font-size:13px}.md-h4{font-size:12.5px}
  .md-ul,.md-ol{margin:6px 0 10px;padding-left:18px}
  .md-ul li,.md-ol li{margin-bottom:5px;line-height:1.6;color:var(--text-2);font-size:12.5px}
  .md-ul-nest{margin:4px 0 4px;padding-left:16px}
  .md-table-wrap{overflow-x:auto;margin:8px 0;border:1px solid var(--line);border-radius:10px}
  .md-table{border-collapse:collapse;width:100%;font-size:11.5px}
  .md-table th{text-align:left;padding:7px 10px;background:var(--card-2);color:var(--text-2);font-weight:600;border-bottom:1px solid var(--line);white-space:nowrap}
  .md-table td{padding:7px 10px;border-bottom:1px solid var(--line-soft);color:var(--text-2);vertical-align:top}
  .md-table tr:last-child td{border-bottom:0}
  .md-quote{margin:8px 0;padding:6px 10px;border-left:2px solid var(--line);color:var(--text-3);font-size:12px}
  .md-quote .md-p{margin:0 0 6px;font-size:12px}
  .md-hr{border:0;border-top:1px solid var(--line-soft);margin:12px 0}
  .md-tasks{list-style:none;padding-left:4px}
  .md-task{list-style:none;margin-left:0}
  .md-check{display:inline-block;width:16px;margin-right:4px;color:var(--lime);font-size:11px}
  .agent-text a{color:var(--steel);text-decoration:underline}
  .agent-text em{color:var(--text-2);font-style:italic}
  .agent-text del{color:var(--text-3);text-decoration:line-through}
  .hl{color:var(--amber)}
  .dfold{display:block;width:100%;text-align:left;padding:5px 10px;background:var(--card-2);border:0;border-top:1px solid var(--line-soft);border-bottom:1px solid var(--line-soft);color:var(--text-3);font-family:var(--mono);font-size:9.5px}
`

// ---------- 取出 v2 的 #panels 与 sheets 区块 ----------
const panelsStart = v2.indexOf('<div id="panels">')
const panelsEnd = v2.indexOf('<nav class="tabbar"', panelsStart)
if (panelsStart < 0 || panelsEnd < 0) throw new Error('panels not found')
let inner = v2.slice(panelsStart, panelsEnd)

// 去掉假状态栏
inner = inner.replace(/<div class="status">[\s\S]*?<\/div>\s*(?=<div id="panels">)/m, '')
inner = inner.replace(/^\s*<div class="status">[\s\S]*?<\/div>\s*$/m, '')

// ---------- 各 panel 生产版正文 ----------
const P = {}

P.sessions = `<div class="scroll">
              <div class="page-head">
                <div>
                  <div class="eyebrow">Agents · 本机</div>
                  <h1 class="page-title">会话</h1>
                </div>
                <div class="head-acts">
                  <button class="icon-round" type="button" data-toggle-search aria-label="搜索">
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.4" stroke="currentColor" stroke-width="1.5"/><path d="m10.4 10.4 3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                  </button>
                  <button class="icon-round" type="button" data-go="new" aria-label="新建会话">
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2.5v11M2.5 8h11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                  </button>
                </div>
              </div>

              <div class="searchbar" id="searchInline" hidden>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.4" stroke="currentColor" stroke-width="1.5"/><path d="m10.4 10.4 3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="search" id="searchInput" placeholder="搜索会话、仓库、分支…" aria-label="搜索会话">
                <button class="btn link" type="button" data-clear-search>取消</button>
              </div>

              <button class="mstrip" type="button" data-go="machine">
                <span class="mdot"></span>
                <span class="mstrip-main">
                  <span class="mstrip-name" id="mstripName">—</span>
                  <span class="mstrip-sub" id="mstripSub">—</span>
                </span>
                <span class="mstrip-stats" id="mstripStats"><span><b>0</b>运行</span><span><b>0</b>待输入</span></span>
              </button>

              <div class="chips" id="stateChips"></div>
              <div class="chips wrap" id="repoChips"></div>

              <div id="sessionList"></div>

              <div class="empty" id="listEmpty" style="display:none">
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H12l-4.6 3.3A.8.8 0 0 1 6 18.6V16h.5A2.5 2.5 0 0 1 4 13.5v-7Z" stroke="currentColor" stroke-width="1.4"/></svg>
                <b>没有匹配的会话</b>
                <span>换个筛选条件，或新建一个本机会话。</span>
              </div>
              <div class="note" style="margin-top:14px"><b>云 Agent 未启用。</b>本阶段只遥控本机会话。</div>
            </div>`

P.detail = `<div class="dhead">
              <button class="back" type="button" data-go="sessions" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name" id="dhName">—</div>
                <div class="dh-meta" id="dhMeta"><span class="tool-chip">—</span></div>
              </div>
              <button class="ring" type="button" data-sheet="usage" aria-label="上下文用量">
                <svg width="30" height="30" viewBox="0 0 30 30"><circle cx="15" cy="15" r="12" fill="none" stroke="var(--ring-track)" stroke-width="2.5"/><circle id="ringArc" cx="15" cy="15" r="12" fill="none" stroke="var(--ring-fill)" stroke-width="2.5" stroke-dasharray="75.4" stroke-dashoffset="75.4" stroke-linecap="round"/></svg>
                <span id="ringPct">—</span>
              </button>
              <button class="back" type="button" data-sheet="more" aria-label="更多">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="3" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="13" cy="8" r="1.3"/></svg>
              </button>
            </div>

            <button class="ctxbar" type="button" data-go="repo" id="ctxbar">
              <span class="repo" id="ctxRepo">—</span><span class="sep">·</span>
              <span class="br" id="ctxBranch">—</span><span class="sep">·</span>
              <span class="live" id="ctxLive"><i></i>—</span>
              <span class="sync" id="ctxSync">—</span>
            </button>

            <div class="scroll composer-pad" id="detailScroll">
              <div class="thread" id="thread"></div>
            </div>

            <button class="detail-fab" type="button" id="detailFab" aria-label="新消息" hidden>↓</button>

            <div class="composer">
              <button class="changed-bar" type="button" data-go="diff" id="changedBar" hidden>
                <span id="changedBarText">改动了 <b>0</b> 个文件</span>
                <span class="plus" id="changedPlus"></span><span class="minus" id="changedMinus"></span>
                <span style="margin-left:auto">Keep / Undo ›</span>
              </button>
              <button class="queue-bar" type="button" data-sheet="queue" id="queueBar" hidden>
                <span class="qn" id="queueN">0</span>
                <span class="qt" id="queuePreview">—</span>
                <span style="color:var(--amber)">管理 ›</span>
              </button>
              <div class="composer-tools">
                <button class="seg" type="button" data-sheet="mode" id="modeSeg"><span class="dot"></span>Agent ▾</button>
                <button class="seg" type="button" data-sheet="model" id="modelSeg">模型 ▾</button>
                <button class="seg" type="button" data-sheet="slash">/ 命令</button>
                <button class="seg" type="button" data-sheet="attach">@ 文件</button>
                <button class="seg" type="button" data-go="terminal">终端</button>
              </div>
              <div class="attach-row" id="attachRow" hidden></div>
              <div class="composer-box">
                <textarea rows="1" id="msgInput" placeholder="选择会话后开始…" aria-label="输入消息"></textarea>
                <button class="cbtn attach" type="button" data-sheet="attach" aria-label="附件">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
                </button>
                <button class="cbtn voice" type="button" data-sheet="voice" aria-label="语音">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 1 1-6 0V6a3 3 0 0 1 3-3Z" stroke="currentColor" stroke-width="1.6"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                </button>
                <button class="send" type="button" id="sendBtn" data-send-state="idle" aria-label="发送">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
              </div>
              <div class="composer-hint" id="composerHint">就绪 · 发送到本机会话</div>
            </div>`

P.diff = `<div class="dhead">
              <button class="back" type="button" data-go="detail" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name">改动的文件</div>
                <div class="dh-meta" id="diffMeta"><span>—</span></div>
              </div>
              <div class="segctl" id="diffView">
                <button class="on" type="button" data-diffview="unified">统一</button>
                <button type="button" data-diffview="split">分栏</button>
              </div>
            </div>
            <div class="scroll" id="diffScroll">
              <div id="diffSummary"></div>
              <div id="diffList"></div>
              <div class="note" id="diffNote" style="margin-top:4px">Undo 会丢弃该文件的改动，<b>不可撤销</b>。</div>
              <div class="btnrow">
                <button class="btn ghost" type="button" id="diffPrBtn">开 PR</button>
                <button class="btn primary" type="button" data-sheet="commit">提交</button>
              </div>
              <div class="note" id="diffGhNote" style="margin-top:9px;display:none"></div>
            </div>`

P.subagents = `<div class="dhead">
              <button class="back" type="button" data-go="detail" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name">子 Agent</div>
                <div class="dh-meta" id="subMeta"><span>—</span></div>
              </div>
            </div>
            <div class="scroll">
              <div id="subagentList"></div>
              <div class="note"><b>停止受限于运行方式：</b>CLI 会话可直接中断；IDE 会话只能等待其自行结束。</div>
            </div>`

P.inbox = `<div class="scroll">
              <div class="page-head">
                <div>
                  <div class="eyebrow" id="inboxEyebrow">Inbox</div>
                  <h1 class="page-title">需关注</h1>
                </div>
                <div class="head-acts">
                  <button class="btn amber sm" type="button" id="inboxAllowAll">全部允许</button>
                </div>
              </div>
              <div id="inboxList"></div>
              <div class="note" style="margin-top:12px">「全部允许」只作用于<b>低风险</b>项；高风险仍需逐条确认。</div>
            </div>`

P.machine = `<div class="scroll">
              <div class="page-head">
                <div>
                  <div class="eyebrow">Machine</div>
                  <h1 class="page-title">机器</h1>
                </div>
                <button class="icon-round" type="button" data-sheet="pair" aria-label="配对">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="12" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M8 20h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                </button>
              </div>
              <div id="machineBody"></div>
              <div class="note" style="margin-top:11px"><b>云 VM 不在本阶段。</b>机器页只显示本机。</div>
            </div>`

P.repo = `<div class="dhead">
              <button class="back" type="button" data-go="sessions" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name" id="repoTitle">仓库</div>
                <div class="dh-meta" id="repoMeta"><span>—</span></div>
              </div>
            </div>
            <div class="scroll" id="repoBody"></div>`

P.settings = `<div class="scroll">
              <div class="page-head">
                <div>
                  <div class="eyebrow">Settings</div>
                  <h1 class="page-title">设置</h1>
                </div>
              </div>

              <div class="group-label">外观</div>
              <div class="list">
                <div class="row"><span class="row-main"><span class="row-title">主题</span><span class="row-sub">夜间 / 白天 / 跟随系统</span></span>
                  <span class="segctl" data-themeset>
                    <button data-theme-set="night" class="on" type="button">夜间</button>
                    <button data-theme-set="day" type="button">白天</button>
                    <button data-theme-set="auto" type="button">自动</button>
                  </span>
                </div>
                <div class="row"><span class="row-main"><span class="row-title">字号</span></span>
                  <span class="segctl" data-sizeset>
                    <button data-size-set="sm" type="button">小</button>
                    <button data-size-set="md" class="on" type="button">中</button>
                    <button data-size-set="lg" type="button">大</button>
                  </span>
                </div>
              </div>

              <div class="group-label">通知</div>
              <div class="list">
                <div class="row"><span class="row-main"><span class="row-title">审批推送</span><span class="row-sub">有待审批时推送提醒</span></span><label class="switch"><input type="checkbox" id="prefPush" checked><i></i></label></div>
                <div class="row"><span class="row-main"><span class="row-title">仅 Wi-Fi</span><span class="row-sub">移动网络下不同步</span></span><label class="switch"><input type="checkbox" id="prefWifi"><i></i></label></div>
                <div class="row"><span class="row-main"><span class="row-title">端到端加密</span><span class="row-sub">Tunnel 通道</span></span><label class="switch"><input type="checkbox" id="prefE2e" checked><i></i></label></div>
              </div>

              <div class="group-label">诊断</div>
              <div class="list">
                <div class="row"><span class="row-main"><span class="row-title">版本</span></span><span class="row-end" id="verText">—</span></div>
                <button class="row" type="button" id="btnPing"><span class="row-main"><span class="row-title">连接测试</span></span><span class="row-end ok" id="pingText">—</span></button>
                <button class="row" type="button" data-sheet="audit"><span class="row-main"><span class="row-title">审计日志</span><span class="row-sub">审批与授权记录</span></span><span class="row-end">›</span></button>
              </div>

              <div class="group-label">危险区</div>
              <div class="list">
                <button class="row danger" type="button" id="btnLogout"><span class="row-main"><span class="row-title">退出</span><span class="row-sub">清除本机 token</span></span></button>
              </div>
              <div class="note" style="margin-top:11px">Tether · 本机执行，手机只遥控</div>
            </div>`

P.terminal = `<div class="dhead">
              <button class="back" type="button" data-go="detail" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name">终端</div>
                <div class="dh-meta" id="termMeta"><span>只读</span></div>
              </div>
              <button class="back" type="button" id="termFollowBtn" aria-label="自动跟随">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M12 4v16M6 14l6 6 6-6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
            </div>
            <div class="scroll">
              <div class="term" id="termLog"></div>
              <div class="note" style="margin-top:10px"><b>终端只读。</b>需要执行命令时用 composer 下发，由 Agent 走审批执行。</div>
            </div>`

P.new = `<div class="dhead">
              <button class="back" type="button" data-go="sessions" aria-label="返回">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M9.8 3.2 5 8l4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
              <div class="dh-title">
                <div class="dh-name">新建本机会话</div>
                <div class="dh-meta"><span>本机 · 非云</span></div>
              </div>
            </div>
            <div class="scroll" id="newForm"></div>`

// ---------- 按 section 整段替换 ----------
function replacePanel(html, screen, body) {
  const re = new RegExp(
    `(<section class="panel[^"]*" data-screen="${screen}"[^>]*>)([\\s\\S]*?)(</section>)`,
    'm',
  )
  if (!re.test(html)) throw new Error('panel not found: ' + screen)
  return html.replace(re, `$1\n${body}\n          $3`)
}

for (const k of Object.keys(P)) inner = replacePanel(inner, k, P[k])

// 会话列表 panel 保留 active
inner = inner.replace('<section class="panel" data-screen="sessions">', '<section class="panel active" data-screen="sessions">')

// ---------- sheets ----------
const sheetsStart = v2.indexOf('<div id="sheets">')
if (sheetsStart < 0) throw new Error('sheets not found')
// 找到与 #sheets 配对的闭合：从 sheetsStart 开始数 div
let depth = 0, i = sheetsStart, sheetsEnd = -1
const tagRe = /<div\b|<\/div>/g
tagRe.lastIndex = sheetsStart
let m
while ((m = tagRe.exec(v2))) {
  if (m[0] === '<div') depth++
  else {
    depth--
    if (depth === 0) { sheetsEnd = m.index + '</div>'.length; break }
  }
}
if (sheetsEnd < 0) throw new Error('sheets end not found')
let sheets = v2.slice(sheetsStart, sheetsEnd)

/** 按 div 深度取出某个 sheet 的完整 HTML 片段（避免非贪婪正则跨块吞并） */
function sliceSheet(html, name) {
  const start = html.indexOf(`<div class="sheet" id="sheet-${name}">`)
  if (start < 0) throw new Error('sheet not found: ' + name)
  let depth = 0, i = start, end = -1
  const re = /<div\b|<\/div>/g
  re.lastIndex = start
  let m
  while ((m = re.exec(html))) {
    if (m[0] === '<div') depth++
    else {
      depth--
      if (depth === 0) { end = m.index + '</div>'.length; break }
    }
  }
  if (end < 0) throw new Error('sheet end not found: ' + name)
  return { start, end, html: html.slice(start, end) }
}

function replaceSheet(html, name, newHtml) {
  const { start, end } = sliceSheet(html, name)
  return html.slice(0, start) + newHtml + html.slice(end)
}

sheets = replaceSheet(sheets, 'queue', `<div class="sheet" id="sheet-queue">
            <div class="sheet-panel">
              <div class="sheet-handle"></div>
              <div class="sheet-title">排队消息</div>
              <div class="sheet-sub">Agent 本轮结束后按顺序发送</div>
              <div id="queueSheetList"></div>
              <button class="btn ghost block" type="button" data-close-sheet>关闭</button>
            </div>
          </div>`)

sheets = replaceSheet(sheets, 'audit', `<div class="sheet" id="sheet-audit">
            <div class="sheet-panel">
              <div class="sheet-handle"></div>
              <div class="sheet-title">审计日志</div>
              <div class="sheet-sub">审批与授权记录 · 只读</div>
              <div id="auditSheetList"></div>
              <button class="btn ghost block" type="button" data-close-sheet>关闭</button>
            </div>
          </div>`)

sheets = replaceSheet(sheets, 'confirm', `<div class="sheet" id="sheet-confirm">
            <div class="sheet-panel">
              <div class="sheet-handle"></div>
              <div class="sheet-title" id="confirmTitle">确认</div>
              <div class="sheet-sub" id="confirmText">—</div>
              <div class="btnrow">
                <button class="btn ghost" type="button" data-close-sheet>取消</button>
                <button class="btn danger-ghost" type="button" id="confirmOk">确认</button>
              </div>
            </div>
          </div>`)

sheets = replaceSheet(sheets, 'confirmUndo', `<div class="sheet" id="sheet-confirmUndo">
            <div class="sheet-panel">
              <div class="sheet-handle"></div>
              <div class="sheet-title">撤销这个文件的改动？</div>
              <div class="sheet-sub" id="undoText">—</div>
              <div class="btnrow">
                <button class="btn ghost" type="button" data-close-sheet>取消</button>
                <button class="btn danger-ghost" type="button" id="undoOk">撤销</button>
              </div>
            </div>
          </div>`)

sheets = replaceSheet(sheets, 'subview', `<div class="sheet" id="sheet-subview">
            <div class="sheet-panel">
              <div class="sheet-handle"></div>
              <div class="sheet-title" id="subviewTitle">子 Agent</div>
              <div class="sheet-sub" id="subviewSub">—</div>
              <div class="thread" id="subviewBody" style="padding-top:0"></div>
              <div class="note"><b>只读视图。</b>子 Agent 不能从这里接收输入；要干预请在主会话说明。</div>
              <div class="ap-actions">
                <button class="btn ghost sm" type="button" data-close-sheet>关闭</button>
              </div>
            </div>
          </div>`)

// ---------- 清除 sheet 内的演示数据，改成动态容器 ----------
const sheetCleanups = [
  // more：副标题 + 改动数 + 子 Agent 数
  [/<div class="sheet-sub">附件上传修复收尾<\/div>/, '<div class="sheet-sub" id="moreSub">—</div>'],
  [/<span class="om"><b>改动的文件<\/b><span>[^<]*<\/span><\/span>/, '<span class="om"><b>改动的文件</b><span id="moreDiffCount">—</span></span>'],
  [/<span class="om"><b>子 Agent<\/b><span>[^<]*<\/span><\/span>/, '<span class="om"><b>子 Agent</b><span id="moreSubCount">—</span></span>'],
  // 全局搜索 sheet：结果容器
  [/<div class="group-label" style="margin-top:2px">最近<\/div>[\s\S]*?<div class="note"><b>搜索范围：<\/b>/, '<div class="group-label" style="margin-top:2px">结果</div>\n              <div id="searchSheetList"></div>\n              <div class="note"><b>搜索范围：</b>'],
  // 会话内搜索：结果容器
  [/<div class="opt"><span class="om"><b>413<\/b>[\s\S]*?<button class="btn ghost block" data-close-sheet>关闭<\/button>/, '<div id="sessionSearchList"></div>\n              <button class="btn ghost block" data-close-sheet>关闭</button>'],
  // 重命名输入框清空
  [/<input class="ask-input" style="font-size:14px;padding:11px" value="[^"]*" aria-label="会话名称">/, '<input class="ask-input" id="renameInput" style="font-size:14px;padding:11px" value="" aria-label="会话名称">'],
  [/<button class="btn primary block" data-close-sheet data-toast="已重命名">保存<\/button>/, '<button class="btn primary block" type="button" id="renameSave">保存</button>'],
  // 提交 sheet：动态 kv
  [/<div class="kv"><span class="k">分支<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">分支</span><span class="v" id="commitBranch">—</span></div>'],
  [/<div class="kv"><span class="k">文件<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">文件</span><span class="v" id="commitFiles">—</span></div>'],
  [/<textarea class="ask-input" rows="3" style="margin-top:9px" placeholder="提交信息">[^<]*<\/textarea>/, '<textarea class="ask-input" id="commitMsg" rows="3" style="margin-top:9px" placeholder="提交信息"></textarea>'],
  [/<button class="btn primary sm" data-close-sheet data-toast="已创建提交审批">提交并推送<\/button>/, '<button class="btn primary sm" type="button" id="commitOk">提交</button>'],
  // 新建分支：动态 base
  [/<div class="kv"><span class="k">基于<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">基于</span><span class="v" id="newBranchBase">—</span></div>'],
  [/<button class="btn primary block" data-close-sheet data-toast="已创建分支审批">创建<\/button>/, '<button class="btn primary block" type="button" id="newBranchOk">创建</button>'],
  // 配对 sheet：动态
  [/<div style="text-align:center;font-family:var\(--mono\);font-size:10\.5px;color:var\(--text-3\);margin-bottom:10px">[^<]*<\/div>/, '<div id="pairCodeLine" style="text-align:center;font-family:var(--mono);font-size:10.5px;color:var(--text-3);margin-bottom:10px">—</div>'],
  [/<div class="kv"><span class="k">当前通道<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">当前通道</span><span class="v" id="pairChannel">—</span></div>'],
  [/<div class="kv"><span class="k">已绑定设备<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">已绑定设备</span><span class="v" id="pairDevices">—</span></div>'],
  [/<div class="kv"><span class="k">上次连接<\/span><span class="v">[^<]*<\/span><\/div>/, '<div class="kv"><span class="k">上次连接</span><span class="v" id="pairLastSeen">—</span></div>'],
  [/<button class="btn ghost sm" data-toast="已复制配对链接">复制链接<\/button>/, '<button class="btn ghost sm" type="button" id="pairCopy">复制链接</button>'],
  // 长按会话菜单副标题
  [/<div class="sheet-sub">附件上传修复收尾<\/div>/, '<div class="sheet-sub" id="sessmenuSub">—</div>'],
]
for (const [re, rep] of sheetCleanups) sheets = sheets.replace(re, rep)

// 会话长按菜单里的动作按钮加 id
sheets = sheets.replace(
  /<button class="opt" data-close-sheet data-toast="已复制会话 ID">/,
  '<button class="opt" type="button" id="sessmenuCopyId">',
)
sheets = sheets.replace(
  /<button class="opt" data-close-sheet data-toast="已静音">/,
  '<button class="opt" type="button" id="sessmenuMute">',
)

// pair QR 占位换成容器
sheets = sheets.replace(/<div class="qr"><i><\/i><\/div>/, '<div class="qr" id="pairQr"></div>')

// 新会话 sheet（sessmenu）保留静态按钮，由 JS 绑定

// ---------- tabbar ----------
const tabbarStart = v2.indexOf('<nav class="tabbar"', panelsEnd)
if (tabbarStart < 0) throw new Error('tabbar not found')
const tabbarEnd = v2.indexOf('</nav>', tabbarStart) + '</nav>'.length
let tabbar = v2.slice(tabbarStart, tabbarEnd)
tabbar = tabbar.replace(
  /<span class="tab-badge" id="inboxBadge">[^<]*<\/span>/,
  '<span class="tab-badge" id="inboxBadge" style="display:none">0</span>',
)

const html = `<!doctype html>
<html lang="zh-CN" data-theme="night" data-size="md">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0B0D10">
<title>Tether · 远程会话控制台</title>
<style>
${css}
</style>
</head>
<body>
<div class="screen" id="screen">
${inner}
${tabbar}
<div class="toast" id="toast" role="status" aria-live="polite"></div>
${sheets}
</div>
<script src="/tether-app.js"></script>
</body>
</html>
`

fs.writeFileSync(outPath, html, 'utf8')
console.log('Wrote', outPath, html.length, 'bytes')
