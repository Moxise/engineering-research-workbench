/* literature-reader · 文献阅读工作区（v2.0.0，v261009.17 合并三个插件）
 *
 * 本插件现在是**一个**「文献阅读工作区」，包含三块能力（原先分别是 literature-reader / litnote /
 * reader-assist 三个插件，按用户要求合并，说明书里体现）：
 *   ① 阅读区本体：左栏文献列表、PDF 打开/翻页/缩放/跳页、批注增改删、tab 宿主、`ERWLiterature`/`ERWCapture` 桥
 *   ② 文献笔记：阅读区「笔记」tab（编辑器 + 保存 + 插图 + AI 整理入口）+ 两个 AI 工具
 *      （`p_literature-reader__context` 读文献上下文 / `p_literature-reader__note_write` 写文献笔记，
 *        写工具仍由内核草稿闸门把关）
 *   ③ 阅读区 AI 助手：AI tab（翻译/总结/整理/润色/自定义指令 + 多模态截图 + 结果写回笔记）
 *
 * 边界：文献**数据与文件服务**全在内核（`/api/literature/*` 含 PDF Range、批注 JSON 与级联清理、
 * 笔记真值在 literature 条目）；本插件只有 UI 与两个读/写工具（经 `core_api.lit_*`）。
 * 接缝：对外提供 `window.ERWReader`（内核注册）所需的 open/openByAttachment/context，
 * 以及 `window.ERWLiterature` / `window.ERWCapture` / `window.ERWReaderAssist`（悬浮球与其它插件消费）。
 */

/* literature-reader · 文献 PDF 阅读工作区（从内核 web/literature.js 原样迁出，v261009.14）
 *
 * 归属边界（SCOPE §2.1 C6，2026-10-10 反转旧决定）：
 *   本插件 = 阅读区的**全部 UI**（左栏文献列表、PDF 视图、批注、AI tab、插件 tab、截图桥）；
 *   内核 = 文献**数据与文件服务**（`/api/literature/*`、PDF 的 Range 分片、批注 JSON 与删批注时的
 *          Preview 级联清理、笔记真值在 `literature` 知识条目）+ **文献列表/元数据条目页**
 *          （与笔记/灵感共用 `renderDocsPage`）。
 *   所以本文件**只走 HTTP**（`window.erwFetch`）：不碰 `Workspace/`、不 import 内核模块、不碰数据口径。
 *
 * 用到的内核接缝：
 *   · `window.ERWReader`（app.js §6.3）——内核在文献列表页点「PDF 阅读工作区」或点附件徽章时调本插件；
 *   · `window.ERWPanels.readerTabs()` 插件阅读区 tab；`ERWMarkBadges/ERWMarkList/ERWMarkChips/ERWTagPicker`
 *     标记与标签 UI；`ERWVisionEnabled`/`ERWAssistCustomActions` AI 面板；`window.ERWToast` 提示；
 *   · 对外保留 `window.ERWLiterature`（context/start/openByAttachment）与 `window.ERWCapture`（截图桥）：
 *     悬浮球助手与「阅读中知识关联」按原样消费，不必改；
 *   · PDF.js 仍用内核 vendor 树 `/vendor/pdfjs/**`（与 mermaid/mathjax 同类的公开 vendor 路径），
 *     本地优先、CDN 兜底——不复制进插件目录，避免 1.4 MB 重复。
 */
(()=>{
"use strict";
const q=(s,r=document)=>r.querySelector(s), qa=(s,r=document)=>Array.from(r.querySelectorAll(s));
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const clamp=v=>Math.max(0,Math.min(1,v));
/* v261009.13 · 修一个一直静默的 bug：本文件此前直接调 `toast(...)`，但 `toast` **从来不是全局**
   （app.js 里那个是 IIFE 闭包私有的），运行时实测 `typeof toast === "undefined"` ——
   于是「批注加入笔记」的两条错误路径一进就 ReferenceError，用户看到的是「点了没反应」。
   现在走内核的 `window.ERWToast`（悬浮球模块提供），没有时自己往 `#toast-stack` 放一条。 */
function toast(msg,error=false){
 if(typeof window.ERWToast==="function"){try{window.ERWToast(msg,error);return}catch{}}
 const stack=q("#toast-stack");if(!stack)return;
 const el=document.createElement("div");el.className="toast"+(error?" error":"");el.textContent=msg;
 stack.appendChild(el);setTimeout(()=>el.remove(),3200);
}
const PDF_RENDER_RADIUS=4; /* v261009p · 仅保留当前页前后少量已渲染 canvas，防长 PDF 内存随滚动线性增长 */
const PDF_DPR_CAP=2;       /* 高 DPI 屏限制离屏像素规模；视觉清晰度基本不变，显存/内存峰值显著下降 */
const S={items:[],paper:null,pdf:null,scale:1.15,current:1,pages:new Map(),observer:null,pending:null,undo:[],area:false,areaIntent:"capture",areaCleanup:null,locate:null,activeRecordId:null,noteActiveId:null,figureTarget:null,inplaceMode:false,pinnedOnly:false,generation:0,selectedAnn:null,selectionOrigin:null,dragSel:null,annotations:[],annByPage:new Map(),trimTimer:null,ai:{text:"",image:"",result:"",error:"",busy:false,instruction:""}};

async function api(url,opts={}){const r=await (window.erwFetch||fetch)(url,opts);let d={};try{d=await r.json()}catch{}if(!r.ok)throw new Error(d.message||d.error||("HTTP "+r.status));return d}
/* v261009.12 · PDF.js 优先用**本地 vendor**（`web/vendor/pdfjs/`）：核心阅读器不该依赖 CDN——
   网络受限时原本**打不开任何 PDF**。本地缺失或脚本损坏才回退 CDN；同时把 cmap 与标准字体
   路径也指向本地（中文 PDF 缺字形的根因就是没配这两项 + 没有本地 cmaps/standard_fonts）。 */
const PDFJS_VER="3.11.174";
const PDFJS_LOCAL={script:"/vendor/pdfjs/build/pdf.min.js",worker:"/vendor/pdfjs/build/pdf.worker.min.js",cmaps:"/vendor/pdfjs/cmaps/",fonts:"/vendor/pdfjs/standard_fonts/"};
const PDFJS_CDN="https://cdn.jsdelivr.net/npm/pdfjs-dist@"+PDFJS_VER+"/build/";
async function loadScriptOnce(src){return new Promise((ok,bad)=>{const s=document.createElement("script");s.src=src;s.onload=ok;s.onerror=()=>bad(new Error("加载失败："+src));document.head.appendChild(s)})}
async function ensurePdfJs(){
 if(window.pdfjsLib)return;
 let used="local";
 try{ await loadScriptOnce(PDFJS_LOCAL.script); }              /* 本地优先，不发探测请求 */
 catch(e){ used="cdn"; await loadScriptOnce(PDFJS_CDN+"pdf.min.js"); }
 if(!window.pdfjsLib)throw new Error("PDF.js 加载失败");
 window.pdfjsLib.GlobalWorkerOptions.workerSrc=used==="local"?PDFJS_LOCAL.worker:PDFJS_CDN+"pdf.worker.min.js";
 window.__pdfjsLocal=used==="local";
}
/* v260929 · 阅读区列表条目统一为文献列表页风格（.doc-item 同构）：标题→摘要→徽章行→项目+日期
   徽章行 = 阅读状态 + 收藏 + 分类标记；附件徽章去掉（点击条目本身即打开 PDF，徽章冗余）
   分类统一走「分类标记」（kind_marks），原 categories 徽章已移除（与标记重复）
   v261010b · 卡片统一高度：标题/摘要固定两行、徽章行固定单行，被省略的完整标题与项目名走 title 悬停提示 */
function litReadingStatus(x){
 const st=x&&x.reading_status;
 if(st==="在读"||st==="已读"||st==="未读")return st;
 if(x&&(x.status==="阅读中"||x.status==="在读"))return "在读";
 if(x&&(x.status==="已精读"||x.status==="已归档"||x.status==="已读"))return "已读";
 return "未读";
}
function litIsPinned(x){return !!(x&&(x.favorite||x.pinned))}
function litProgress(x){
 const total=+((x&&x.page_count)||0),last=+((x&&x.last_page)||0);
 if(total>0&&last>0){const pct=Math.max(1,Math.min(100,Math.round(last/total*100)));return {last,total,pct};}
 return null;
}
const LIT_STATUS_RANK={"在读":0,"未读":1,"已读":2};
/* v261217 · 文献库条目：置顶/正在阅读标记、阅读进度、项目/分类/摘要；置顶可一键切换，状态胶囊点击循环 未读→在读→已读 */
function litMarkChipsHtml(x,pin){
 const ids=Array.isArray(x.kind_marks)?x.kind_marks:[];
 if(!ids.length)return "";
 const catalog=window.ERWMarkList?window.ERWMarkList():[];
 const marks=[];
 ids.forEach(function(id){const m=catalog.find(function(k){return k.id===id});if(m&&!marks.some(function(v){return v.id===m.id}))marks.push(m);});
 if(!marks.length)return "";
 const avail=216-(pin?62:0); /* 卡片内可用宽度估算：已扣除置顶胶囊占位 */
 let used=0,shown=0,out=[];
 for(let i=0;i<marks.length;i++){
  const m=marks[i];const label=(m.icon?m.icon+" ":"")+(m.label||"");
  const est=14+String(label).length*10;
  const rest=marks.length-(i+1);
  const reserve=rest>0?27:0;
  if(shown>0&&used+4+est+reserve>avail)break;
  const col=esc(m.color||"#2e7d32");
  out.push('<span class="badge mark-badge lit-mark-chip" style="--mark-color:'+col+';color:'+col+';border-color:'+col+';background:'+col+'1a" title="'+esc(m.label||"")+'">'+esc(label)+'</span>');
  used+=4+est;shown++;
 }
 const rest=marks.length-shown;
 if(rest>0)out.push('<span class="lit-chip lit-chip-more" title="还有 '+rest+' 个标签未显示：'+esc(marks.slice(shown).map(function(m){return m.label||""}).join("、"))+'">+'+rest+'</span>');
 return out.join("");
}
function item(x){
 const act=S.paper?.id===x.id?" active":"";
 const status=litReadingStatus(x),pin=litIsPinned(x),prog=litProgress(x);
 const marksHtml=litMarkChipsHtml(x,pin);
 const hasTagsRow=pin||!!marksHtml;
 const proj=(x.projects||[])[0]||"";
 const summ=x.excerpt||((x.authors||"")+(x.year?(" · "+x.year):""));
 const date=x.updated_at?String(x.updated_at).slice(0,10):"";
 const statusTitle=(status==="在读"&&prog?`正在阅读：已读到第 ${prog.last}/${prog.total} 页（${prog.pct}%）`:status==="在读"?"正在阅读":status==="已读"?"已读完":"尚未开始阅读")+" · 点击切换阅读状态";
 return '<article class="doc-item lit-item'+act+(pin?' pinned':'')+(status==="在读"?' is-reading':'')+'" data-paper="'+esc(x.id)+'">'
  + '<div class="doc-compact-main">'
  + '<div class="title" title="'+esc(x.title)+'">'+esc(x.title)+'</div>'
  + (hasTagsRow?'<div class="lit-card-tags-row">'
    + (pin?'<span class="lit-chip lit-chip-pin" title="已置顶文献">📌 置顶</span>':'')
    + (marksHtml?'<span class="lit-card-marks">'+marksHtml+'</span>':'')
    + '</div>':'')
  + '<div class="lit-card-progress-row">'
  + '<button type="button" class="lit-chip lit-chip-status is-'+(status==="在读"?"reading":status==="已读"?"done":"unread")+'" data-lit-status-toggle="'+esc(x.id)+'" title="'+esc(statusTitle)+'">'+(status==="在读"?"📖 正在阅读":status==="已读"?"✓ 已读":"○ 未读")+(prog?' · P.'+prog.last+'/'+prog.total:'')+'</button>'
  + (prog?'<span class="lit-progress" title="阅读进度 '+prog.pct+'%"><i style="width:'+prog.pct+'%"></i></span>':'')
  + '</div>'
  + (summ?'<div class="lit-card-excerpt" title="'+esc(summ)+'">'+esc(summ)+'</div>':'')
  + '<div class="lit-card-foot">'+(proj?'<span class="lit-card-project" title="'+esc(proj)+'">'+esc(proj)+'</span>':'')+(date?'<span class="lit-card-date" title="最近更新 '+esc(date)+'">'+esc(date)+'</span>':'')+'</div>'
  + '</div>'
  + '<div class="doc-mini-flags"><button type="button" class="lit-pin-btn'+(pin?' on':'')+'" data-lit-pin="'+esc(x.id)+'" title="'+(pin?'取消置顶':'置顶这篇文献')+'" aria-label="'+(pin?'取消置顶':'置顶')+'">'+(pin?'📌':'☆')+'</button></div>'
  + '</article>';
}
async function toggleLitPin(id){
 const x=S.items.find(v=>v.id===id);if(!x)return;
 const prev=litIsPinned(x),next=!prev;
 x.favorite=next;x.pinned=next; /* 先更新本地状态：快速连点时下一次仍按最新状态取反，loadList 返回后再校准 */
 try{
  await api("/api/literature/"+encodeURIComponent(id),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({favorite:next,pinned:next})});
  if(S.paper&&S.paper.id===id){S.paper.favorite=next;S.paper.pinned=next;}
  toast(next?'已置顶':'已取消置顶');await loadList();
 }catch(e){x.favorite=prev;x.pinned=prev;toast(e.message||String(e),true)}
}
async function cycleLitStatus(id){
 const x=S.items.find(v=>v.id===id);if(!x)return;
 const cur=litReadingStatus(x),next=cur==="未读"?"在读":cur==="在读"?"已读":"未读",old=x.reading_status;
 x.reading_status=next; /* 先更新本地状态：快速连点仍按 未读→在读→已读 循环 */
 try{
  const r=await api("/api/literature/"+encodeURIComponent(id),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reading_status:next})});
  if(S.paper&&S.paper.id===id){S.paper.reading_status=next;if(r&&r.status)S.paper.status=r.status;}
  toast(next==="在读"?"已标记为正在阅读":next==="已读"?"已标记为已读":"已标记为未读");await loadList();
 }catch(e){x.reading_status=old;toast(e.message||String(e),true)}
}
function syncQuickBar(all){
 const st=q("#lit-status")?.value||"",mk=q("#lit-mark")?.value||"";
 if(all){
  const counts={"未读":0,"在读":0,"已读":0};let pins=0;
  all.forEach(x=>{counts[litReadingStatus(x)]++;if(litIsPinned(x))pins++});
  qa("#lit-status option").forEach(o=>{if(o.value)o.textContent=o.value+" ("+(counts[o.value]||0)+")"});
  const cr=q("#lit-count-reading"),cp=q("#lit-count-pinned");
  if(cr)cr.textContent=String(counts["在读"]);if(cp)cp.textContent=String(pins);
 }
 qa("[data-lit-quick]").forEach(b=>{
  const k=b.dataset.litQuick;
  const on=k==="pinned"?S.pinnedOnly:k==="reading"?(!S.pinnedOnly&&st==="在读"):(!S.pinnedOnly&&!st&&!mk);
  b.classList.toggle("active",!!on);
 });
}
async function loadList(){
 const d=await api("/api/literature?page_size=200");
 const all=Array.isArray(d.items)?d.items:[];
 const c=q("#lit-mark"),old=c?c.value:"";
 if(c){c.innerHTML='<option value="">全部分类</option>'+(window.ERWMarkList?window.ERWMarkList():[]).map(k=>'<option value="'+esc(k.id)+'"'+(k.id===old?" selected":"")+">"+esc(k.icon)+" "+esc(k.label)+"</option>").join("");if(old&&c.value!==old)c.value="";}
 const qv=String(q("#lit-search")?.value||"").trim().toLowerCase();
 const st=String(q("#lit-status")?.value||""),mk=String(c?.value||"");
 const indexed=all.map((x,i)=>({x,i}));
 indexed.sort((a,b)=>(Number(litIsPinned(b.x))-Number(litIsPinned(a.x)))||((LIT_STATUS_RANK[litReadingStatus(a.x)]??1)-(LIT_STATUS_RANK[litReadingStatus(b.x)]??1))||(a.i-b.i));
 let rows=indexed.map(o=>o.x);
 if(qv)rows=rows.filter(x=>[x.title,x.authors,x.venue,x.excerpt,(x.tags||[]).join(" "),(x.projects||[]).join(" "),x.cite_key||""].join(" ").toLowerCase().includes(qv));
 if(st)rows=rows.filter(x=>litReadingStatus(x)===st);
 if(mk)rows=rows.filter(x=>(x.kind_marks||[]).includes(mk));
 if(S.pinnedOnly)rows=rows.filter(litIsPinned);
 S.items=rows;
 q("#lit-list").innerHTML=rows.length?rows.map(item).join(""):'<div class="lit-empty">'+(all.length?'没有符合当前筛选的文献<br>试试「全部」或切换筛选条件':'暂无文献<br>点击“上传 PDF”开始')+'</div>';
 syncQuickBar(all);
 qa("[data-paper]").forEach(e=>{e.onclick=()=>openPaper(e.dataset.paper)});
 qa("[data-lit-pin]").forEach(b=>{b.onclick=ev=>{ev.stopPropagation();toggleLitPin(b.dataset.litPin)}});
 qa("[data-lit-status-toggle]").forEach(b=>{b.onclick=ev=>{ev.stopPropagation();cycleLitStatus(b.dataset.litStatusToggle)}});
}
function shell(){
 q("#main").innerHTML='<div class="lit-shell"><aside class="card doc-list-panel lit-library"><div class="lit-library-head"><div><div class="card-kicker">LITERATURE LIBRARY</div><h3>文献库</h3></div><div class="lit-head-actions"><button class="ghost-btn" id="lit-back">← 返回文献列表</button><button class="primary-btn" id="lit-upload">＋ 上传 PDF</button></div></div><input id="lit-file" type="file" accept="application/pdf,.pdf" hidden><div class="doc-filter"><input class="search-input" id="lit-search" placeholder="搜索题名、作者、标签、分类…"><div class="lit-quick-filters" id="lit-quick-filters"><button type="button" data-lit-quick="all">全部</button><button type="button" data-lit-quick="reading">📖 在读 <b id="lit-count-reading">0</b></button><button type="button" data-lit-quick="pinned">📌 置顶 <b id="lit-count-pinned">0</b></button></div><div class="lit-filters"><select class="search-input" id="lit-status"><option value="">全部进度</option><option value="未读">未读</option><option value="在读">在读</option><option value="已读">已读</option></select><select class="search-input" id="lit-mark"><option value="">全部分类</option></select></div></div><div class="doc-list lit-list" id="lit-list"></div></aside><section class="card lit-reader"><div id="lit-reader-empty" class="lit-empty lit-reader-empty">选择一篇文献开始阅读</div><div id="lit-reader-live" hidden><div class="lit-toolbar"><div class="lit-toolbar-row"><button data-ann="highlight" disabled title="高亮选中文字（Alt+H）">高亮</button><button data-ann="underline" disabled title="下划线（Alt+U）">下划线</button><button data-ann="strikeout" disabled title="删除线（Alt+L）">删除线</button><button id="lit-copy" disabled title="复制选中文字（Ctrl+C）">复制</button><button id="lit-note-mark" title="给选中的文字/框选区域添加原文笔记（Alt+N）">✎ 笔记</button><span class="lit-sep"></span><button data-ai-act="translate" disabled title="翻译当前内容（多张截图会自动上下合成，Alt+T）">翻译</button><button data-ai-act="summarize" disabled title="总结当前内容（Alt+S）">总结</button><button data-ai-act="organize" disabled title="整理为知识笔记（Alt+O）">整理</button><button data-ai-act="polish" disabled title="润色当前内容（Alt+P）">润色</button><span class="lit-sep"></span><span id="lit-page-label">1 / 1</span><button id="lit-zoom-out" title="缩小（Ctrl+- / Ctrl+滚轮）">−</button><span id="lit-zoom-label" title="缩放比例 · Ctrl+滚轮 / Ctrl+- / Ctrl+= 缩放">115%</span><button id="lit-zoom-in" title="放大（Ctrl+= / Ctrl+滚轮）">＋</button></div><div class="lit-toolbar-row lit-toolbar-ai"><span class="lit-hint" id="lit-ai-source" title="当前 AI 工具作用的来源">未选内容</span><input id="lit-ai-instr" class="lit-toolbar-instr" placeholder="自定义指令，如：解释这段公式推导…" title="自定义指令；Ctrl+Enter 或点「运行」执行"><button id="lit-run-custom" title="运行自定义指令（Ctrl+Enter）">运行</button><span class="lit-sep"></span><button id="lit-undo" disabled title="撤销上一个标注（Ctrl+Z）">↶ 撤销</button><span class="lit-sep"></span><button id="lit-multi-shot" class="lit-btn-multi" title="多图截图：进入多段截图模式，连续框选/截取多块（可跨页、避开图片），最后合成翻译（Alt+M）">多图截图</button><button id="lit-inplace-translate" title="原位翻译：框选图片/图表区域，AI 识别并翻译图中文字，译文贴在原文对应位置，可随时关闭/显示（Alt+I）">原位翻译</button><button id="lit-shot-translate" class="lit-tool-primary" title="截取当前可见区域并分段并行翻译（Alt+X）">截图翻译</button><button id="lit-area-translate" title="在 PDF 上拖动框选区域（可跨页）并翻译（Alt+R）">框选翻译</button></div></div><div id="lit-shot-tray" class="lit-shot-tray" hidden></div><div id="lit-inplace-bar" class="lit-inplace-bar" hidden></div><div class="lit-canvas-scroll" id="lit-scroll"><div id="lit-pages" class="lit-pages"></div></div></div></section><aside class="card lit-side" id="lit-side"><div class="lit-empty">文献信息、批注和笔记将在这里显示</div></aside></div>';
 q("#lit-upload").onclick=()=>q("#lit-file").click();q("#lit-file").onchange=e=>upload(e.target.files?.[0]);
 q("#lit-back").onclick=()=>window.dispatchEvent(new Event("erw-lit-back")); /* v260929 · 返回文献列表：经事件通知 app.js 重新渲染列表页（hash 未变不触发路由） */
 let t;q("#lit-search").oninput=()=>{clearTimeout(t);t=setTimeout(loadList,160)};q("#lit-status").onchange=()=>{S.pinnedOnly=false;loadList()};q("#lit-mark").onchange=()=>{S.pinnedOnly=false;loadList()};
 qa("[data-lit-quick]").forEach(b=>b.onclick=()=>{const k=b.dataset.litQuick;
  if(k==="all"){q("#lit-search").value="";q("#lit-status").value="";q("#lit-mark").value="";S.pinnedOnly=false}
  else if(k==="reading"){S.pinnedOnly=false;q("#lit-status").value=q("#lit-status").value==="在读"?"":"在读"}
  else if(k==="pinned"){S.pinnedOnly=!S.pinnedOnly;if(S.pinnedOnly){q("#lit-status").value="";q("#lit-mark").value=""}}
  loadList();
 });
 qa("[data-ann]").forEach(b=>b.onclick=()=>commit(b.dataset.ann));
 qa("[data-ai-act]").forEach(b=>b.onclick=()=>topAiAction(b.dataset.aiAct));
 q("#lit-copy").onclick=copyPendingText;
 q("#lit-undo").onclick=undo;
 q("#lit-zoom-in").onclick=()=>zoom(.15);
 q("#lit-zoom-out").onclick=()=>zoom(-.15);
 const stb=q("#lit-shot-translate");if(stb)stb.onclick=shotTranslatePage;
 const atb=q("#lit-area-translate");if(atb)atb.onclick=()=>armArea("translate");
 const cpb=q("#lit-cap-page");if(cpb)cpb.onclick=captureCurrentPage;
 const acb=q("#lit-area-cap");if(acb)acb.onclick=()=>armArea("capture");
 const cin=q("#lit-ai-instr"),cbtn=q("#lit-run-custom");
 if(cin)cin.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing){e.preventDefault();runTopCustom()}});
 if(cbtn)cbtn.onclick=runTopCustom;
 const liveEl=q("#lit-reader-live");if(liveEl)liveEl.addEventListener("wheel",onReaderWheel,{passive:false}); /* v261218 · 恢复 Ctrl+滚轮缩放绑定（阅读区任意位置生效） */
 const clrBtn=q("#lit-clear-shot");if(clrBtn)clrBtn.onclick=clearShotsAndPending;
 const noteMarkBtn=q("#lit-note-mark");if(noteMarkBtn)noteMarkBtn.onclick=startNoteMark;
 const multiBtn=q("#lit-multi-shot");if(multiBtn)multiBtn.onclick=toggleMultiShot;
 const inplaceBtn=q("#lit-inplace-translate");if(inplaceBtn)inplaceBtn.onclick=startInplaceTranslation;
}
async function upload(file){if(!file)return;try{const r=await fetch("/api/literature/import",{method:"POST",headers:{"Content-Type":"application/pdf","X-Filename":encodeURIComponent(file.name)},body:file});const d=await r.json();if(!r.ok)throw new Error(d.message||"上传失败");await loadList();await openPaper(d.id)}catch(e){await window.ERWDialog.alert(e.message)}finally{q("#lit-file").value=""}}

async function openPaper(id){
 reset();
 const enc=encodeURIComponent(id);
 const [paper,annotations]=await Promise.all([
  api("/api/literature/"+enc),
  api("/api/literature/"+enc+"/annotations")
 ]);
 S.paper=paper;S.annotations=Array.isArray(annotations)?annotations:[];rebuildAnnotationIndex();
 q("#lit-reader-empty").hidden=true;q("#lit-reader-live").hidden=false;side();loadList().catch(()=>{}) /* v260929 · 列表刷新仅更新徽章，不阻塞 PDF 加载 */;
 try{await ensurePdfJs();S.pdf=await window.pdfjsLib.getDocument({url:"/api/literature/"+enc+"/pdf",rangeChunkSize:4*1024*1024,...(window.__pdfjsLocal?{cMapUrl:PDFJS_LOCAL.cmaps,cMapPacked:true,standardFontDataUrl:PDFJS_LOCAL.fonts}:{})}).promise;S.current=Math.max(1,Math.min(S.pdf.numPages,+S.paper.last_page||1));await build();requestAnimationFrame(()=>go(S.current,false))}
 catch(e){q("#lit-pages").innerHTML='<div class="lit-empty">PDF 渲染失败：'+esc(e.message)+"</div>"}
}
function releasePageCanvas(r){
 if(!r?.el)return;
 const cv=q("canvas",r.el);
 if(cv){cv.width=1;cv.height=1} /* 先主动释放 backing store，再移除 DOM，避免 GC 延迟占住几十 MB */
}
function reset(){
 S.generation++;S.observer?.disconnect();clearTimeout(S.trimTimer);
 S.pages.forEach(r=>releasePageCanvas(r));S.pages.clear();
 exitAreaOverlay();S.pending=null;S.undo=[];S.area=false;S.areaIntent="capture";S.locate=null;S.activeRecordId=null;S.noteActiveId=null;S.figureTarget=null;S.inplaceMode=false;S.pdf=null;S.selectedAnn=null;S.selectionOrigin=null;S.dragSel=null;S.areaResolver=null;
 S.annotations=[];S.annByPage.clear()
} /* v261009p · 切文献时主动释放 PDF canvas / 文本几何 */
function rebuildAnnotationIndex(){
 S.annByPage.clear();
 for(const a of S.annotations||[]){const p=+a.page||1;if(!S.annByPage.has(p))S.annByPage.set(p,[]);S.annByPage.get(p).push(a)}
}
function annotationsForPage(page){return S.annByPage.get(+page)||[]}
function annotationById(id){return (S.annotations||[]).find(a=>a.id===id)||null}
function upsertAnnotation(a){
 const i=S.annotations.findIndex(x=>x.id===a.id);
 if(i>=0)S.annotations[i]=a;else S.annotations.push(a);
 rebuildAnnotationIndex(); /* 批注通常很少；写入时一次重建，换取渲染页 O(1) 读取 */
 const r=S.pages.get(+a.page);if(r)r.annotations=annotationsForPage(a.page);
}
function removeAnnotationLocal(id,page){
 S.annotations=S.annotations.filter(a=>a.id!==id);rebuildAnnotationIndex();
 const r=S.pages.get(+page);if(r)r.annotations=annotationsForPage(page);
}
function unloadPage(n){
 const r=S.pages.get(+n);if(!r||!r.rendered||r.rendering)return;
 if(S.pending?.page===+n||S.selectedAnn?.page===+n)return; /* 正在编辑/选择的页不回收 */
 releasePageCanvas(r);
 r.el.innerHTML='<div class="lit-page-placeholder">第 '+n+" 页</div>";
 r.rendered=false;r.textItems=null;r.annotations=annotationsForPage(n);
}
function trimRenderedPages(center=S.current){
 if(!S.pdf)return;
 const lo=Math.max(1,+center-PDF_RENDER_RADIUS),hi=Math.min(S.pdf.numPages,+center+PDF_RENDER_RADIUS);
 S.pages.forEach((r,n)=>{if(n<lo||n>hi)unloadPage(n)});
}
function scheduleTrim(center=S.current){
 clearTimeout(S.trimTimer);
 S.trimTimer=setTimeout(()=>trimRenderedPages(center),120);
}
async function build(){
 exitAreaOverlay();S.area=false;S.locate=null;
 const host=q("#lit-pages");host.innerHTML="";S.pages.clear();const gen=S.generation;
 /* v261009p · 旧实现为拿页面尺寸在打开 PDF 时串行 getPage(1..N)，长论文首屏会被 N 次异步解析阻塞。
    学术论文绝大多数页面同尺寸：只取第 1 页作为占位尺寸，真正进入视口时再按实际页面尺寸修正。 */
 const first=await S.pdf.getPage(1);if(gen!==S.generation)return;
 const baseVp=first.getViewport({scale:S.scale});
 const frag=document.createDocumentFragment();
 for(let n=1;n<=S.pdf.numPages;n++){
  const el=document.createElement("div");el.className="lit-page-shell";el.dataset.page=n;
  el.style.width=baseVp.width+"px";el.style.height=baseVp.height+"px";
  el.innerHTML='<div class="lit-page-placeholder">第 '+n+" 页</div>";
  frag.appendChild(el);S.pages.set(n,{el,rendered:false,rendering:false,annotations:annotationsForPage(n)});
 }
 host.appendChild(frag);
 S.observer=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting)renderPage(+e.target.dataset.page)}),{root:q("#lit-scroll"),rootMargin:"700px 0px",threshold:.01});
 S.pages.forEach(r=>S.observer.observe(r.el));q("#lit-scroll").onscroll=throttle(track,80);toolbar();
}
async function renderPage(n){
 const r=S.pages.get(n);if(!r||r.rendered||r.rendering||!S.pdf)return;r.rendering=true;const gen=S.generation;
 try{
  const p=await S.pdf.getPage(n),vp=p.getViewport({scale:S.scale}),dpr=Math.min(window.devicePixelRatio||1,PDF_DPR_CAP);if(gen!==S.generation)return;
  r.el.style.width=vp.width+"px";r.el.style.height=vp.height+"px";r.el.innerHTML='<div class="lit-page" data-page="'+n+'" style="width:'+vp.width+'px;height:'+vp.height+'px"><canvas></canvas><svg class="lit-annotation-layer" viewBox="0 0 1 1" preserveAspectRatio="none"></svg><div class="lit-selection-layer"></div><div class="lit-interaction-layer" title="拖动选择文字"></div><div class="lit-record-layer"></div><div class="lit-inplace-layer"></div></div>';
  const cv=q("canvas",r.el),ctx=cv.getContext("2d");cv.width=Math.floor(vp.width*dpr);cv.height=Math.floor(vp.height*dpr);cv.style.width=vp.width+"px";cv.style.height=vp.height+"px";
  await p.render({canvasContext:ctx,viewport:vp,transform:dpr===1?null:[dpr,0,0,dpr,0,0]}).promise;if(gen!==S.generation)return;
  const text=await p.getTextContent();
  r.textItems=buildPdfTextGeometry(text,vp);
  r.annotations=annotationsForPage(n);r.rendered=true;
  try{p.cleanup()}catch{} /* 释放 PDF.js 当前页 operator/display 资源；需要时可再次惰性渲染 */
  const pageEl=q(".lit-page",r.el),hit=q(".lit-interaction-layer",r.el);
  hit.onmousedown=e=>beginPdfGeometrySelection(n,e);
  hit.onclick=e=>handlePageAnnotationClick(n,e);
  paint(n);scheduleTrim(S.current);paintPending();
 }catch(e){r.el.innerHTML='<div class="lit-page-error">第 '+n+" 页渲染失败："+esc(e.message)+"</div>"}finally{r.rendering=false}
}

function buildPdfTextGeometry(text,viewport){
 const out=[];
 for(const it of text.items||[]){
  const str=String(it.str||"");if(!str.trim())continue;
  const tx=window.pdfjsLib.Util.transform(viewport.transform,it.transform);
  const h=Math.max(1,Math.hypot(tx[2],tx[3]));
  const w=Math.max(1,Math.abs((it.width||0)*viewport.scale));
  const x=tx[4],y=tx[5]-h;
  out.push({
   text:str,
   x1:clamp(x/viewport.width), y1:clamp(y/viewport.height),
   x2:clamp((x+w)/viewport.width), y2:clamp((y+h)/viewport.height),
   cx:clamp((x+w*.5)/viewport.width), cy:clamp((y+h*.5)/viewport.height),
   h:h/viewport.height
  });
 }
 return out;
}
function geometryHasTwoColumns(items){
 if(!items?.length)return false;
 let left=0,right=0,center=0;
 for(const it of items){
  if(it.x2-it.x1>.55){center++;continue}
  if(it.cx<.46)left++;else if(it.cx>.54)right++;else center++;
 }
 return left>10&&right>10&&center<Math.max(12,(left+right)*.22);
}
function geometryRows(items,side){
 let list=(items||[]).filter(it=>side==="left"?it.cx<.5:side==="right"?it.cx>.5:true)
   .slice().sort((a,b)=>a.cy-b.cy||a.x1-b.x1);
 const rows=[];
 for(const it of list){
  let row=rows[rows.length-1];
  if(!row||Math.abs(it.cy-row.cy)>Math.max(it.h,row.h)*.58){
   row={items:[],cy:it.cy,h:it.h};rows.push(row);
  }
  row.items.push(it);
  row.cy=row.items.reduce((s,v)=>s+v.cy,0)/row.items.length;
  row.h=Math.max(...row.items.map(v=>v.h));
 }
 rows.forEach(row=>row.items.sort((a,b)=>a.x1-b.x1));
 return rows;
}
function nearestGeometryRow(rows,y){
 let best=-1,d=Infinity;
 rows.forEach((r,i)=>{const z=Math.abs(r.cy-y);if(z<d){d=z;best=i}});
 return best;
}
function charOffsetForX(it,x){
 const len=Math.max(1,it.text.length);
 const t=clamp((x-it.x1)/Math.max(.00001,it.x2-it.x1));
 return Math.max(0,Math.min(len,Math.round(t*len)));
}
function buildSelectionFromPdfGeometry(n,start,end){
 const rec=S.pages.get(n);if(!rec?.textItems?.length)return null;
 const two=geometryHasTwoColumns(rec.textItems);
 const side=two?(start.x<.5?"left":"right"):null;
 const rows=geometryRows(rec.textItems,side);if(!rows.length)return null;
 let sr=nearestGeometryRow(rows,start.y),er=nearestGeometryRow(rows,end.y);
 if(sr<0||er<0)return null;
 const forward=sr<er||(sr===er&&end.x>=start.x);
 const first=forward?sr:er,last=forward?er:sr;
 const firstX=forward?start.x:end.x,lastX=forward?end.x:start.x;
 const rects=[],lines=[];
 for(let ri=first;ri<=last;ri++){
  const row=rows[ri],rowLeft=Math.min(...row.items.map(it=>it.x1)),rowRight=Math.max(...row.items.map(it=>it.x2));
  let minX=rowLeft,maxX=rowRight;
  if(first===last){minX=Math.min(start.x,end.x);maxX=Math.max(start.x,end.x);}
  else{if(ri===first)minX=firstX;if(ri===last)maxX=lastX;}
  if(maxX<minX){const t=minX;minX=maxX;maxX=t}
  const parts=[];
  for(const it of row.items){
   if(it.x2<=minX||it.x1>=maxX)continue;
   let from=0,to=it.text.length;
   if(minX>it.x1&&minX<it.x2)from=charOffsetForX(it,minX);
   if(maxX>it.x1&&maxX<it.x2)to=charOffsetForX(it,maxX);
   if(to<from){const t=from;from=to;to=t}
   if(to<=from)continue;
   const len=Math.max(1,it.text.length),w=it.x2-it.x1;
   const x1=it.x1+w*(from/len),x2=it.x1+w*(to/len);
   const hh=it.y2-it.y1;
   rects.push([x1,it.y1+hh*.10,x2,it.y2-hh*.08]);
   parts.push(it.text.slice(from,to));
  }
  if(parts.length)lines.push(parts.join("").trimEnd());
 }
 const merged=mergeGeometryRects(rects);
 if(!merged.length)return null;
 return {page:n,rects:merged,text:lines.join("\n").trim(),kind:"text"};
}
function mergeGeometryRects(rects){
 const list=rects.filter(r=>r[2]-r[0]>.0003&&r[3]-r[1]>.0003)
  .sort((a,b)=>(((a[1]+a[3])/2)-((b[1]+b[3])/2))||a[0]-b[0]);
 const out=[];
 for(const r of list){
  const last=out[out.length-1];
  if(last){
   const h=Math.max(r[3]-r[1],last[3]-last[1]);
   const same=Math.abs((r[1]+r[3]-last[1]-last[3])/2)<=h*.5;
   const gap=r[0]-last[2];
   if(same&&gap>=-.003&&gap<=.012){
    last[0]=Math.min(last[0],r[0]);last[1]=Math.min(last[1],r[1]);
    last[2]=Math.max(last[2],r[2]);last[3]=Math.max(last[3],r[3]);continue;
   }
  }
  out.push([...r]);
 }
 return out;
}
function eventPointInPage(page,e){
 const pr=page.getBoundingClientRect();
 return {x:clamp((e.clientX-pr.left)/pr.width),y:clamp((e.clientY-pr.top)/pr.height)};
}
function beginPdfGeometrySelection(n,e){
 if(S.area||e.button!==0)return;
 const rec=S.pages.get(n),page=q(".lit-page",rec.el);if(!page||!rec.textItems?.length)return;
 e.preventDefault();e.stopPropagation();
 const hadMark=!!(S.pending||S.locate||S.activeRecordId);
 S.locate=null;S.activeRecordId=null;
 if(S.pending)S.pending=null;
 if(hadMark){paintPending();toolbar()}
 const start=eventPointInPage(page,e);
 S.dragSel={page:n,start,last:start,moved:false};
 const move=ev=>{
  if(!S.dragSel||S.dragSel.page!==n)return;
  const last=eventPointInPage(page,ev);S.dragSel.last=last;
  if(!S.dragSel.moved&&Math.hypot((last.x-start.x)*page.clientWidth,(last.y-start.y)*page.clientHeight)>3)S.dragSel.moved=true;
  if(!S.dragSel.moved)return;
  const next=buildSelectionFromPdfGeometry(n,start,last);
  if(next){S.pending=next;paintPending();toolbar();document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"text",page:n,length:String(next.text||"").length}}))}
 };
 const up=ev=>{
  document.removeEventListener("mousemove",move,true);document.removeEventListener("mouseup",up,true);
  const drag=S.dragSel;S.dragSel=null;if(!drag?.moved)return;
  const last=eventPointInPage(page,ev),next=buildSelectionFromPdfGeometry(n,start,last);
  if(next)S.pending=next;paintPending();toolbar();
  document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:S.pending?.kind||"",page:n,length:String(S.pending?.text||"").length}}));
 };
 document.addEventListener("mousemove",move,true);
 document.addEventListener("mouseup",up,true);
}
function areaParts(pending){
 if(!pending)return [];
 if(Array.isArray(pending.parts)&&pending.parts.length)return pending.parts.map(function(p){return {page:+p.page,rects:p.rects||[]}});
 if(pending.page)return [{page:+pending.page,rects:pending.rects||[]}];
 return [];
}
function isFullPageRect(a){return !!(a&&(a[2]-a[0])>=0.999&&(a[3]-a[1])>=0.999)}
function recordPartsOf(rec){
 if(Array.isArray(rec.parts)&&rec.parts.length)return rec.parts.map(function(p){return {page:+p.page,rects:p.rects||[]}});
 if(rec.page)return [{page:+rec.page,rects:rec.rects||[]}];
 return [];
}
function paperRecordsLocal(){
 try{
  if(!S.paper||!S.paper.id)return [];
  const st=JSON.parse(localStorage.getItem("erw.lit.translations.v1")||"{}");
  const list=((st.papers||{})[String(S.paper.id)]||[]).slice();
  list.sort(function(a,b){return ((a.page||1)-(b.page||1))||((a.ts||0)-(b.ts||0))});
  return list;
 }catch(e){return []}
}
function drawRecordMarkers(){
 const recs=paperRecordsLocal();
 recs.forEach(function(rec,idx){
  const parts=recordPartsOf(rec);if(!parts.length)return;
  const active=S.activeRecordId===rec.id;
  const hasNote=!!(rec.userNote&&String(rec.userNote).trim());
  const notePreview=hasNote?String(rec.userNote).replace(/\s+/g,' ').trim().slice(0,80):'';
  if(!active){ /* 默认只显示小彩色圆点：蓝点=已翻译记录 / 绿点=已记录我的笔记，不铺大选框 */
   const dottedPages={};
   parts.forEach(function(part){
    if(dottedPages[part.page])return;dottedPages[part.page]=1;
    const r=S.pages.get(+part.page);if(!r?.rendered)return;
    const layer=q(".lit-record-layer",r.el);if(!layer)return;
    const dot=document.createElement("button");
    dot.type="button";dot.className="lit-record-dot"+(hasNote?" has-note":"");
    dot.dataset.recordId=rec.id;
    dot.title="此处已有译文记录 #"+(idx+1)+"（"+((rec.tags||[]).join(" · ") || "译文")+"）"+(hasNote?" · 已记录我的笔记":" · 已翻译")+" · 点击查看";
    dot.setAttribute("aria-label",dot.title);
    const a=(part.rects||[]).find(function(x){return !isFullPageRect(x)});
    if(a){dot.style.left=(a[0]*100)+"%";dot.style.top=(a[1]*100)+"%";}
    else{dot.style.right="8px";dot.style.top="8px";dot.style.left="auto";dot.style.transform="none";}
    layer.appendChild(dot);
   });
   return;
  }
  const pinnedPages={};
  parts.forEach(function(part){
   const r=S.pages.get(+part.page);if(!r?.rendered)return;
   const layer=q(".lit-record-layer",r.el);if(!layer)return;
   const rects=part.rects||[];
   rects.forEach(function(a){
    if(isFullPageRect(a))return;
    const d=document.createElement("div");
    d.className="lit-record-rect"+(active?" is-active":"")+(hasNote?" has-note":"");
    d.dataset.recordId=rec.id;
    d.title="译文记录 #"+(idx+1)+"（"+((rec.tags||[]).join(" · "))+"）"+(hasNote?" · ✎ 有笔记：":" · 点击查看");
    d.style.left=a[0]*100+"%";d.style.top=a[1]*100+"%";d.style.width=(a[2]-a[0])*100+"%";d.style.height=(a[3]-a[1])*100+"%";
    layer.appendChild(d);
   });
   if(pinnedPages[part.page])return;
   pinnedPages[part.page]=1;
   const btn=document.createElement("button");
   btn.type="button";btn.className="lit-record-pin"+(active?" is-active":"")+(hasNote?" has-note":"");
   btn.dataset.recordId=rec.id;btn.textContent=hasNote?("✎"+(idx+1)):String(idx+1);
   btn.title="译文记录 #"+(idx+1)+" · "+((rec.tags||[]).join(" · "))+(hasNote?(" · 我的笔记："+notePreview):"")+" · 点击在「对照」中查看";
   const a=rects.find(function(x){return !isFullPageRect(x)});
   if(a){btn.style.left=(a[0]*100)+"%";btn.style.top=(a[1]*100)+"%";}
   else{btn.style.right="6px";btn.style.top="6px";btn.style.left="auto";btn.style.transform="none";}
   layer.appendChild(btn);
  });
 });
}
function paintPending(){
 qa(".lit-selection-layer,.lit-record-layer,.lit-inplace-layer").forEach(x=>x.innerHTML="");
 const draw=(obj,cls)=>{
  areaParts(obj).forEach(part=>{
   const r=S.pages.get(+part.page);if(!r?.rendered)return;
   const l=q(".lit-selection-layer",r.el);if(!l)return;
   (part.rects||[]).forEach(a=>{if(isFullPageRect(a))return;const d=document.createElement("div");d.className=cls;d.style.left=a[0]*100+"%";d.style.top=a[1]*100+"%";d.style.width=(a[2]-a[0])*100+"%";d.style.height=(a[3]-a[1])*100+"%";l.appendChild(d)});
  });
 };
 if(S.pending)draw(S.pending,"lit-pending-selection");
 if(S.locate)draw({parts:S.locate.parts||[{page:S.locate.page,rects:S.locate.rects||[]}]},"lit-locate-selection");
 drawRecordMarkers();
 drawNoteMarks();
 paintInplace();
}
/* v261218 · 原文笔记：直接在 PDF 上创建/查看/编辑文字笔记（后端批注 type=note，持久化到文献批注） */
function drawNoteMarks(){
 S.pages.forEach(function(r,page){
  if(!r?.rendered)return;
  const layer=q(".lit-record-layer",r.el);if(!layer)return;
  (r.annotations||[]).filter(function(a){return a.type==="note"}).forEach(function(a){
   const rects=a.rects||[];
   const noteActive=S.noteActiveId===a.id;
   if(noteActive){
    rects.forEach(function(x){
     if(isFullPageRect(x))return;
     const d=document.createElement("div");
     d.className="lit-note-rect is-active";d.dataset.noteAnnId=a.id;
     d.title="原文笔记 P."+page+(a.no?" #"+a.no:"")+(a.comment?("："+String(a.comment).slice(0,80)):"（空，点击撰写）");
     d.style.left=x[0]*100+"%";d.style.top=x[1]*100+"%";d.style.width=(x[2]-x[0])*100+"%";d.style.height=(x[3]-x[1])*100+"%";
     layer.appendChild(d);
    });
   }
   const first=rects.find(function(x){return !isFullPageRect(x)})||rects[0];
   const btn=document.createElement("button");
   btn.type="button";btn.className="lit-note-pin"+(noteActive?" is-active":"");btn.dataset.noteAnnId=a.id;btn.textContent="✎";
   btn.title="原文笔记 P."+page+(a.no?" #"+a.no:"")+(a.comment?("："+String(a.comment).slice(0,80)):"（空，点击撰写）");
   if(first){btn.style.left=first[0]*100+"%";btn.style.top=first[1]*100+"%";}
   else{btn.style.right="6px";btn.style.top="32px";btn.style.left="auto";btn.style.transform="none";}
   layer.appendChild(btn);
  });
 });
}
let notePopState={id:null,timer:null};
function closeNotePopover(saveFirst){
 const el=q("#lit-note-pop");
 const had=!!(el||notePopState.id||S.noteActiveId);
 if(el){ if(saveFirst){const ta=q("#lit-note-pop-text");if(ta&&notePopState.id)saveNoteComment(notePopState.id,ta.value);} el.remove(); }
 document.removeEventListener("mousedown",notePopOutside,true);
 clearTimeout(notePopState.timer);notePopState={id:null,timer:null};
 if(had){S.noteActiveId=null;paintPending();}
}
function notePopOutside(ev){
 const el=q("#lit-note-pop");if(!el)return;
 if(el.contains(ev.target))return;
 if(ev.target&&ev.target.closest&&ev.target.closest(".lit-note-pin,.lit-note-rect"))return;
 closeNotePopover(true);
}
async function saveNoteComment(annId,val){
 const cur=annotationById(annId);if(!cur)return null;
 if(String(cur.comment||"")===String(val||""))return cur;
 try{
  const saved=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...cur,comment:String(val||"")})});
  upsertAnnotation(saved);paint(saved.page);paintPending();annList();
  document.dispatchEvent(new CustomEvent("erw-lit-note-changed"));
  return saved;
 }catch(e){toast(e.message||String(e),true);return null}
}
function noteFigures(a){const out=[];(Array.isArray(a&&a.points)?a.points:[]).forEach(function(p){if(p&&p.figure&&p.figure.page)out.push(p.figure)});return out;}
function figurePreviewUrl(f){return f&&f.preview_path?"/workspace-file/"+String(f.preview_path).split("/").map(encodeURIComponent).join("/"):"";}
function noteFiguresHtml(a){
 return noteFigures(a).map(function(f){
  const src=figurePreviewUrl(f);if(!src)return "";
  return '<span class="lit-fig-chip" data-note-fig-id="'+esc(f.id||"")+'"><img src="'+esc(src)+'" alt="关联图位"><span class="lit-fig-label">P.'+f.page+'</span><button type="button" data-fig-locate="'+esc(f.id||"")+'" title="定位到原文图片位置">定位</button><button type="button" class="danger" data-fig-remove="'+esc(f.id||"")+'" title="取消关联这张图片">×</button></span>';
 }).join("");
}
function rectOverlapRatio(target,ovr){
 if(!target||!ovr)return 0;
 const ix=Math.max(0,Math.min(target[2],ovr[2])-Math.max(target[0],ovr[0]));
 const iy=Math.max(0,Math.min(target[3],ovr[3])-Math.max(target[1],ovr[1]));
 const area=Math.max(1e-6,(ovr[2]-ovr[0])*(ovr[3]-ovr[1]));
 return ix>0&&iy>0?(ix*iy)/area:0;
}
function inplaceOverlayExistsFor(page,rects){
 if(!S.paper||!S.paper.id)return false;
 const target=unionInplaceRects(rects||[]);if(!target)return false;
 return paperInplace().some(function(ov){
  if(+ov.page!==(+page||1))return false;
  return rectOverlapRatio(target,unionInplaceRects(ov.rects||[]))>=0.5;
 });
}
function revealInplaceForFigure(fig){
 if(!fig||!fig.page||!S.paper||!S.paper.id)return;
 const target=unionInplaceRects(fig.rects||[]);if(!target)return;
 const st=readInplaceStore(),pid=String(S.paper.id),list=st.papers[pid]||[];let changed=false;
 list.forEach(function(ov){
  if(+ov.page!==(+fig.page)||ov.visible!==false)return;
  if(rectOverlapRatio(target,unionInplaceRects(ov.rects||[]))>=0.5){ov.visible=true;changed=true;}
 });
 if(changed)writeInplaceStore(st);
}
function autoTranslateFigure(pending){
 if(!pending||!pending.rects||!pending.rects.length)return;
 const page=+pending.page||1,rects=pending.rects.map(function(r){return r.slice()});
 if(inplaceOverlayExistsFor(page,rects)){toast("该图位区域已有原位译文，定位时可直接查看");return;}
 const vis=window.ERWVisionEnabled?window.ERWVisionEnabled():false;
 if(!vis){toast("图位已关联；多模态未开启，未自动原位翻译",true);return;}
 toast("图位已关联，正在自动原位翻译该图片区域…");
 createInplaceTranslation({page:page,rects:rects,text:"",kind:"area"});
}
function locateFigure(fig){
 if(!fig||!fig.page)return;
 revealInplaceForFigure(fig);
 const rects=(fig.rects||[]).slice();
 locateSource({id:fig.id||("fig-"+Date.now()),kind:"figure",page:+fig.page,pages:[+fig.page],rects:rects,parts:[{page:+fig.page,rects:rects}]});
}
function startFigureLink(target){
 if(!S.pdf||!S.paper||!target||!target.id)return;
 S.figureTarget={kind:target.kind,id:String(target.id),paperId:S.paper.id};
 armArea("figure");
}
async function createFigureLink(pending){
 const target=S.figureTarget;S.figureTarget=null;
 if(!target||!target.id){toast("没有指定要关联的笔记",true);return;}
 if(!pending||pending.multi){toast("跨页框选不支持关联图片，请框选单页图片区域",true);return;}
 try{
  let previewPath="";
  const data=areaPreviewDataUrl(pending);
  if(data){
   const r=await api("/api/literature/note-image",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({paper_id:S.paper.id,data_url:data})});
   if(r&&r.path)previewPath=r.path;
  }
  const fig={id:"fig-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,6),page:+pending.page||1,rects:pending.rects||[],preview_path:previewPath,ts:Date.now()};
  if(target.kind==="note"){
   const a=annotationById(target.id);if(!a){toast("原文笔记不存在",true);return;}
   const points=(Array.isArray(a.points)?a.points:[]).slice();points.push({figure:fig});
   const saved=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...a,points})});
   upsertAnnotation(saved);paint(saved.page);paintPending();annList();
   document.dispatchEvent(new CustomEvent("erw-lit-note-changed"));
   openNotePopover(target.id,false);
   toast("已为原文笔记关联图片位置 P."+fig.page);
  }else if(target.kind==="record"){
   document.dispatchEvent(new CustomEvent("erw-lit-figure-add",{detail:{recordId:target.id,figure:fig}}));
   toast("已为这条笔记关联图片位置 P."+fig.page);
  }
  autoTranslateFigure(pending);
 }catch(e){toast("关联图片失败："+String(e&&e.message||e),true)}
}
document.addEventListener("erw-lit-start-figure",function(ev){const d=ev.detail||{};if(d.kind&&d.id)startFigureLink({kind:d.kind,id:d.id});});
function openNotePopover(annId,focusText){
 const a=annotationById(annId);if(!a)return;
 if(notePopState.id&&notePopState.id!==annId)closeNotePopover(true);
 let el=q("#lit-note-pop");if(el)el.remove();
 clearTimeout(notePopState.timer);
 el=document.createElement("div");el.className="lit-note-pop";el.id="lit-note-pop";
 el.innerHTML='<div class="lit-note-pop-head"><strong>✎ 原文笔记 · P.'+a.page+(a.no?' · #'+a.no:'')+'</strong><button type="button" id="lit-note-pop-close" title="关闭并保存">×</button></div>'
  +'<div class="lit-note-pop-src">'+annotationExcerpt(a,true)+'</div>'
  +'<textarea id="lit-note-pop-text" rows="5" placeholder="写下你的笔记、理解或疑问…（自动保存，点击原文上的 ✎ 可随时查看）">'+esc(a.comment||'')+'</textarea>'
  +'<div class="lit-note-figures" id="lit-note-figures">'+(noteFiguresHtml(a)||'<span class="lit-note-fig-empty">还没有关联图片位置；可框选原文中的图片/图表与这条笔记关联</span>')+'</div>'
  +'<div class="lit-note-pop-foot"><span class="lit-note-pop-state" id="lit-note-pop-state">'+(a.comment?'已保存':'自动保存')+'</span><button type="button" class="ghost-btn" id="lit-note-fig-add" title="在原文 PDF 上框选与这条笔记相关的图片/图表位置">＋关联图片位置</button><button type="button" class="ghost-btn danger" id="lit-note-pop-del">删除标记</button><button type="button" class="primary-btn" id="lit-note-pop-save">保存笔记</button></div>';
 document.body.appendChild(el);
 notePopState.id=annId;S.noteActiveId=annId;paintPending(); /* 打开笔记时显示对应原文选区描边 */
 try{
  const r=S.pages.get(+a.page),shell=r?.el,rect=(a.rects||[]).find(function(x){return !isFullPageRect(x)});
  const pr=shell?shell.getBoundingClientRect():null;let x=innerWidth-340,y=120;
  if(pr&&rect){x=pr.left+rect[2]*pr.width+10;y=pr.top+rect[1]*pr.height;}
  const w=el.offsetWidth||320,h=el.offsetHeight||260;
  x=Math.max(10,Math.min(innerWidth-w-10,x));y=Math.max(10,Math.min(innerHeight-h-10,y));
  el.style.left=Math.round(x)+"px";el.style.top=Math.round(y)+"px";
 }catch(e){el.style.right="16px";el.style.top="100px";}
 const ta=q("#lit-note-pop-text"),st=q("#lit-note-pop-state");
 let dirty=false;
 const setState=function(t){if(document.body.contains(el)&&st)st.textContent=t;};
 const flush=async function(){
  clearTimeout(notePopState.timer);notePopState.timer=null;
  if(!dirty)return;
  dirty=false;setState("保存中…");
  const val=ta?ta.value:"";
  const saved=await saveNoteComment(annId,val);
  if(saved){setState("已保存 "+new Date().toLocaleTimeString().slice(0,5));}
  else{dirty=true;setState("保存失败");}
 };
 if(ta){
  ta.addEventListener("input",()=>{dirty=true;setState("保存中…");clearTimeout(notePopState.timer);notePopState.timer=setTimeout(flush,700);});
  ta.addEventListener("blur",()=>{if(dirty)flush();});
  if(focusText){setTimeout(()=>{try{ta.focus();ta.selectionStart=ta.value.length;ta.selectionEnd=ta.value.length;}catch(e){}},50);}
 }
 const saveBtn=q("#lit-note-pop-save");if(saveBtn)saveBtn.onclick=async function(){ if(ta){dirty=String(a.comment||"")!==String(ta.value||"");} await flush(); if(!dirty)setState("已保存 "+new Date().toLocaleTimeString().slice(0,5)); };
 const closeBtn=q("#lit-note-pop-close");if(closeBtn)closeBtn.onclick=function(){closeNotePopover(true)};
 const delBtn=q("#lit-note-pop-del");if(delBtn)delBtn.onclick=async function(){
  const cur=annotationById(annId);if(!cur)return;
  try{
   await api("/api/literature/"+S.paper.id+"/annotations/"+annId,{method:"DELETE"});
   removeAnnotationLocal(annId,cur.page);paint(cur.page);paintPending();annList();
   closeNotePopover(false);toast("已删除原文笔记");
   document.dispatchEvent(new CustomEvent("erw-lit-note-changed"));
  }catch(e){toast(e.message||String(e),true)}
 };
 const figAdd=q("#lit-note-fig-add");if(figAdd)figAdd.onclick=function(){closeNotePopover(true);startFigureLink({kind:"note",id:annId});};
 qa("[data-fig-locate]",el).forEach(function(b){b.onclick=function(){const cur=annotationById(annId);const fig=noteFigures(cur).find(function(x){return x.id===b.dataset.figLocate});if(fig){closeNotePopover(true);locateFigure(fig);}};});
 qa("[data-fig-remove]",el).forEach(function(b){b.onclick=async function(){
  const cur=annotationById(annId);if(!cur)return;
  const points=(Array.isArray(cur.points)?cur.points:[]).filter(function(p){return !(p&&p.figure&&p.figure.id===b.dataset.figRemove)});
  try{
   const saved=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...cur,points})});
   upsertAnnotation(saved);paint(saved.page);paintPending();annList();
   closeNotePopover(false);openNotePopover(annId,false);
   document.dispatchEvent(new CustomEvent("erw-lit-note-changed"));
  }catch(e){toast(e.message||String(e),true)}
 };});
 setTimeout(()=>document.addEventListener("mousedown",notePopOutside,true),0);
}
async function createNoteAnnotation(pending){
 if(!pending||pending.multi){toast("跨页框选仅用于 AI 翻译，请框选单页区域来添加笔记",true);return}
 if(!S.paper||!S.pdf)return;
 const payload={page:+pending.page||1,type:"note",rects:pending.rects||[],text:pending.text||"",comment:"",selection_kind:pending.kind||"text"};
 if(pending.kind==="area")payload.preview_data_url=areaPreviewDataUrl(pending);
 try{
  const row=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
  S.undo.push({id:row.id,page:row.page});upsertAnnotation(row);
  S.pending=null;S.locate=null;S.activeRecordId=null;
  paintPending();paint(row.page);toolbar();annList();
  document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:row.page,length:0}}));
  openNotePopover(row.id,true);
  document.dispatchEvent(new CustomEvent("erw-lit-note-changed"));
 }catch(e){toast(e.message||String(e),true)}
}
function startNoteMark(){
 if(!S.paper||!S.pdf)return;
 if(S.area&&S.areaIntent==="note"){S.area=false;exitAreaOverlay();paintPending();toolbar();return}
 if(S.pending){createNoteAnnotation(S.pending);return}
 armArea("note");
}
/* v261218 · 记录圆点/编号用 pointerdown 直接触发：圆点会随页面重绘被重建，等 click 可能丢失（表现为点小球没反应） */
document.addEventListener("pointerdown",function(ev){
 if(ev.button!==0&&ev.pointerType==="mouse")return;
 const el=ev.target&&ev.target.closest?ev.target.closest(".lit-record-dot,.lit-record-pin"):null;
 let id=el?el.dataset.recordId:"";
 if(!id){ /* 圆点很小：点击其周围 10px 内的空白也视为点中小球（落在其他可交互元素上时不接管） */
  const hitOther=ev.target&&ev.target.closest?ev.target.closest("button,input,textarea,select,a,.lit-record-rect,.lit-inplace-block,.lit-note-pin,.lit-note-rect,[data-inplace-toggle],[data-inplace-delete]"):null;
  if(hitOther)return;
  let best=null,bestDist=10;
  qa(".lit-record-dot,.lit-record-pin").forEach(function(dot){
   const r=dot.getBoundingClientRect();
   const dx=Math.max(r.left-ev.clientX,0,ev.clientX-r.right),dy=Math.max(r.top-ev.clientY,0,ev.clientY-r.bottom);
   const dist=Math.hypot(dx,dy);
   if(dist<bestDist){bestDist=dist;best=dot;}
  });
  if(best)id=best.dataset.recordId||"";
 }
 if(!id)return;
 ev.preventDefault();ev.stopPropagation();
 document.dispatchEvent(new CustomEvent("erw-lit-open-record",{detail:{id:id}}));
},true);
document.addEventListener("click",function(ev){
 const ipDel=ev.target&&ev.target.closest?ev.target.closest("[data-inplace-delete]"):null;
 if(ipDel){ev.preventDefault();ev.stopPropagation();deleteInplace(ipDel.dataset.inplaceDelete);return;}
 const ipRep=ev.target&&ev.target.closest?ev.target.closest("[data-inplace-repair]"):null;
 if(ipRep){ev.preventDefault();ev.stopPropagation();repairInplace(ipRep.dataset.inplaceRepair);return;}
 const ipEl=ev.target&&ev.target.closest?ev.target.closest("[data-inplace-toggle]"):null;
 if(ipEl){ev.preventDefault();ev.stopPropagation();toggleInplace(ipEl.dataset.inplaceToggle);return;}
 const noteEl=ev.target&&ev.target.closest?ev.target.closest(".lit-note-pin,.lit-note-rect"):null;
 if(noteEl){ev.preventDefault();ev.stopPropagation();const id=noteEl.dataset.noteAnnId;if(id)openNotePopover(id,true);return;}
 const el=ev.target&&ev.target.closest?ev.target.closest(".lit-record-rect"):null;
 if(!el)return;
 ev.preventDefault();ev.stopPropagation();
 const id=el.dataset.recordId;if(id)document.dispatchEvent(new CustomEvent("erw-lit-open-record",{detail:{id:id}}));
});
/* v260216 · 多页框选合成：按页顺序把各段裁剪竖排拼到一张白底图片里，作为一次翻译的输入 */
function compositeAreaDataUrl(parts,maxW,maxH,quality){
 const crops=[];
 for(const part of parts){
  const rec=S.pages.get(+part.page),canvas=q("canvas",rec?.el);if(!canvas||!part.rects?.length)return "";
  const r=part.rects[0];
  const sx=Math.max(0,Math.floor(r[0]*canvas.width)),sy=Math.max(0,Math.floor(r[1]*canvas.height));
  const sw=Math.max(1,Math.floor((r[2]-r[0])*canvas.width)),sh=Math.max(1,Math.floor((r[3]-r[1])*canvas.height));
  crops.push({canvas,sx,sy,sw,sh});
 }
 if(!crops.length)return "";
 const gap=crops.length>1?Math.round(Math.max(...crops.map(c=>c.sw))*.012):0;
 const totalW=Math.max(...crops.map(c=>c.sw));
 const totalH=crops.reduce((s,c)=>s+c.sh,0)+gap*(crops.length-1);
 const scale=Math.min(1,maxW/totalW,maxH/totalH);
 const out=document.createElement("canvas");
 out.width=Math.max(1,Math.round(totalW*scale));out.height=Math.max(1,Math.round(totalH*scale));
 const ctx=out.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,out.width,out.height);
 let y=0;
 for(const c of crops){
  ctx.drawImage(c.canvas,c.sx,c.sy,c.sw,c.sh,0,Math.round(y*scale),Math.max(1,Math.round(c.sw*scale)),Math.max(1,Math.round(c.sh*scale)));
  y+=c.sh+gap;
 }
 return out.toDataURL("image/webp",quality);
}
function areaPreviewDataUrl(pending,maxW=640,maxH=420,quality=.82){
 if(!pending||pending.kind!=="area")return "";
 return compositeAreaDataUrl(areaParts(pending),maxW,maxH,quality);
}
async function waitPageRendered(n){
 await renderPage(+n);
 for(let i=0;i<60&&!S.pages.get(+n)?.rendered;i++)await new Promise(r=>setTimeout(r,40));
}
async function areaImageDataUrl(pending,maxW=1400,maxH=2400,quality=.86){
 const parts=areaParts(pending);if(!parts.length)return "";
 await Promise.all(parts.map(p=>waitPageRendered(p.page)));
 return compositeAreaDataUrl(parts,maxW,maxH,quality);
}
function viewportRectNormalized(){
 const c=viewportCrop();if(!c)return [];
 return [[c.sx/c.canvas.width,c.sy/c.canvas.height,(c.sx+c.sw)/c.canvas.width,(c.sy+c.sh)/c.canvas.height]];
}
function pendingMeta(){
 const parts=areaParts(S.pending);
 return {kind:S.pending?.kind||"",page:+S.pending?.page||S.current||1,pages:parts.map(p=>p.page||(S.current||1)),rects:S.pending?.rects||[],parts:parts,text:String(S.pending?.text||"")};
}
function sourceInfoNow(){
 return {page:S.current||1,viewRect:viewportRectNormalized(),pending:S.pending?pendingMeta():null};
}
function locateSource(info){
 if(!info||!info.page)return;
 if(info.kind==="figure"||info.kind==="figure-keep"){try{revealInplaceForFigure({page:+info.page,rects:info.rects||[]});}catch(e){}}
 const page=+info.page;
 if(info.kind==="figure"&&!S.area){ /* 旧图位首次定位且尚无原位译文：自动补做一次原位翻译，定位到的图片自带译文 */
  const figRects=(info.rects||[]).map(function(r){return Array.isArray(r)?r.slice():r});
  if(figRects.length&&!inplaceOverlayExistsFor(page,figRects)&&(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){
   setTimeout(function(){if(S.pdf&&S.paper&&S.paper.id&&!S.area&&!inplaceOverlayExistsFor(page,figRects))createInplaceTranslation({page:page,rects:figRects,text:"",kind:"area"});},260);
  }
 }
 const takeParts=(info.parts&&info.parts.length)?info.parts:[{page:page,rects:info.rects||[]}];
 const first=takeParts[0];
 S.activeRecordId=info.id||null;
 if(info.kind==="text"&&info.text){
  S.pending={page:+first.page,rects:first.rects||[],text:String(info.text),kind:"text"};
 }else{
  S.pending=null;
 }
 S.locate=(info.kind==="page"||info.kind==="shots"||!info.id)?null:{page:+first.page,parts:takeParts};
 go(page,false);
 const a=(first.rects||[]).find(function(r){return !isFullPageRect(r)});
 waitPageRendered(page).then(function(){
  try{
   if(a){
    const sc=q("#lit-scroll"),rec=S.pages.get(+first.page),shell=rec?.el;
    if(sc&&shell){
     const ph=shell.offsetHeight||shell.getBoundingClientRect().height;
     const top=shell.offsetTop+a[1]*ph,h=(a[3]-a[1])*ph;
     sc.scrollTop=Math.max(0,Math.round(top+h/2-sc.clientHeight*0.36));
    }
   }
  }catch(e){}
  paintPending();
 });
 paintPending(); /* 高亮保持，直到新选区/框选/Esc 或切到其他记录（v261218） */
 toolbar();
 document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:S.pending?.kind||"",page:page,length:String(S.pending?.text||"").length}}));
}
/* v260929c · 截取当前整页给 AI（多模态）：降采样到 ≤1400px 宽的 WebP，代替选中文本提高公式/表格提取正确率 */
function pageDataUrl(maxW=1400,quality=.86){
 const rec=S.pages.get(S.current),canvas=q("canvas",rec?.el);
 if(!canvas)return "";
 const sc=Math.min(1,maxW/canvas.width);
 const out=document.createElement("canvas");
 out.width=Math.max(1,Math.round(canvas.width*sc));out.height=Math.max(1,Math.round(canvas.height*sc));
 out.getContext("2d").drawImage(canvas,0,0,out.width,out.height);
 return out.toDataURL("image/webp",quality);
}
/* v261216 · 截取当前页在阅读视口内可见的部分给 AI 翻译：只发看得见的区域，整页长译文等待明显缩短 */
function viewportCrop(){
 const sc=q("#lit-scroll"),rec=S.pages.get(S.current);
 const canvas=q("canvas",rec?.el),pageEl=q(".lit-page",rec?.el);
 if(!sc||!canvas||!pageEl)return null;
 const sr=sc.getBoundingClientRect(),pr=pageEl.getBoundingClientRect();
 const left=Math.max(pr.left,sr.left),right=Math.min(pr.right,sr.right);
 const top=Math.max(pr.top,sr.top),bottom=Math.min(pr.bottom,sr.bottom);
 if(right-left<20||bottom-top<20)return null;
 const x1=clamp((left-pr.left)/pr.width),y1=clamp((top-pr.top)/pr.height);
 const x2=clamp((right-pr.left)/pr.width),y2=clamp((bottom-pr.top)/pr.height);
 const sx=Math.max(0,Math.floor(x1*canvas.width)),sy=Math.max(0,Math.floor(y1*canvas.height));
 const sw=Math.max(1,Math.floor((x2-x1)*canvas.width)),sh=Math.max(1,Math.floor((y2-y1)*canvas.height));
 if(sw<20||sh<20)return null;
 return {canvas,sx,sy,sw,sh};
}
function cropCanvas(c,maxW,maxH,quality){
 const scale=Math.min(1,maxW/c.sw,maxH/c.sh);
 const out=document.createElement("canvas");
 out.width=Math.max(1,Math.round(c.sw*scale));out.height=Math.max(1,Math.round(c.sh*scale));
 out.getContext("2d").drawImage(c.canvas,c.sx,c.sy,c.sw,c.sh,0,0,out.width,out.height);
 return out.toDataURL("image/webp",quality);
}
function viewportDataUrl(maxW=1280,maxH=1800,quality=.82){const c=viewportCrop();return c?cropCanvas(c,maxW,maxH,quality):""}
/* 在可见区域中部找一条空白像素带作为切分线，避免把正文行从中间切断 */
function findBlankSplitRow(c){
 try{
  const ctx=c.canvas.getContext("2d"),data=ctx.getImageData(c.sx,c.sy,c.sw,c.sh).data,stride=c.sw*4;
  const lo=Math.floor(c.sh*.38),hi=Math.ceil(c.sh*.62),step=Math.max(1,Math.floor(c.sw/90));
  let run=-1,best=-1,bestLen=0;
  const blank=y=>{for(let x=0;x<c.sw;x+=step){const i=y*stride+x*4;if(data[i+3]<16)continue;if(data[i]*.299+data[i+1]*.587+data[i+2]*.114<205)return false}return true};
  for(let y=lo;y<hi;y++){
   if(blank(y)){if(run<0)run=y}
   else if(run>=0){const len=y-run;if(len>bestLen){bestLen=len;best=Math.floor((run+y)/2)}run=-1}
  }
  if(run>=0){const len=hi-run;if(len>bestLen){bestLen=len;best=Math.floor((run+hi)/2)}}
  return best>0?best:-1;
 }catch(e){return -1}
}
/* v261216 · 把可见区域在空白行处切成多段并行发给模型，整页翻译等待缩短（失败/太小自动退回单图） */
function viewportDataUrls(parts=2,maxW=1280,maxH=1800,quality=.82){
 const c=viewportCrop();if(!c)return [];
 if(parts<=1||c.sh<320)return [cropCanvas(c,maxW,maxH,quality)];
 const split=findBlankSplitRow(c);
 const bounds=[0,split>0?split:Math.floor(c.sh/2),c.sh],out=[];
 for(let i=0;i<bounds.length-1;i++){
  const top=bounds[i],h=bounds[i+1]-top;if(h<20)continue;
  out.push(cropCanvas({canvas:c.canvas,sx:c.sx,sy:c.sy+top,sw:c.sw,sh:h},maxW,maxH,quality));
 }
 return out.length?out:[cropCanvas(c,maxW,maxH,quality)];
}
async function copyPendingText(){
 const text=String(S.pending?.text||"");
 if(!text||S.pending?.kind==="area")return;
 try{
  await navigator.clipboard.writeText(text);
 }catch{
  const ta=document.createElement("textarea");ta.value=text;ta.style.position="fixed";ta.style.opacity="0";
  document.body.appendChild(ta);ta.select();document.execCommand("copy");ta.remove();
 }
 const b=q("#lit-copy");if(b){const old=b.textContent;b.textContent="已复制";b.classList.add("copied");setTimeout(()=>{if(b){b.textContent=old;b.classList.remove("copied")}},900)}
}
function previewUrl(a){
 return a?.preview_path?"/workspace-file/"+String(a.preview_path).split("/").map(encodeURIComponent).join("/"):"";
}
function annotationExcerpt(a,small=false){
 if(a?.selection_kind==="area"&&a?.preview_path){
  return '<div class="lit-ann-preview-wrap"><img class="lit-ann-preview'+(small?' small':'')+'" src="'+previewUrl(a)+'" alt="框选区域截图"></div>';
 }
 return '<blockquote>'+esc(a?.text||"区域标记")+'</blockquote>';
}
async function commit(action){
 if(!S.pending||S.pending.multi){toast("跨页框选仅用于 AI 翻译，请框选单页区域来添加批注",true);return}
 const payload={
  page:S.pending.page,type:action,rects:S.pending.rects,text:S.pending.text||"",comment:"",
  selection_kind:S.pending.kind||"text"
 };
 if(S.pending.kind==="area")payload.preview_data_url=areaPreviewDataUrl(S.pending);
 const row=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
 S.undo.push({id:row.id,page:S.pending.page});
 upsertAnnotation(row);
 S.pending=null;paintPending();paint(row.page);toolbar();annList();
 document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:row.page,length:0}}));
}
function exitAreaOverlay(){
 if(S.areaCleanup){try{S.areaCleanup()}catch(e){} S.areaCleanup=null}
}
function beginAreaOverlay(){
 exitAreaOverlay();
 const host=q("#lit-pages");if(!host||!S.area)return;
 const ov=document.createElement("div");ov.className="lit-area-overlay";
 const mar=document.createElement("div");mar.className="lit-area-marquee";mar.hidden=true;ov.appendChild(mar);host.appendChild(ov);
 let active=false,stopDrag=null;
 const point=ev=>{const hr=host.getBoundingClientRect();return {x:ev.clientX-hr.left,y:ev.clientY-hr.top}};
 const down=ev=>{
  if(ev.button!==0||!S.area)return;
  ev.preventDefault();ev.stopPropagation();
  const p0=point(ev);active=true;let moved=false,moveFn=null,upFn=null;
  moveFn=me=>{
   if(!active)return;
   const p1=point(me),x1=Math.min(p0.x,p1.x),y1=Math.min(p0.y,p1.y),x2=Math.max(p0.x,p1.x),y2=Math.max(p0.y,p1.y);
   if(x2-x1>3||y2-y1>3)moved=true;
   mar.hidden=false;mar.style.left=x1+"px";mar.style.top=y1+"px";mar.style.width=(x2-x1)+"px";mar.style.height=(y2-y1)+"px";
  };
  upFn=ue=>{
   if(!active)return;
   active=false;mar.hidden=true;
   if(stopDrag)stopDrag();
   const p1=point(ue),rect={x1:Math.min(p0.x,p1.x),y1:Math.min(p0.y,p1.y),x2:Math.max(p0.x,p1.x),y2:Math.max(p0.y,p1.y)};
   finishAreaSelect(host,rect,moved);
  };
  stopDrag=()=>{if(moveFn)document.removeEventListener("mousemove",moveFn,true);if(upFn)document.removeEventListener("mouseup",upFn,true);moveFn=null;upFn=null;active=false;stopDrag=null};
  document.addEventListener("mousemove",moveFn,true);document.addEventListener("mouseup",upFn,true);
 };
 ov.addEventListener("mousedown",down);
 S.areaCleanup=()=>{if(stopDrag)stopDrag();ov.removeEventListener("mousedown",down);ov.remove()};
}
function finishAreaSelect(host,rect,moved){
 const intent=S.areaIntent||"capture";
 S.area=false;exitAreaOverlay();toolbar();
 if(!moved){
  S.pending=null;paintPending();toolbar();
  document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:S.current||1,length:0}}));
  return;
 }
 const hr=host.getBoundingClientRect(),parts=[];
 qa(".lit-page-shell",host).forEach(shell=>{
  const n=+shell.dataset.page;if(!n)return;
  const pr=shell.getBoundingClientRect(),px=pr.left-hr.left,py=pr.top-hr.top;
  const ix1=Math.max(rect.x1,px),iy1=Math.max(rect.y1,py),ix2=Math.min(rect.x2,px+pr.width),iy2=Math.min(rect.y2,py+pr.height);
  if(ix2-ix1<6||iy2-iy1<6)return;
  parts.push({page:n,rects:[[clamp((ix1-px)/pr.width),clamp((iy1-py)/pr.height),clamp((ix2-px)/pr.width),clamp((iy2-py)/pr.height)]]});
 });
 parts.sort((a,b)=>a.page-b.page);
 if(!parts.length){
  S.pending=null;paintPending();toolbar();toast("未选到有效区域，请重新框选",true);
  document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:S.current||1,length:0}}));
  return;
 }
 const pending=parts.length>1
  ? {page:parts[0].page,rects:parts[0].rects,text:"区域选块",kind:"area",multi:true,parts:parts}
  : {page:parts[0].page,rects:parts[0].rects,text:"区域选块",kind:"area"};
 S.pending=pending;paintPending();toolbar();
 document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"area",page:parts[0].page,length:0}}));
 finishAreaPending(pending,intent);
}
async function finishAreaPending(pending,intent){
 if(!pending)return;
 if((intent||"capture")==="inplace"){createInplaceTranslation(pending);return;}
 if((intent||"capture")==="figure"){createFigureLink(pending);return;}
 if((intent||"capture")==="note"){createNoteAnnotation(pending);return;}
 const meta={kind:"area",page:+pending.page||1,pages:areaParts(pending).map(p=>p.page),rects:pending.rects||[],parts:areaParts(pending),text:"",appendShots:(intent||"capture")!=="translate"};
 const rs=S.areaResolver;S.areaResolver=null;
 if(rs){const url=await areaImageDataUrl(pending,1400,2400,.86);rs(url||"");return} /* 外部接管（悬浮球截图）优先 */
 const vis=window.ERWVisionEnabled?window.ERWVisionEnabled():false;if(!vis)return;
 const a=assist();if(!a)return;
 const url=await areaImageDataUrl(pending,1400,2400,.86);
 paintPending();
 if(!url){toast("未选到有效区域，请重新框选",true);return}
 S.selectedAnn=null;
 withAssist(function(x){
  try{x.useImage&&x.useImage(url,undefined,meta)}catch(e){toast(e?.message||String(e),true);return}
  if((intent||"capture")==="translate"&&x.run)x.run("translate",{});
 });
}
function openAiTabForArea(intent,pending){return finishAreaPending(pending||S.pending,intent)}
function armArea(intent){
 const next=intent||"capture";
 if(!S.pdf)return false;
 const cur=assist();if(cur&&typeof cur.busy==="function"&&cur.busy()){toast("AI 正在处理中，请稍候再试",true);return false}
 if((next==="translate"||next==="inplace")&&!(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){
  toast("多模态未开启：可在 设置 → Agent / LLM 开启「多模态 / 截图识别」",true);return false;
 }
 S.area=true;S.areaIntent=next;S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();toolbar();
 document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:S.current||1,length:0}}));
 beginAreaOverlay();
 if(next==="translate")toast("框选翻译：在 PDF 上拖动选择区域（可跨页），松开后合并翻译");
 else if(next==="note")toast("原文笔记：在 PDF 上拖动框选要标记的区域，松开后填写笔记");
 else if(next==="figure")toast("图片定位：在 PDF 上框选与笔记相关的图片/图表区域，松开后关联");
 else if(next==="inplace")toast(S.inplaceMode?"原位翻译模式：继续框选下一处图片区域添加贴片（Esc 或点「退出原译」结束）":"原位翻译：在 PDF 上框选图片/图表区域，松开后 AI 识别并翻译图中文字，译文贴回原位置");
 return true;
}
function cancelArea(){
 S.area=false;S.pending=null;S.figureTarget=null;S.inplaceMode=false;paintPending();toolbar();
 document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:S.current||1,length:0}}));
 exitAreaOverlay();
 if(S.areaResolver){const rs=S.areaResolver;S.areaResolver=null;rs("")}
}
function toggleArea(){
 if(S.area){cancelArea();return}
 armArea("capture");
}
async function undo(){const op=S.undo.pop();if(!op)return;await api("/api/literature/"+S.paper.id+"/annotations/"+op.id,{method:"DELETE"});removeAnnotationLocal(op.id,op.page);paint(op.page);toolbar();annList()}
function paint(n){
 const r=S.pages.get(n);if(!r?.rendered)return;
 const svg=q(".lit-annotation-layer",r.el);svg.innerHTML="";
 (r.annotations||[]).forEach(a=>{if(a.type==="note")return;(a.rects||[]).forEach(x=>{
  if(a.type==="underline"||a.type==="strikeout"){
   const line=document.createElementNS("http://www.w3.org/2000/svg","line");
   const y=a.type==="underline"?x[3]:(x[1]+x[3])/2;
   line.setAttribute("x1",x[0]);line.setAttribute("x2",x[2]);line.setAttribute("y1",y);line.setAttribute("y2",y);
   line.setAttribute("class","ann-line "+(a.type==="underline"?"ann-underline-line":"ann-strike-line"));
   svg.appendChild(line);
  }else{
   const e=document.createElementNS("http://www.w3.org/2000/svg","rect");
   e.setAttribute("x",x[0]);e.setAttribute("y",x[1]);e.setAttribute("width",x[2]-x[0]);e.setAttribute("height",x[3]-x[1]);
   e.setAttribute("class","ann-highlight");svg.appendChild(e);
  }
 });});
}
function handlePageAnnotationClick(n,e){
 if(S.pending||S.area)return;
 const r=S.pages.get(n),page=q(".lit-page",r.el),pr=page.getBoundingClientRect();
 const x=clamp((e.clientX-pr.left)/pr.width),y=clamp((e.clientY-pr.top)/pr.height);
 const anns=[...(r.annotations||[])].reverse();
 for(const a of anns){
  for(const rect of a.rects||[]){
   const padY=Math.max(.003,(rect[3]-rect[1])*.28),padX=.003;
   if(x>=rect[0]-padX&&x<=rect[2]+padX&&y>=rect[1]-padY&&y<=rect[3]+padY){
    openAnnotation(n,a.id);return;
   }
  }
 }
}
function pageAtScroll(){
 const sc=q("#lit-scroll");if(!sc||!S.pdf)return 1;
 const y=sc.scrollTop+70;let lo=1,hi=S.pdf.numPages,best=1;
 /* v261009p · 二分定位当前页：旧实现每次滚动对所有页 getBoundingClientRect()，长文档会频繁强制布局 O(N)。 */
 while(lo<=hi){const mid=(lo+hi)>>1,r=S.pages.get(mid);if(!r){break}if(r.el.offsetTop<=y){best=mid;lo=mid+1}else hi=mid-1}
 const a=S.pages.get(best),b=S.pages.get(Math.min(S.pdf.numPages,best+1));
 if(a&&b){const da=Math.abs((a.el.offsetTop+a.el.offsetHeight/2)-y),db=Math.abs((b.el.offsetTop+b.el.offsetHeight/2)-y);if(db<da)best=best+1}
 return best;
}
function track(){const best=pageAtScroll();scheduleTrim(best);if(best===S.current)return;S.current=best;toolbar();dispatchPage();clearTimeout(track.t);track.t=setTimeout(()=>savePos(best),400)} /* v261009p · O(logN) 页定位 + 有界渲染缓存 */
async function savePos(page){
 if(!S.paper||!S.pdf)return;
 const wasUnread=S.paper.reading_status==="未读";
 const st=wasUnread?"在读":S.paper.reading_status;
 const oldPage=S.paper.last_page;
 S.paper.last_page=page;S.paper.reading_status=st;
 try{await api("/api/literature/"+S.paper.id,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({last_page:page,page_count:S.pdf.numPages,reading_status:st})})}catch{return}
 if(wasUnread||oldPage!==page){if(q("#li-status"))q("#li-status").value=st;loadList().catch(()=>{})}
}
function dispatchPage(){document.dispatchEvent(new CustomEvent("erw-lit-page",{detail:{page:S.current}}))} /* v260930d · M5 翻页事件 */
function go(n,smooth=true){
 const rec=S.pages.get(n),sc=q("#lit-scroll");if(!rec||!sc)return;
 renderPage(+n); /* 跳页时主动预热目标页，不等 IntersectionObserver 下一拍 */
 const top=Math.max(0,rec.el.offsetTop-8);
 sc.scrollTo({top,behavior:smooth?"smooth":"auto"});S.current=+n;toolbar();dispatchPage();scheduleTrim(+n);
}
let wheelZoomAccum=0,wheelZoomTimer=null,wheelZoomLast=0;
async function zoom(delta){
 if(!S.pdf)return;
 const keep=S.current;
 S.scale=Math.max(.65,Math.min(2.4,+(S.scale+delta).toFixed(3)));
 const gen=++S.generation;
 S.observer?.disconnect();
 await build();
 if(gen!==S.generation)return; /* 被后续缩放取代：旧回调不再把页面跳回旧位置 */
 requestAnimationFrame(()=>{if(gen!==S.generation)return;go(keep,false)});
}
function onReaderWheel(e){
 if(!(e.ctrlKey||e.metaKey)||!S.pdf)return;
 e.preventDefault();
 const dir=e.deltaY<0?1:e.deltaY>0?-1:0;
 if(!dir)return;
 wheelZoomAccum=Math.max(-1.2,Math.min(1.2,wheelZoomAccum+dir*.1));
 if(wheelZoomTimer)return;
 const run=()=>{
  const d=wheelZoomAccum;wheelZoomAccum=0;
  const elapsed=Date.now()-wheelZoomLast;
  if(d&&elapsed<120){wheelZoomTimer=setTimeout(run,120-elapsed);return}
  wheelZoomTimer=null;if(!d)return;
  wheelZoomLast=Date.now();zoom(d);
 };
 wheelZoomTimer=setTimeout(run,0);
}
function toolbar(){
 if(!S.pdf)return;
 q("#lit-page-label").textContent=S.current+" / "+S.pdf.numPages;
 q("#lit-zoom-label").textContent=Math.round(S.scale*100)+"%";
 qa("[data-ann]").forEach(b=>{b.disabled=!S.pending||!!S.pending.multi;b.classList.toggle("ready",!!S.pending&&!S.pending.multi)});
 const st=(assist()&&typeof assist().state==="function")?assist().state():{};
 const live=S.pending?.kind==="text"?String(S.pending.text||""):"";
 const tb=q(".lit-toolbar");if(tb)tb.dataset.selection=live?"true":"false"; /* 核心样式据此显示标注/复制按钮 */
 const busy=!!st.busy;
 const multi=!!st.multiMode;
 const canRun=!!live||!!st.hasContent;
 qa("[data-ai-act]").forEach(b=>{b.disabled=!canRun||busy;b.classList.toggle("ready",!!live&&!busy)});
 const vis=window.ERWVisionEnabled?window.ERWVisionEnabled():false;
 const ipMode=!!S.inplaceMode;
 qa("#lit-shot-translate,#lit-area-translate").forEach(b=>{b.disabled=!vis||busy||multi||ipMode});
 const ipb=q("#lit-inplace-translate");if(ipb){ipb.disabled=!vis||busy||multi;ipb.classList.toggle("active",ipMode);ipb.textContent=ipMode?"＋继续原译":"原位翻译";ipb.title=ipMode?"继续框选下一处图片区域添加原位译文（Alt+I）；退出请按 Esc 或点上方「退出原译」":"原位翻译：框选图片/图表区域，AI 识别并翻译图中文字，译文贴在原文对应位置，可随时关闭/显示；支持连续框选多处（Alt+I）";}
 const mb=q("#lit-multi-shot");if(mb){mb.disabled=!vis||busy||ipMode;mb.classList.toggle("active",multi);mb.textContent=multi?"退出多图":"多图截图";mb.title=multi?"退出多图截图模式并清空队列（Alt+M）":"多图截图：进入多段截图模式，连续框选/截取多块（可跨页、避开图片），最后合成翻译（Alt+M）";}
 const src=q("#lit-ai-source");
 if(src){
  let txt="未选内容";
  if(busy)txt=st.busyLabel||"AI 处理中…";
  else if(st.hasImage)txt=st.sourceLabel||"已截图";
  else if(st.multiMode)txt="多图模式";
  else if(S.inplaceMode)txt=S.area?"原位翻译模式 · 框选中":"原位翻译模式";
  else if(live)txt="已选 "+live.length+" 字";
  else if(S.pending?.kind==="area")txt="已框选 "+(S.pending.parts?.length||1)+" 页";
  else if(st.sourceLabel)txt=st.sourceLabel;
  src.textContent=txt;
 }
 const cp=q("#lit-copy");if(cp)cp.disabled=!(S.pending?.kind==="text"&&S.pending?.text);
 q("#lit-undo").disabled=!S.undo.length;
 const clr=q("#lit-clear-shot");if(clr){clr.hidden=!st.hasImage;clr.disabled=busy}
 renderInplaceBar();
 renderShotTray(st);
}


async function openAnnotation(page,id){
 const a=annotationById(id);if(!a)return;
 S.selectedAnn={page:+page,id};
 qa("[data-tab]").forEach(x=>x.classList.toggle("active",x.dataset.tab==="annotations"));
 annList();
}
async function jumpToAnnotation(page,id){
 const r=S.pages.get(+page);if(!r)return;
 if(!r.rendered)await renderPage(+page);
 go(+page,true);
 const a=annotationById(id);
 if(a){S.selectedAnn={page:+page,id};qa("[data-tab]").forEach(x=>x.classList.toggle("active",x.dataset.tab==="annotations"));annList();}
}
async function saveAnnotationComment(){
 if(!S.selectedAnn)return;
 const page=+S.selectedAnn.page,id=S.selectedAnn.id;
 const a=annotationById(id);if(!a)return;
 const comment=q("#ann-comment")?.value||"";
 const saved=await api("/api/literature/"+S.paper.id+"/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...a,comment})});
 upsertAnnotation(saved);
 S.selectedAnn=null;
 paint(page);paintPending();annList();go(page,true);
}
/* v260929f · 批注加入笔记：摘录（blockquote）+ 意见，可勾选附带已落盘截图（Markdown 图片引用，Workspace 相对路径） */
async function annToNote(){
 const a=annotationById(S.selectedAnn?.id);if(!a)return;
 const withShot=!!(q("#ann-with-shot")?.checked&&a.preview_path);
 const comment=(q("#ann-comment")?.value||"").trim();
 const text=String(a.text||"").trim();
 if(!text&&!comment&&!withShot){toast("批注还没有内容：先填写批注意见或勾选截图",true);return}
 const btn=q("#ann-to-note");if(btn){btn.disabled=true;btn.textContent="写入中…"}
 try{
  /* v260929w · 截图复制到笔记图片目录（设置指定的位置）：Previews 缩略图会随批注删除被清理，笔记引用须独立文件 */
  let shotPath=String(a.preview_path||"");
  if(withShot){try{const cp=await api("/api/literature/note-image-copy",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({paper_id:S.paper.id,preview_path:a.preview_path})});if(cp?.path)shotPath=cp.path}catch{}}
  const d=await api("/api/literature/"+S.paper.id+"/note");
  const cur=String(d.content||"");
  const tag="P."+a.page+(a.no?" · #"+a.no:"");
  let block="**批注 "+tag+"**\n";
  if(text)block+="> "+text.replace(/\r?\n/g,"\n> ")+"\n";
  if(withShot)block+="![批注 "+tag+" 截图]("+shotPath+")\n";
  if(comment)block+=comment+"\n";
  const next=cur.replace(/\s+$/,"")+(cur.trim()?"\n\n":"")+block;
  await api("/api/literature/"+S.paper.id+"/note",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({content:next})});
  if(btn){btn.textContent="已写入 ✓";setTimeout(()=>btn&&(btn.textContent="加入笔记"),1200)}
  loadList().catch(()=>{});
 }catch(e){if(btn){btn.textContent="失败";setTimeout(()=>btn&&(btn.textContent="加入笔记"),1500)}toast(e?.message||String(e),true)}
}
/* v261009.12 · 阅读区 tab 可扩展：内核只提供「信息 / 批注 / AI」，
   「笔记」由插件经 ERWPanels.readerTab 贡献（SCOPE §2.2：阅读进核心、笔记进附属）。
   插件停用时该 tab 自然消失，阅读器其余部分不受影响。 */
function readerTabList(){
 return (window.ERWPanels?.readerTabs?.()||[]).map(t=>({id:t.id,label:t.label,title:t.title||"",render:t.render}));
}
function applySideWidth(){
 const sh=q(".lit-shell");if(!sh)return;
 let w=parseFloat(localStorage.getItem("erwLitSideW")||"");
 if(!(w>=300)||window.innerWidth<=1100){sh.style.removeProperty("--lit-side-w");return}
 const max=Math.min(700,Math.max(340,sh.getBoundingClientRect().width*.58));
 sh.style.setProperty("--lit-side-w",Math.round(Math.max(300,Math.min(max,w)))+"px");
}
function bindSideResizer(){
 const rz=q("#lit-side-resizer");if(!rz)return;
 let drag=null;
 rz.addEventListener("pointerdown",e=>{
  if(window.innerWidth<=1100)return;
  const sh=q(".lit-shell");if(!sh)return;
  e.preventDefault();e.stopPropagation();
  try{rz.setPointerCapture(e.pointerId)}catch{}
  const max=Math.min(700,Math.max(340,sh.getBoundingClientRect().width*.58));
  drag={startX:e.clientX,startW:q("#lit-side").getBoundingClientRect().width,max:max};
  rz.classList.add("dragging");
 });
 rz.addEventListener("pointermove",e=>{
  if(!drag)return;
  const sh=q(".lit-shell");if(!sh)return;
  const w=Math.max(300,Math.min(drag.max,drag.startW+(drag.startX-e.clientX)));
  sh.style.setProperty("--lit-side-w",Math.round(w)+"px");
 });
 const endDrag=e=>{
  if(!drag)return;drag=null;rz.classList.remove("dragging");
  const sh=q(".lit-shell");if(!sh)return;
  const v=parseFloat(sh.style.getPropertyValue("--lit-side-w")||"");
  try{if(v>=300)localStorage.setItem("erwLitSideW",String(Math.round(v)))}catch(err){}
 };
 rz.addEventListener("pointerup",endDrag);
 rz.addEventListener("pointercancel",endDrag);
 rz.addEventListener("dblclick",()=>{try{localStorage.removeItem("erwLitSideW")}catch(e){} applySideWidth()});
}
window.addEventListener("resize",()=>{if(q(".lit-shell"))applySideWidth()});
function side(){
 const tabs=[{id:"info",label:"信息"},{id:"annotations",label:"批注"},...readerTabList()]; /* AI / 笔记等 tab 全由插件经 ERWPanels.readerTab 贡献 */
 q("#lit-side").innerHTML='<div class="lit-side-resizer" id="lit-side-resizer" title="拖动调整右侧面板宽度（双击恢复自适应）"></div><div class="lit-side-tabs">'+tabs.map((t,i)=>'<button class="'+(i===0?"active":"")+'" data-tab="'+esc(t.id)+'"'+(t.title?' title="'+esc(t.title)+'"':'')+'>'+esc(t.label)+'</button>').join('')+'</div><div id="lit-side-body"></div>';
 applySideWidth();bindSideResizer();
 qa("[data-tab]").forEach(b=>b.onclick=()=>{if(b.dataset.tab!=="annotations")S.selectedAnn=null;qa("[data-tab]").forEach(x=>x.classList.toggle("active",x===b));sideTab(b.dataset.tab)});
 sideTab("info");
 /* v261009.15 · 把「实时上下文」在打开文献时就交给每个阅读区助手（而不是等它的 tab 被渲染）：
    否则助手在用户从工具条/笔记 tab 触发时还没有 activate，面板会在别人的 tab 里画出来。 */
 (window.ERWReaderAssist?.list?.()||[]).forEach(a=>{ try{ a.attach&&a.attach(assistCtx(a.tabId)) }catch(e){ console.error('[reader] 助手 attach 失败 '+a.id+'：'+(e?.message||e)) } });
}
function sideTab(tab){
 const root=q("#lit-side-body"),p=S.paper;
 root.classList.toggle("lit-ai-host",tab==="compare");
 if(tab==="info"){root.innerHTML='<div class="lit-info"><label>题名<input id="li-title" value="'+esc(p.title)+'"></label><label>作者<input id="li-authors" value="'+esc(p.authors||"")+'"></label><div class="lit-two"><label>年份<input id="li-year" value="'+esc(p.year||"")+'"></label><label>阅读状态<select id="li-status"><option '+(p.reading_status==="未读"?"selected":"")+'>未读</option><option '+(p.reading_status==="在读"?"selected":"")+'>在读</option><option '+(p.reading_status==="已读"?"selected":"")+'>已读</option></select></label></div><label class="lit-marks-label">分类标记</label><div class="mark-chip-box" id="li-marks"></div><label class="lit-marks-label">标签</label><div class="project-picker-row"><div class="project-chip-box" id="li-tags"></div><button type="button" class="secondary-btn project-add-btn" id="li-tag-add" title="添加标签：可勾选已有或输入新标签">＋</button></div><label>期刊 / 会议<input id="li-venue" value="'+esc(p.venue||"")+'"></label><div class="lit-two"><label>DOI<input id="li-doi" value="'+esc(p.doi||"")+'"></label><label>Cite Key<input id="li-cite" value="'+esc(p.cite_key||"")+'"></label></div><label class="lit-favorite"><input type="checkbox" id="li-favorite" '+(p.favorite?"checked":"")+'> 收藏此文献</label><button class="primary-btn" id="li-save">保存信息</button></div>';q("#li-save").onclick=saveInfo;renderLiMarks();paintLiTags(p.tags||[])}
 else if(tab==="annotations")annList();
 else {
   const t=readerTabList().find(x=>x.id===tab);
   if(t){ try{ t.render(root,assistCtx(t.id)); }
          catch(e){ root.innerHTML='<div class="empty danger">该 tab 渲染失败：'+esc(e?.message||String(e))+'</div>'; } }
   else root.innerHTML='<div class="empty">未知的阅读区 tab：'+esc(tab)+'</div>';
 }
}
/* v261009.15 · 阅读区助手接缝：AI 面板（翻译/总结/整理/润色/自定义 + 截图多模态）已拆成独立插件
   `plugins/reader-assist`。阅读区**不再硬编码 AI tab**（tab 由插件经 ERWPanels.readerTab 贡献），
   这里只保留「把动作派发给接管者」的三条入口；没有接管者时给一条明确提示，其余功能不受影响。

   本插件对外的公开接口 `window.ERWReaderAssist`（与 `window.ERWLiterature`/`ERWCapture` 同类）：
   助手插件注册 `{id, tabId, run(action,payload), fromNote?(text), useImage?(dataUrl)}`，
   阅读区在派发前先切到 `tabId`（插件才拿得到渲染容器与上下文）。 */
const ASSISTS=[];
window.ERWReaderAssist={
 register(r){
  if(!r||!r.id) throw new Error('ERWReaderAssist.register 需要 {id, tabId, run}');
  if(!r.tabId) throw new Error('阅读区助手需要 tabId（它贡献的 readerTab id）');
  if(typeof r.run!=='function') throw new Error('阅读区助手需要 run(action, payload)');
  if(ASSISTS.some(x=>x.id===r.id)) throw new Error('阅读区助手 id 重复：'+r.id);
  ASSISTS.push(r); return r.id;
 },
 list(){return ASSISTS.slice()},
 get(){return ASSISTS[0]||null},
 available(){return ASSISTS.length>0},
};
const ASSIST_MISSING="AI 助手不可用：请在「设置 → 插件」里启用「阅读区 AI 助手」";
function assist(){ try{ return window.ERWReaderAssist?.get?.()||null }catch{ return null } }
function switchTab(tab){qa("[data-tab]").forEach(x=>x.classList.toggle("active",x.dataset.tab===tab))}
/* 交给阅读区助手的**实时上下文**：paper / 刷新列表 / 当前选区 / 截图能力 / 把自己切到前台的 activate。
   两处都传同一份：① 助手自己的 tab 被渲染时；② 打开文献时经 `attach` 预交（这样它从工具条或
   「笔记」tab 被触发时也拿得到 activate，不会把面板画在别人的 tab 里）。 */
function assistCtx(tabId){
 return {
  paper:S.paper,
  refreshList:()=>loadList().catch(()=>{}),
  selection:()=>({kind:S.pending?.kind||"",text:String(S.pending?.text||"")}),
  capture:{page:()=>pageDataUrl(),view:()=>viewportDataUrl(),viewParts:()=>viewportDataUrls(2),area:()=>areaPreviewDataUrl(S.pending,1400,2400,.86)},
  selectArea:(intent)=>armArea(intent||"capture"),
  sourceInfo:()=>sourceInfoNow(),
  locate:(info)=>locateSource(info),
  aiPolish:(text)=>withAssist(a=>a.fromNote?a.fromNote(String(text||'')):a.run('polish',{text:String(text||'')})),
  activate:()=>{const cur=(q("[data-tab].active")||{}).dataset?.tab;switchTab(tabId);if(cur!==tabId)sideTab(tabId);},
  };
}
/* 派发前先切到该插件贡献的 tab：插件要拿到渲染容器与上下文才能画（否则 run 无处可写） */
function withAssist(act){
 const a=assist();
 if(!a){toast(ASSIST_MISSING,true);return false}
 try{ switchTab(a.tabId); sideTab(a.tabId); act(a); return true }
 catch(e){ toast(e?.message||String(e),true); return false }
}
function aiFromSelection(action){ if(!(S.pending?.kind==="text"&&S.pending?.text))return; const meta={kind:"text",page:+S.pending.page||1,pages:[+S.pending.page||1],rects:S.pending.rects||[],parts:[{page:+S.pending.page||1,rects:S.pending.rects||[]}],text:String(S.pending.text)}; withAssist(a=>a.run(action,{text:String(S.pending.text),meta:meta})) }
async function saveInfo(){const p={title:q("#li-title").value,authors:q("#li-authors").value,year:q("#li-year").value,reading_status:q("#li-status").value,tags:liTags(),venue:q("#li-venue").value,doi:q("#li-doi").value,cite_key:q("#li-cite").value,favorite:q("#li-favorite").checked,kind_marks:qa("#li-marks .mark-chip.on").map(b=>b.dataset.mark)};S.paper=await api("/api/literature/"+S.paper.id,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(p)});await loadList()}
/* v260929 · 阅读区信息栏「分类标记」chips：与编辑区同款渲染（复用 app.js 的 ERWMarkChips），保存时随 saveInfo 写回条目 md */
function renderLiMarks(){
 const box=q("#li-marks"); if(!box||!window.ERWMarkChips)return;
 const on=qa("#li-marks .mark-chip.on").map(b=>b.dataset.mark);
 const saved=(S.paper&&S.paper.kind_marks)||[];
 box.innerHTML=window.ERWMarkChips.html([...new Set([...on,...saved])]);
 qa("#li-marks .mark-chip:not(.add-mark)").forEach(b=>b.onclick=()=>b.classList.toggle("on"));
 const add=q("#li-marks .mark-chip.add-mark");
  if(add)add.onclick=()=>{
    /* v261020 · 阅读区也能直接新建分类（内核提供快速创建；旧内核退回设置页） */
    const create=window.ERWMarkChips&&window.ERWMarkChips.create;
    if(typeof create==="function")create(renderLiMarks);
    else window.ERWMarkChips.openManager(renderLiMarks);
  };
}
/* v260929 · 阅读区标签 chip 化：与文献编辑区同款（× 移除 + ＋ 弹窗勾选已有或新建），替换原逗号输入框 */
function liTags(){const box=q("#li-tags");if(!box)return [];try{const v=JSON.parse(box.dataset.tags||"[]");return Array.isArray(v)?v:[]}catch{return []}}
function paintLiTags(tags){
 const box=q("#li-tags");if(!box)return;
 const list=[...new Set((tags||[]).map(x=>String(x).trim()).filter(Boolean))];
 box.dataset.tags=JSON.stringify(list);
 box.innerHTML=list.length?list.map((t,i)=>'<span class="project-chip tag-chip">'+esc(t)+'<button type="button" data-tag-remove="'+i+'" title="移除标签">×</button></span>').join(""):'<span class="row-meta">暂无标签</span>';
 qa("[data-tag-remove]",box).forEach(b=>b.onclick=()=>{const now=liTags();now.splice(+b.dataset.tagRemove,1);paintLiTags(now)});
 const add=q("#li-tag-add");
 if(add)add.onclick=()=>{if(window.ERWTagPicker)window.ERWTagPicker(liTags(),()=>[...new Set(S.items.flatMap(x=>x.tags||[]))],paintLiTags)};
}
/* v260929g · 列表按编号排序：编号即创建（截图）顺序，跨页也按全局编号排列；缺号旧数据排末尾 */
function loadedAnns(){return [...(S.annotations||[])].sort((a,b)=>((a.no||Number.MAX_SAFE_INTEGER)-(b.no||Number.MAX_SAFE_INTEGER))||String(a.created_at||"").localeCompare(String(b.created_at||"")))}
function annList(){
 const root=q("#lit-side-body");if(!root||!q('[data-tab="annotations"]')?.classList.contains("active"))return;
 if(S.selectedAnn&&!annotationById(S.selectedAnn.id))S.selectedAnn=null;
 const editId=S.selectedAnn?.id;
 const rows=loadedAnns();
 /* v260929g · 选中批注原地展开为编辑卡片（不抽到顶部，位置不随选中改变） */
 const card=a=>{
  if(a.id!==editId)return '<article class="lit-ann" data-open-ann="'+a.id+'" data-page="'+a.page+'"><div><strong>P.'+a.page+(a.no?" · #"+a.no:"")+" · "+esc(a.type)+'</strong><button data-del="'+a.id+'" data-page="'+a.page+'">×</button></div>'+annotationExcerpt(a,true)+(a.comment?"<p>"+esc(a.comment)+"</p>":"")+"</article>";
  return '<section class="lit-ann lit-ann-editor"><div class="lit-ann-editor-head"><strong>P.'+a.page+(a.no?' · #'+a.no:'')+' · '+esc(a.type)+'</strong><button id="ann-editor-close" title="收起">×</button></div>'+annotationExcerpt(a,false)+'<label>批注<textarea id="ann-comment" placeholder="为这个标记添加批注…">'+esc(a.comment||"")+'</textarea></label><div class="lit-ann-editor-actions"><button class="primary-btn" id="ann-comment-save">保存批注</button><button class="secondary-btn" id="ann-to-note" title="把批注摘录与意见写入笔记（条目正文）末尾'+(a.preview_path?'，可附带截图':'')+'">加入笔记</button>'+(a.preview_path?'<label class="lit-ann-shot-check" title="勾选后随批注内容一并写入笔记的 Markdown 图片引用"><input type="checkbox" id="ann-with-shot" checked> 附带截图</label>':'')+'</div></section>';
 };
 root.innerHTML='<div class="lit-ann-list">'+(rows.length?rows.map(card).join(""):'<div class="lit-empty">当前已加载页面暂无批注</div>')+"</div>";
 if(q("#ann-comment-save"))q("#ann-comment-save").onclick=saveAnnotationComment;
 if(q("#ann-to-note"))q("#ann-to-note").onclick=annToNote; /* v260929f · 批注内容（可含截图）写入笔记 */
 if(q("#ann-editor-close"))q("#ann-editor-close").onclick=()=>{S.selectedAnn=null;annList()};
 qa("[data-open-ann]").forEach(x=>x.onclick=e=>{if(e.target.closest("[data-del]"))return;jumpToAnnotation(+x.dataset.page,x.dataset.openAnn)});
 qa("[data-del]").forEach(b=>b.onclick=async()=>{const page=+b.dataset.page;await api("/api/literature/"+S.paper.id+"/annotations/"+b.dataset.del,{method:"DELETE"});removeAnnotationLocal(b.dataset.del,page);paint(page);paintPending();if(S.selectedAnn?.id===b.dataset.del)S.selectedAnn=null;annList()});
}
/* v261009.12 · 「笔记」tab 已搬成插件（plugins/litnote）：内核不再有 note()/saveNote()。
   `insertAtCursor` 保留——「批注加入笔记」等核心流程仍用它。 */
function insertAtCursor(ta,text){if(!ta)return;const s=ta.selectionStart??ta.value.length,e=ta.selectionEnd??s;ta.value=ta.value.slice(0,s)+text+ta.value.slice(e);const p=s+text.length;ta.focus();ta.setSelectionRange(p,p)}
function throttle(fn,ms){let wait=false;return(...a)=>{if(wait)return;wait=true;fn(...a);setTimeout(()=>wait=false,ms)}}

async function start(){shell();await loadList()}
/* v260929 · 由文献条目附件徽章进入：按 attachment 路径尾段匹配库内 PDF 文件名（stored_filename 唯一），
   命中则进工作区并直接打开该论文；未登记（如手动填写附件路径的旧条目）抛错，由调用方退回新窗口直开 */
async function openByAttachment(att){
 const name=String(att||"").split(/[\\/]/).pop().trim();
 if(!name)throw new Error("无附件路径");
 /* v261009 · 分页查找，避免文献超过 200 篇时只扫第一页导致已登记附件被误判为“未登记”。 */
 let page=1,hit=null,total=0;
 do{
  const d=await api("/api/literature?page_size=200&page="+page);
  total=Number(d.total||0);
  hit=(d.items||[]).find(x=>String(x.stored_filename||"")===name)||null;
  if(hit)break;
  page++;
 }while((page-1)*200<total);
 if(!hit)throw new Error("该附件未登记到 PDF 工作区");
 await start();await openPaper(hit.id);
}
async function openPaperById(id){await start();if(id)await openPaper(id)}
async function openRecordById(paperId,recordId){
 await start();if(paperId)await openPaper(paperId);
 try{sideTab("compare")}catch(e){}
 await new Promise(r=>setTimeout(r,160));
 if(recordId)document.dispatchEvent(new CustomEvent("erw-lit-open-record",{detail:{id:recordId}}));
}
async function openNoteById(paperId,annId){
 await start();if(paperId)await openPaper(paperId);
 await new Promise(r=>setTimeout(r,180));
 const a=annotationById(annId);
 if(a){go(a.page,false);waitPageRendered(a.page).then(()=>openNotePopover(annId,true));}
}
async function openFigureById(paperId,fig){
 await start();if(paperId)await openPaper(paperId);
 await new Promise(r=>setTimeout(r,220));
 if(fig)locateFigure(fig);
}
window.ERWLiterature={start,openByAttachment,openPaper:openPaperById,openRecord:openRecordById,openNote:openNoteById,openFigure:openFigureById,context:()=>({paper_id:S.paper?.id||"",title:S.paper?.title||"",page:S.current||1,selection:S.pending?.kind==="text"?String(S.pending.text||""):"",page_text:pageText(S.current||1)})}; /* v260930 · M2 悬浮球上下文桥：当前文献/页码/PDF 选中文本；v260930c · M4 增加当前页文本层正文（术语提取输入） */
/* v261009.14 · 注册到内核的阅读区接缝 `window.ERWReader`（app.js §6.3）：
   内核只在文献列表页点「PDF 阅读工作区」或点附件徽章时调它；没有接管者时内核不显示入口。
   本插件是纯前端插件（无 entry），脚本由宿主经 `panel.mount` 加载。 */
window.ERWReader?.register?.({ id:'literature-reader', open:()=>start(), openByAttachment, context:()=>window.ERWLiterature.context() });
/* v260930e · 悬浮球截图桥：page()=截当前整页；area()=进入框选模式，resolve 框选区域截图（外部接管联动） */
window.ERWCapture={
 page:()=>S.pdf?pageDataUrl():"",
 area:()=>new Promise(res=>{
   if(!S.pdf||!q(".lit-shell")){res("");return}
   S.areaResolver=res;
   if(!S.area)toggleArea();
 }),
};

function pageText(n){ /* v260930c · M4 · 取渲染页缓存的文本几何拼正文：textItems 为内容流顺序，术语提取够用；未渲染页返回空 */
 const r=S.pages.get(+n);if(!r||!Array.isArray(r.textItems))return "";
 return r.textItems.map(i=>i.text).join(" ").replace(/\s+/g," ").trim().slice(0,6000);
}
function readerVisible(){const live=q("#lit-reader-live");return !!(S.paper&&S.pdf&&live&&!live.hidden&&q(".lit-shell"))}
function isTypingTarget(el){
 const tag=String(el?.tagName||"").toUpperCase();
 if(tag==="TEXTAREA"||tag==="SELECT"||el?.isContentEditable)return true;
 return tag==="INPUT"&&!/^(checkbox|radio|button|submit|range|file|color)$/i.test(String(el.type||""));
}
function topAiAction(action){
 const a=assist();if(!a){toast(ASSIST_MISSING,true);return}
 const st=(typeof a.state==="function"?a.state():{})||{};
 if(st.hasImage){withAssist(function(x){if(x.run)x.run(action,{});});return} /* 已截图优先于残留文字选区，与助手取源口径一致 */
 if(S.pending?.kind==="text"&&S.pending.text){aiFromSelection(action);return}
 withAssist(function(x){if(x.run)x.run(action,{})});
}
function runTopCustom(){
 const inp=q("#lit-ai-instr"),v=inp?String(inp.value||"").trim():"";
 if(!v){toast("请先输入自定义指令（如：解释这段公式推导）",true);return}
 const a=assist();if(!a){toast(ASSIST_MISSING,true);return}
 withAssist(function(x){if(x.run)x.run("custom",{instruction:v})});
}
function aiShortcut(action){topAiAction(action)}
function captureCurrentPage(){
 if(!S.pdf||!S.paper)return;
 if(!(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){toast("多模态未开启：可在 设置 → Agent / LLM 开启「多模态 / 截图识别」",true);return}
 const d=pageDataUrl();if(!d){toast("当前页尚未渲染完成，请稍候再试",true);return}
 const a=assist();if(!a){toast(ASSIST_MISSING,true);return}
 const meta={kind:"page",page:S.current||1,pages:[S.current||1],rects:[[0,0,1,1]],parts:[{page:S.current||1,rects:[[0,0,1,1]]}],text:"",appendShots:true};
 withAssist(function(x){try{x.useImage&&x.useImage(d,undefined,meta)}catch(e){toast(e?.message||String(e),true)}});
}
const INPLACE_KEY="erw.lit.inplace.v1";
function readInplaceStore(){try{const d=JSON.parse(localStorage.getItem(INPLACE_KEY)||"{}");return d&&d.papers?d:{papers:{}}}catch(e){return {papers:{}}}}
function writeInplaceStore(st){try{localStorage.setItem(INPLACE_KEY,JSON.stringify(st));return true}catch(e){return false}}
function paperInplace(){if(!S.paper||!S.paper.id)return[];const st=readInplaceStore();return (st.papers[String(S.paper.id)]||[]).slice();}
function inplaceTextHtml(text){
 let t=String(text||"").replace(/\r\n/g,"\n").trim();
 t=esc(t);
 t=t.replace(/^#{1,6}\s*(.+)$/gm,"<strong>$1</strong>").replace(/\*\*([^*]+)\*\*/g,"<strong>$1</strong>").replace(/`([^`]+)`/g,"<code>$1</code>").replace(/^\s*[-*•]\s+/gm,"• ");
 return t.replace(/\n/g,"<br>");
}
function normalizeInplaceBox(b){
 let x1,y1,x2,y2;
 if(Array.isArray(b)&&b.length>=4){x1=+b[0];y1=+b[1];x2=+b[2];y2=+b[3];}
 else if(b&&typeof b==="object"){
  if("x1" in b||"x2" in b){x1=+b.x1;y1=+b.y1;x2=+b.x2;y2=+b.y2;}
  else if("x" in b&&"w" in b){x1=+b.x;y1=+b.y;x2=x1+ +b.w;y2=y1+ +b.h;}
  else if("left" in b||"right" in b){x1=+b.left;y1=+b.top;x2=+b.right;y2=+b.bottom;}
 }
 if(![x1,y1,x2,y2].every(v=>Number.isFinite(v)))return null;
 if(x2<x1){const t=x1;x1=x2;x2=t}if(y2<y1){const t=y1;y1=y2;y2=t}
 const max=Math.max(Math.abs(x1),Math.abs(y1),Math.abs(x2),Math.abs(y2));
 const scale=max<=1.0001?1:(max<=100?100:1000);
 x1/=scale;y1/=scale;x2/=scale;y2/=scale;
 x1=Math.max(0,Math.min(1,x1));y1=Math.max(0,Math.min(1,y1));x2=Math.max(0,Math.min(1,x2));y2=Math.max(0,Math.min(1,y2));
 if(x2-x1<0.006||y2-y1<0.004)return null;
 return [x1,y1,x2,y2];
}
function parseInplaceBlocks(raw){
 let s=String(raw||"").trim();
 s=s.replace(/^```(?:json)?\s*/i,"").replace(/```\s*$/,"").trim();
 let obj=null;
 try{obj=JSON.parse(s)}catch(e){}
 if(!obj){const a=s.indexOf("{"),b=s.lastIndexOf("}");if(a>=0&&b>a){try{obj=JSON.parse(s.slice(a,b+1))}catch(e){}}}
 if(!obj){const a=s.indexOf("["),b=s.lastIndexOf("]");if(a>=0&&b>a){try{obj=JSON.parse(s.slice(a,b+1))}catch(e){}}}
 let list=Array.isArray(obj)?obj:(obj&&(obj.blocks||obj.items||obj.regions||obj.texts))||null;
 if(!Array.isArray(list))return [];
 const out=[];
 list.forEach(function(it){
  if(!it||typeof it!=="object")return;
  const box=normalizeInplaceBox(it.box||it.bbox||it.rect||it.position||it.bounds);
  const zh=String(it.translation||it.zh||it.translated||it["译文"]||it["中文"]||"").trim();
  const src=String(it.text||it.source||it.original||it["原文"]||"").trim();
  if(!box||!zh)return;
  const typ=String(it.type||it.role||it.kind||"").toLowerCase();
  const paraType=/paragraph|sentence|caption|prose|整段|段落/.test(typ);
  const labelType=/label|tag|short|term|短标签|标签/.test(typ);
  const paraAuto=!labelType&&(src.length>=24||/[.!?。！？]/.test(src)||(zh.length>=18&&(box[2]-box[0])>=0.28));
  out.push({box,text:src,translation:zh,paragraph:paraType||paraAuto});
 });
 out.sort(function(a,b){return (a.box[1]-b.box[1])||(a.box[0]-b.box[0])});
 return out.slice(0,80);
}
function fitInplaceBlock(el){
 if(!el||!el.isConnected)return;
 const w=el.clientWidth-4,h=el.clientHeight-2;
 if(w<=0||h<=0)return;
 const txt=el.dataset.text||"";
 const len=Math.max(1,txt.length);
 let fs=Math.min(12,h*0.72,Math.sqrt(Math.max(1,w*h)/(len*0.82)));
 fs=Math.max(6.2,Math.min(13,fs));
 el.style.fontSize=fs.toFixed(1)+"px";
 el.style.lineHeight="1.12";
}
function makeInplaceGridImage(url){
 return new Promise(function(resolve){
  if(!url)return resolve(url);
  const im=new Image();
  im.onload=function(){
   try{
    const w=im.naturalWidth||im.width,h=im.naturalHeight||im.height;
    const cv=document.createElement("canvas");cv.width=w;cv.height=h;
    const ctx=cv.getContext("2d");ctx.drawImage(im,0,0,w,h);
    const lw=Math.max(1,Math.round(w/900));
    ctx.lineWidth=lw;ctx.strokeStyle="rgba(0,130,255,.26)";
    for(let i=1;i<10;i++){
     const x=Math.round(w*i/10),y=Math.round(h*i/10);
     ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();
     ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke();
    }
    const fs=Math.max(10,Math.round(w/65));
    ctx.font=fs+"px sans-serif";ctx.fillStyle="rgba(0,80,220,.8)";ctx.textBaseline="top";
    for(let i=1;i<10;i++){
     const val=String(i*100),x=Math.round(w*i/10),y=Math.round(h*i/10);
     ctx.fillText(val,Math.min(w-fs*2.2,x+2),2);
     ctx.fillText(val,2,Math.min(h-fs-2,y+2));
    }
    resolve(cv.toDataURL("image/webp",.9));
   }catch(e){resolve(url)}
  };
  im.onerror=function(){resolve(url)};
  im.src=url;
 });
}
function normalizeInplaceMath(raw){
 let s=String(raw||"");
 s=s.replace(/\\mathal(?![A-Za-z])/g,"\\mathcal").replace(/\\Mathal(?![A-Za-z])/g,"\\mathcal");
 s=s.replace(/\\\(/g,"$").replace(/\\\)/g,"$").replace(/\\\[/g,"$$").replace(/\\\]/g,"$$");
 s=s.replace(/\$\$[\s\S]*?\$\$|\$[^$]*?\$/g,function(m){
  if(m.startsWith("$$")&&m.endsWith("$$")&&m.length>=4)return "$$"+normalizeTexContent(m.slice(2,-2))+"$$";
  if(m.startsWith("$")&&m.endsWith("$")&&m.length>=2)return "$"+normalizeTexContent(m.slice(1,-1))+"$";
  return m;
 });
 return s;
}
function normalizeTexContent(tex){
 let t=String(tex||"").trim();
 t=t.replace(/\\mathal(?![A-Za-z])/g,"\\mathcal").replace(/\\Mathal(?![A-Za-z])/g,"\\mathcal");
 t=t.replace(/\s*\n+\s*/g," ");
 const gm={α:"\\alpha",β:"\\beta",γ:"\\gamma",δ:"\\delta",ε:"\\epsilon",ζ:"\\zeta",η:"\\eta",θ:"\\theta",ι:"\\iota",κ:"\\kappa",λ:"\\lambda",μ:"\\mu",ν:"\\nu",ξ:"\\xi",π:"\\pi",ρ:"\\rho",σ:"\\sigma",τ:"\\tau",υ:"\\upsilon",φ:"\\phi",χ:"\\chi",ψ:"\\psi",ω:"\\omega",Γ:"\\Gamma",Δ:"\\Delta",Θ:"\\Theta",Λ:"\\Lambda",Ξ:"\\Xi",Π:"\\Pi",Σ:"\\Sigma",Φ:"\\Phi",Ψ:"\\Psi",Ω:"\\Omega"};
 t=t.replace(/[αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ]/g,function(ch,off,whole){const m=gm[ch]||ch;return /[A-Za-z]/.test(whole.charAt(off+1))?m+" ":m;});
 return t;
}
function mathNeedDisplay(tex){return /\\(?:tag|nonumber|begin\{(?:aligned|align|gather|cases|array|matrix|pmatrix|bmatrix|equation)|displaystyle|textstyle)/.test(String(tex||""));}
function wrapBareLatexText(s){
 let out="",i=0;
 while(i<s.length){
  const ch=s[i];
  if(ch==="\\"&&i+1<s.length&&/[A-Za-z]/.test(s[i+1])){
   let j=i;
   while(j<s.length){
    const c=s[j];
    if(c==="\\"){
     let k=j+1;
     if(k<s.length&&/[A-Za-z]/.test(s[k])){while(k<s.length&&/[A-Za-z]/.test(s[k]))k++;}
     else{k=Math.min(s.length,j+2);}
     j=k;continue;
    }
    if(c==="\n")break;
    if(c===" "||c==="\t"){
     let k=j+1;while(k<s.length&&(s[k]===" "||s[k]==="\t"))k++;
     if(k>=s.length||!/[A-Za-z0-9\\{}_^+\-*/=<>.,:;()\[\]|~!]/.test(s[k]))break;
     j=k;continue;
    }
    if(/[A-Za-z0-9{}_^+\-*/=<>.,:;()\[\]|~!]/.test(c)){j++;continue;}
    break;
   }
   const seg=s.slice(i,j).replace(/\s+$/,"");
   if(seg.length>1){out+="$"+seg+"$";i+=seg.length;continue;}
  }
  out+=ch;i++;
 }
 return out;
}
function repairNoteText(raw){
 let s=String(raw||"").replace(/\r\n/g,"\n");
 const codes=[];
 s=s.replace(/```[\s\S]*?```|`[^`\n]*`/g,function(m){codes.push(m);return "\u0000CODE"+(codes.length-1)+"\u0000";});
 const maths=[];
 s=s.replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$]*?\$/g,function(m){
  let display=false,tex="";
  if(m.startsWith("$$")){display=true;tex=m.slice(2,-2);}
  else if(m.startsWith("\\[")){display=true;tex=m.slice(2,-2);}
  else if(m.startsWith("\\(")){tex=m.slice(2,-2);}
  else{tex=m.slice(1,-1);}
  tex=normalizeTexContent(tex);
  if(mathNeedDisplay(tex))display=true;
  if(!tex)return "";
  maths.push({tex,display});
  return "\u0000MATH"+(maths.length-1)+"\u0000";
 });
 s=wrapBareLatexText(s);
 s=s.replace(/\u0000MATH(\d+)\u0000/g,function(_,i){const m=maths[+i];return (m.display?"$$":"$")+m.tex+(m.display?"$$":"$");});
 s=s.replace(/\u0000CODE(\d+)\u0000/g,function(_,i){return codes[+i]||"";});
 return s;
}
window.ERWMathMarkdown = {
 repair: repairNoteText,
 renderInto: async function(el,raw){
  if(!el)return;
  const text=String(raw||"");
  const slots=[];
  const protectedText=text.replace(/```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$]*?\$/g,function(m){
   if(m.startsWith("`"))return m;
   let display=false,tex="";
   if(m.startsWith("$$")&&m.endsWith("$$")){display=true;tex=m.slice(2,-2);}
   else if(m.startsWith("\\[")&&m.endsWith("\\]")){display=true;tex=m.slice(2,-2);}
   else if(m.startsWith("\\(")&&m.endsWith("\\)")){tex=m.slice(2,-2);}
   else if(m.startsWith("$")&&m.endsWith("$")){tex=m.slice(1,-1);}
   else return m;
   tex=normalizeTexContent(tex);
   if(mathNeedDisplay(tex))display=true;
   if(!tex)return m;
   slots.push({tex,display});
   return "ERWMATHPLACEHOLDER"+(slots.length-1)+"END";
  });
  if(window.ERWMarkdown&&typeof window.ERWMarkdown.renderInto==="function"){
   try{await window.ERWMarkdown.renderInto(el,protectedText);}catch(e){el.innerHTML=inplaceTextHtml(protectedText);}
  }else{el.innerHTML=inplaceTextHtml(protectedText);}
  if(slots.length){
   const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),nodes=[];
   while(walker.nextNode()){const v=walker.currentNode.nodeValue;if(v&&v.indexOf("ERWMATHPLACEHOLDER")>=0)nodes.push(walker.currentNode);}
   nodes.forEach(function(node){
    const parts=node.nodeValue.split(/(ERWMATHPLACEHOLDER\d+END)/g);
    if(parts.length<=1)return;
    const frag=document.createDocumentFragment();
    parts.forEach(function(p){
     const m=/^ERWMATHPLACEHOLDER(\d+)END$/.exec(p);
     if(m){const slot=slots[+m[1]];const sp=document.createElement("span");sp.className="erw-protected-math"+(slot.display?" is-display":"");sp.textContent=(slot.display?"$$":"$")+slot.tex+(slot.display?"$$":"$");frag.appendChild(sp);}
     else if(p)frag.appendChild(document.createTextNode(p));
    });
    if(node.parentNode)node.parentNode.replaceChild(frag,node);
   });
   try{if(window.ERWRenderLibraries&&window.ERWRenderLibraries.renderMath)await window.ERWRenderLibraries.renderMath([el]);else if(window.MathJax&&window.MathJax.typesetPromise)await window.MathJax.typesetPromise([el]);}catch(e){}
  }
 }
};
function renderInplaceRich(el,raw,done){
 if(!el)return;
 const text=normalizeInplaceMath(raw);
 el.innerHTML=esc(text).replace(/\*\*([^*]+)\*\*/g,"<strong>$1</strong>");
 const fin=function(){try{if(el.isConnected&&done)done()}catch(e){}};
 if(/[$\\]/.test(text)){
  if(window.ERWRenderLibraries?.renderMath){
   try{window.ERWRenderLibraries.renderMath([el]).then(fin).catch(fin);return}catch(e){}
  }
  if(window.MathJax?.typesetPromise){
   try{window.MathJax.typesetPromise([el]).then(fin).catch(fin);return}catch(e){}
  }
 }
 fin();
}
function blockIsParagraph(b){
 if(!b)return false;
 if(b.paragraph===true)return true;
 if(b.paragraph===false)return false;
 const src=String(b.text||""),zh=String(b.translation||"");
 return src.length>=24||/[.!?。！？]/.test(src)||(zh.length>=18&&Array.isArray(b.box)&&(b.box[2]-b.box[0])>=0.28);
}
function paintInplace(){
 qa(".lit-inplace-layer").forEach(l=>l.innerHTML="");
 if(!S.paper||!S.paper.id)return;
 paperInplace().forEach(function(ov){
  const r=S.pages.get(+ov.page);if(!r?.rendered)return;
  const layer=q(".lit-inplace-layer",r.el);if(!layer)return;
  const rect=(ov.rects||[])[0];if(!rect)return;
  const wrap=document.createElement("div");
  wrap.className="lit-inplace"+(ov.visible===false?" is-hidden":"");
  wrap.dataset.inplaceId=ov.id;
  wrap.style.left=rect[0]*100+"%";wrap.style.top=rect[1]*100+"%";
  wrap.style.width=Math.max(2,(rect[2]-rect[0])*100)+"%";wrap.style.height=Math.max(2,(rect[3]-rect[1])*100)+"%";
  const hidden=ov.visible===false;
  if(hidden){ /* 隐藏译文后保留紫色圆点，提示此处已翻译且可点击重新显示 */
   wrap.innerHTML='<button type="button" class="lit-inplace-dot" data-inplace-toggle="'+esc(ov.id)+'" title="此处已原位翻译（译文已隐藏）· 点击显示译文" aria-label="显示原位译文"></button>';
   layer.appendChild(wrap);
   return;
  }
  const rawBlocks=Array.isArray(ov.blocks)?ov.blocks:[];
  const blocks=rawBlocks.map(function(b,idx){return {b:b,idx:idx}}).filter(function(x){return x.b&&x.b.box&&x.b.translation}).sort(function(a,b){return ((a.b.paragraph?0:1)-(b.b.paragraph?0:1))||(a.idx-b.idx)});
  const isExisting=!!ov.existing;
  let inner="";
  if(isExisting){
   const ecx=Array.isArray(ov.center)?ov.center[0]:0.5,ecy=Array.isArray(ov.center)?ov.center[1]:0.5;
   inner='<div class="lit-inplace-existing" style="left:'+(ecx*100).toFixed(2)+'%;top:'+(ecy*100).toFixed(2)+'%"><div class="lit-inplace-existing-md">'+inplaceTextHtml(ov.text)+'</div></div>';
  }else if(blocks.length){
   const pageW=(r.el&&r.el.clientWidth)||700;
   const wrapWpx=Math.max(20,pageW*(rect[2]-rect[0]));
   inner='<div class="lit-inplace-blocks">'+blocks.map(function(item){
    const b=item.b,bi=item.idx,isPara=blockIsParagraph(b);
    const cx=(b.box[0]+b.box[2])/2*100,cy=(b.box[1]+b.box[3])/2*100;
    const bboxWpx=wrapWpx*(b.box[2]-b.box[0]);
    let maxW;
    if(isPara){maxW=Math.max(60,Math.min(Math.max(36,wrapWpx-6),Math.max(bboxWpx,wrapWpx*0.6)));}
    else{maxW=Math.max(32,Math.min(Math.max(36,wrapWpx-6),Math.max(bboxWpx*1.35,40)));}
    return '<div class="lit-inplace-block'+(isPara?' is-paragraph':'')+'" data-block-index="'+bi+'" data-block-kind="'+(isPara?'paragraph':'label')+'" style="left:'+cx.toFixed(3)+'%;top:'+cy.toFixed(3)+'%;max-width:'+Math.round(maxW)+'px'+(isPara?';width:'+Math.round(maxW)+'px!important':'')+'" aria-label="译文：'+esc(b.translation)+'" data-text="'+esc(b.translation)+'"><div class="lit-inplace-text" data-raw="'+esc(b.translation)+'">'+esc(b.translation)+'</div></div>';
   }).join("")+'</div>';
  }else{
   inner='<div class="lit-inplace-body">'+inplaceTextHtml(ov.text)+'</div>';
  }
  inner+='<div class="lit-inplace-actions"><button type="button" class="lit-inplace-repair" data-inplace-repair="'+esc(ov.id)+'" title="修复这条译文中的 LaTeX/公式格式并保存">修复格式</button><button type="button" class="lit-inplace-btn" data-inplace-toggle="'+esc(ov.id)+'" title="关闭原位译文，查看原图">关闭译文</button><button type="button" class="lit-inplace-del" data-inplace-delete="'+esc(ov.id)+'" title="删除此原位译文贴片">×</button></div>';
  wrap.innerHTML=inner;
  layer.appendChild(wrap);
  if(isExisting){
   const exmd=wrap.querySelector(".lit-inplace-existing-md");
   if(exmd&&window.ERWMathMarkdown&&typeof window.ERWMathMarkdown.renderInto==="function"){
    window.ERWMathMarkdown.renderInto(exmd,ov.text).catch(function(){if(exmd.isConnected)exmd.innerHTML=inplaceTextHtml(normalizeInplaceMath(window.ERWMathMarkdown.repair?window.ERWMathMarkdown.repair(ov.text):ov.text))});
   }else if(exmd){exmd.innerHTML=inplaceTextHtml(normalizeInplaceMath(ov.text));try{if(window.ERWRenderLibraries?.renderMath)window.ERWRenderLibraries.renderMath([exmd]).catch(function(){})}catch(e){}}
  }else if(blocks.length){
   wrap.querySelectorAll(".lit-inplace-block").forEach(function(el){
    const txtEl=el.querySelector(".lit-inplace-text");
    const rawTxt=el.dataset.text||"";
    renderInplaceRich(txtEl,rawTxt,function(){});
   });
  }else{
   const body=wrap.querySelector(".lit-inplace-body");
   renderInplaceRich(body,ov.text);
  }
 });
}
function toggleInplace(id){
 if(!S.paper||!S.paper.id)return;
 const st=readInplaceStore(),pid=String(S.paper.id),list=st.papers[pid]||[];
 const ov=list.find(x=>x.id===id);if(!ov)return;
 ov.visible=ov.visible===false;writeInplaceStore(st);paintPending();
 toast(ov.visible?"已显示原位译文":"已关闭原位译文（点「显示译文」可重新打开）");
}
function repairInplace(id){
 if(!S.paper||!S.paper.id)return;
 const st=readInplaceStore(),pid=String(S.paper.id),ov=(st.papers[pid]||[]).find(x=>x.id===id);if(!ov)return;
 const repair=window.ERWMathMarkdown&&window.ERWMathMarkdown.repair?window.ERWMathMarkdown.repair:function(x){return normalizeInplaceMath(x)};
 if(ov.existing||!Array.isArray(ov.blocks)||!ov.blocks.length)ov.text=repair(ov.text||"");
 if(Array.isArray(ov.blocks))ov.blocks.forEach(function(b){if(b&&b.translation)b.translation=repair(b.translation);});
 writeInplaceStore(st);paintPending();toast("已修复译文格式并保存");
}
function deleteInplace(id){
 if(!S.paper||!S.paper.id)return;
 const st=readInplaceStore(),pid=String(S.paper.id);
 st.papers[pid]=(st.papers[pid]||[]).filter(x=>x.id!==id);
 writeInplaceStore(st);paintPending();toast("已删除原位译文贴片");
}
let inplaceDrag=null;
function endInplaceDrag(){
 inplaceDrag=null;document.body.classList.remove("lit-inplace-dragging");
}
document.addEventListener("pointerdown",function(ev){
 const block=ev.target&&ev.target.closest?ev.target.closest(".lit-inplace-block"):null;if(!block)return;
 const wrap=block.closest(".lit-inplace");if(!wrap||wrap.classList.contains("is-hidden"))return;
 ev.preventDefault();ev.stopPropagation();
 const wr=wrap.getBoundingClientRect(),br=block.getBoundingClientRect();
 inplaceDrag={block,wrap,startX:ev.clientX,startY:ev.clientY,centerX:((br.left+br.width/2)-wr.left)/wr.width,centerY:((br.top+br.height/2)-wr.top)/wr.height,wr,moved:false,newCenter:null};
 document.body.classList.add("lit-inplace-dragging");
});
document.addEventListener("pointermove",function(ev){
 if(!inplaceDrag)return;
 const d=inplaceDrag,dx=ev.clientX-d.startX,dy=ev.clientY-d.startY;
 if(Math.abs(dx)+Math.abs(dy)<2)return;
 const nx=Math.max(0,Math.min(1,d.centerX+dx/d.wr.width)),ny=Math.max(0,Math.min(1,d.centerY+dy/d.wr.height));
 d.newCenter={x:nx,y:ny};d.moved=true;
 d.block.style.left=(nx*100)+"%";d.block.style.top=(ny*100)+"%";
});
document.addEventListener("pointerup",function(){
 if(!inplaceDrag)return;
 const d=inplaceDrag;endInplaceDrag();
 if(!d.moved||!d.newCenter||!S.paper||!S.paper.id)return;
 const pid=String(S.paper.id),wid=d.wrap.dataset.inplaceId,bi=+d.block.dataset.blockIndex;
 const st=readInplaceStore(),ov=(st.papers[pid]||[]).find(x=>x.id===wid);
 if(!ov||!Array.isArray(ov.blocks)||!ov.blocks[bi])return;
 const b=ov.blocks[bi],bw=b.box[2]-b.box[0],bh=b.box[3]-b.box[1];
 const cx=Math.max(0,Math.min(1,d.newCenter.x)),cy=Math.max(0,Math.min(1,d.newCenter.y));
 const oldCx=(b.box[0]+b.box[2])/2,oldCy=(b.box[1]+b.box[3])/2;
 b.box=[b.box[0]+(cx-oldCx),b.box[1]+(cy-oldCy),b.box[2]+(cx-oldCx),b.box[3]+(cy-oldCy)];
 writeInplaceStore(st);paintPending();
});
document.addEventListener("pointercancel",function(){endInplaceDrag();});
function exitInplaceMode(){
 S.inplaceMode=false;S.area=false;S.areaIntent="capture";exitAreaOverlay();S.pending=null;paintPending();toolbar();
}
function renderInplaceBar(){
 const bar=q("#lit-inplace-bar");if(!bar)return;
 if(!S.inplaceMode){if(!bar.hidden){bar.hidden=true;bar.innerHTML=""}return}
 bar.hidden=false;
 const n=paperInplace().length;
 const sig=String(n)+"|"+String(!!S.area);
 if(bar.dataset.sig===sig)return;bar.dataset.sig=sig;
 bar.innerHTML='<span class="lit-inplace-bar-label">原位翻译模式 · 已添加 '+n+' 个贴片</span><span class="lit-inplace-bar-hint">可拖动/调整译文块；继续框选添加下一处，Esc 退出</span><div class="lit-inplace-bar-actions"><button type="button" class="primary-btn" id="lit-inplace-add-next" title="继续框选下一处图片区域添加贴片（Alt+I）"'+(S.area?' disabled':'')+'>＋框选添加</button><button type="button" class="ghost-btn" id="lit-inplace-exit" title="退出原位翻译模式（Esc）">退出原译</button></div>';
 const add=q("#lit-inplace-add-next",bar);if(add)add.onclick=function(){if(!S.area)armArea("inplace")};
 const ex=q("#lit-inplace-exit",bar);if(ex)ex.onclick=exitInplaceMode;
}
function startInplaceTranslation(){
 if(!S.pdf||!S.paper)return;
 if(S.inplaceMode){if(!S.area)armArea("inplace");return;}
 if(!(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){toast("多模态未开启：可在 设置 → Agent / LLM 开启「多模态 / 截图识别」",true);return}
 S.inplaceMode=true;toolbar();armArea("inplace");
}
async function createInplaceTranslation(pending,fallbackText){
 if(!pending||pending.multi){toast("原位翻译仅支持单页图片/区域，请框选单页内容",true);return;}
 if(!S.paper||!S.paper.id)return;
 const pid=String(S.paper.id),page=+pending.page||1,rects=(pending.rects||[]).map(r=>r.slice());
 if(!rects.length){toast("未选到有效区域，请重新框选",true);return;}
 const id="ip-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,6);
 const temp={id,page,rects,text:"AI 正在识别图片中的文字并翻译…",createdAt:Date.now(),visible:true,pending:true};
 const st=readInplaceStore();st.papers[pid]=(st.papers[pid]||[]).concat([temp]);writeInplaceStore(st);
 S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();toolbar();
 try{
  const url=await areaImageDataUrl(pending,1600,2400,.9);
  if(!url)throw new Error("无法截取所选区域");
  const gridUrl=await makeInplaceGridImage(url);
  const instr="请对这张图片/图表做文字识别并翻译为中文：图中叠加了淡蓝色 0-1000 坐标网格（横向与纵向每 100 一格，标有数字），请借助网格定位。请把内容分为两类，只输出严格 JSON（不要 Markdown 代码块或解释）：{\"blocks\":[{\"type\":\"paragraph\",\"box\":[x1,y1,x2,y2],\"text\":\"原文整段\",\"translation\":\"整段中文译文\"},{\"type\":\"label\",\"box\":[x1,y1,x2,y2],\"text\":\"短标签原文\",\"translation\":\"短标签译文\"}]}。规则：① 整段文字（图注/说明/多行连续正文/完整句子）必须合并成一个 type=\"paragraph\" 的块：box 为该整段文字的整体外接矩形，translation 为该整段完整流畅的中文译文，不要拆成多个块、不要逐词拆分、不要截断，也不必强行压短；② 图内小字/短标签（模块名、状态量、箭头或流程旁注等，通常不超过 20 个字符且不是完整句子）各自单独一个 type=\"label\" 块：box 紧贴原短标签位置，translation 简洁（不超过原文约 1.8 倍）；③ 不要把同一整段文字拆成多个块，不要把多个不相邻短标签合并，也不要给整张图一个大框；④ box 为该处原文字区域在裁剪图中的归一化坐标（0-1000，左上为原点，x 向右 y 向下）；数学公式/符号如需 LaTeX 请用 $...$ 包裹标准 LaTeX（如 $\\hat{x}_{t|t}$），否则用 Unicode；不要输出未用 $ 包裹的裸 LaTeX 命令，不要英文括号注释；保留模型名/缩写；按整段优先、标签随后从上到下从左到右排序。";
  const d=await api("/api/agent/assist",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"custom",text:"",instruction:instr,image:gridUrl||url})});
  let content=String(d&&d.content||"").trim();
  if(!content)throw new Error("AI 没有返回译文");
  let blocks=parseInplaceBlocks(content);
  let displayText=content;
  if(blocks.length){
   displayText=blocks.map(function(b){return (b.text?b.text+" → ":"")+b.translation}).join("\n");
   try{if(window.ERWReadingArchive&&window.ERWReadingArchive.cleanResult){displayText=window.ERWReadingArchive.cleanResult({action:"translate",result:displayText});blocks.forEach(function(b){if(b.translation)b.translation=window.ERWReadingArchive.cleanResult({action:"translate",result:b.translation});});}}catch(e){}
  }else{
   try{if(window.ERWReadingArchive&&window.ERWReadingArchive.cleanResult)displayText=window.ERWReadingArchive.cleanResult({action:"translate",result:displayText});}catch(e){}
  }
  const st2=readInplaceStore(),l2=st2.papers[pid]||[],cur=l2.find(x=>x.id===id);
  if(cur){cur.text=displayText;cur.blocks=blocks;cur.pending=false;cur.visible=true;cur.updatedAt=Date.now();}
  if(!writeInplaceStore(st2))throw new Error("本地存储空间不足，无法保存原位译文");
  paintPending();
  const wasMode=S.inplaceMode;
  toolbar();
  toast(wasMode?"已贴回原位；可拖动/关闭贴片，继续点「＋继续原译」或 Alt+I 添加下一处，Esc 退出":"原位译文已贴回原位置；可拖动文字块微调位置、右下角调整大小，点右上角「关闭译文」查看原图");
 }catch(e){
  let fallbackUsed=false;
  if(fallbackText){
   const stf=readInplaceStore(),lf=stf.papers[pid]||[],curf=lf.find(x=>x.id===id);
   if(curf){curf.text=fallbackText;curf.blocks=[];curf.pending=false;curf.visible=true;curf.updatedAt=Date.now();}
   if(writeInplaceStore(stf)){paintPending();toast("已用现有译文贴回原位（未能取得文字块坐标）");fallbackUsed=true;}
  }
  if(!fallbackUsed){
   const st3=readInplaceStore();st3.papers[pid]=(st3.papers[pid]||[]).filter(x=>x.id!==id);writeInplaceStore(st3);paintPending();
   toast("原位翻译失败："+String(e&&e.message||e),true);
  }
  toolbar();
 }
}
let inplaceExistDrag=null;
document.addEventListener("pointerdown",function(ev){
 if(ev.button!==0&&ev.pointerType==="mouse")return;
 const el=ev.target&&ev.target.closest?ev.target.closest(".lit-inplace-existing"):null;if(!el)return;
 const wrap=el.closest(".lit-inplace");if(!wrap||wrap.classList.contains("is-hidden"))return;
 ev.preventDefault();ev.stopPropagation();
 const wr=wrap.getBoundingClientRect();
 inplaceExistDrag={el,wrap,wr,startX:ev.clientX,startY:ev.clientY,cx:(parseFloat(el.style.left)||50)/100,cy:(parseFloat(el.style.top)||50)/100,newC:null,moved:false};
 document.body.classList.add("lit-inplace-dragging");
});
document.addEventListener("pointermove",function(ev){
 if(!inplaceExistDrag)return;
 const d=inplaceExistDrag,dx=ev.clientX-d.startX,dy=ev.clientY-d.startY;
 if(Math.abs(dx)+Math.abs(dy)<2)return;
 const nx=Math.max(0,Math.min(1,d.cx+dx/d.wr.width)),ny=Math.max(0,Math.min(1,d.cy+dy/d.wr.height));
 d.newC={x:nx,y:ny};d.moved=true;
 d.el.style.left=(nx*100).toFixed(2)+"%";d.el.style.top=(ny*100).toFixed(2)+"%";
});
document.addEventListener("pointerup",function(){
 if(!inplaceExistDrag)return;
 const d=inplaceExistDrag;inplaceExistDrag=null;document.body.classList.remove("lit-inplace-dragging");
 if(!d.moved||!d.newC||!S.paper||!S.paper.id)return;
 const pid=String(S.paper.id),wid=d.wrap.dataset.inplaceId;
 const st=readInplaceStore(),ov=(st.papers[pid]||[]).find(x=>x.id===wid);
 if(!ov)return;ov.center=[d.newC.x,d.newC.y];writeInplaceStore(st);paintPending();
});
document.addEventListener("pointercancel",function(){inplaceExistDrag=null;document.body.classList.remove("lit-inplace-dragging");});
function unionInplaceRects(rects){
 let x1=1,y1=1,x2=0,y2=0,n=0;
 (rects||[]).forEach(function(r){if(Array.isArray(r)&&r.length>=4&&[r[0],r[1],r[2],r[3]].every(v=>Number.isFinite(+v))){x1=Math.min(x1,+r[0]);y1=Math.min(y1,+r[1]);x2=Math.max(x2,+r[2]);y2=Math.max(y2,+r[3]);n++;}});
 return n&&x2>x1&&y2>y1?[x1,y1,x2,y2]:null;
}
function splitExistingTextForParts(text,n){
 const clean=String(text||"").trim();if(n<=1)return [clean];
 if(!clean)return Array(n).fill("");
 const groups=clean.split(/\n{2,}/).map(x=>x.trim()).filter(Boolean);
 const units=groups.length>=n?groups:clean.split(/\n/).map(x=>x.trim()).filter(Boolean);
 if(units.length<n)return [clean].concat(Array(n-1).fill(""));
 const out=Array.from({length:n},()=>[]);let total=units.reduce((a,b)=>a+b.length,0),acc=0,idx=0;
 units.forEach(function(u){const mid=(acc+u.length/2)/Math.max(1,total);idx=Math.max(idx,Math.min(n-1,Math.floor(mid*n)));out[idx].push(u);acc+=u.length;});
 return out.map(function(a){return a.join(groups.length>=n?"\n\n":"\n")});
}
function createInplaceFromExisting(pending,text){
 if(!pending||!S.paper||!S.paper.id)return false;
 const rect=unionInplaceRects(pending.rects||[]);const t=String(text||"").trim();
 if(!rect||!t)return false;
 const pid=String(S.paper.id),id="ip-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,6);
 const ov={id,page:+pending.page||1,rects:[rect],text:t,blocks:[],existing:true,center:[0.5,0.5],visible:true,createdAt:Date.now(),pending:false};
 const st=readInplaceStore();st.papers[pid]=(st.papers[pid]||[]).concat([ov]);
 if(!writeInplaceStore(st)){toast("本地存储空间不足，无法保存原位译文",true);return false;}
 S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();toolbar();
 return true;
}
document.addEventListener("erw-lit-inplace-from-record",function(ev){
 const d=ev.detail||{};if(!S.pdf||!S.paper||!S.paper.id)return;
 let parts=(d.parts&&d.parts.length)?d.parts:[{page:+d.page,rects:d.rects||[]}];
 parts=parts.map(function(p){return {page:+p.page||1,rects:(p.rects||[]).filter(r=>Array.isArray(r)&&r.length>=4).map(r=>r.slice())}}).filter(p=>p.rects.length);
 if(!parts.length){toast("这条记录没有可用于贴回原位的原文图片区域（文字翻译没有选框位置）",true);return;}
 const text=String(d.text||"").trim();
 if(!text){toast("这条记录没有可贴回的现有译文",true);return;}
 const chunks=splitExistingTextForParts(text,parts.length);
 let done=0;
 parts.forEach(function(part,i){if(chunks[i]&&createInplaceFromExisting({page:part.page,rects:part.rects},chunks[i]))done++;});
 if(done)toast(parts.length>1&&done<parts.length?"现有译文已按原文区域贴回 "+done+" 处（未重新翻译）":"已用现有译文贴回原位（未重新翻译）");
 else toast("现有译文贴回失败",true);
});
function clearShotsAndPending(){S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();const a=assist();if(a&&a.clearSource)a.clearSource();toolbar();}
function toggleMultiShot(){const a=assist();if(!a)return;const st=a.state?a.state():{};if(st.busy)return;if(st.multiMode){exitMultiAndClear();}else{if(S.inplaceMode){S.inplaceMode=false;S.area=false;exitAreaOverlay();S.pending=null;}if(a.startMulti)a.startMulti();armArea("capture");}}
function exitMultiAndClear(){S.area=false;S.areaIntent="capture";exitAreaOverlay();S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();const a=assist();if(a&&a.exitMulti)a.exitMulti();toolbar();}
document.addEventListener("erw-lit-multishot-done",function(){S.pending=null;S.locate=null;S.activeRecordId=null;paintPending();toolbar();});
function viewShotPayload(){
 const parts=viewportDataUrls(2),d=viewportDataUrl();
 if(!d&&!parts.length)return null;
 const p=S.current||1,vr=viewportRectNormalized();
 return {data:d||parts[0],parts:parts,meta:{kind:"view",page:p,pages:[p],rects:vr,parts:[{page:p,rects:vr}],text:""}};
}
function shotTranslatePage(){
 if(!S.pdf||!S.paper)return;
 if(!(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){toast("多模态未开启：可在 设置 → Agent / LLM 开启「多模态 / 截图识别」",true);return}
 const cap=viewShotPayload();if(!cap){toast("当前页尚未渲染完成，请稍候再试",true);return}
 const a=assist();if(!a){toast(ASSIST_MISSING,true);return}
 withAssist(function(x){try{x.useImage&&x.useImage(cap.data,cap.parts,cap.meta);x.run&&x.run("translate",{})}catch(e){toast(e?.message||String(e),true)}});
}
function appendViewShot(){ /* v261218 · 把当前可见区域追加进多图队列（只截取不立刻翻译，可翻页继续加） */
 if(!S.pdf||!S.paper)return;
 if(!(window.ERWVisionEnabled?window.ERWVisionEnabled():false)){toast("多模态未开启：可在 设置 → Agent / LLM 开启「多模态 / 截图识别」",true);return}
 const cap=viewShotPayload();if(!cap){toast("当前页尚未渲染完成，请稍候再试",true);return}
 const a=assist();if(!a){toast(ASSIST_MISSING,true);return}
 const meta=Object.assign({},cap.meta,{appendShots:true});
 withAssist(function(x){try{x.useImage&&x.useImage(cap.data,undefined,meta)}catch(e){toast(e?.message||String(e),true)}});
}
let shotTraySig="";
function renderShotTray(st){
 const tray=q("#lit-shot-tray");if(!tray)return;
 const shots=Array.isArray(st.shots)?st.shots:[];
 const multi=!!st.multiMode;
 if(!shots.length&&!multi){if(!tray.hidden){tray.hidden=true;tray.innerHTML=""}shotTraySig="";return}
 const busy=!!st.busy;
 const sig=shots.map(function(s){const m=s.meta||{};return String((s.url||"").length)+":"+String((s.url||"").slice(-18))+":"+(m.page||"")+":"+(m.kind||"")}).join("|")+"|"+busy+"|"+multi;
 if(sig===shotTraySig)return;shotTraySig=sig;
 tray.hidden=false;
 const thumbs=shots.map(function(s,i){
  const m=s.meta||{};const pg=(m.pages&&m.pages.length)?m.pages.join("、P"):(m.page||"");
  return '<div class="lit-shot-thumb" title="第 '+(i+1)+' 张 · P'+esc(pg)+' · '+esc(m.kind||"截图")+'"><img src="'+esc(s.url||"")+'" alt="截图'+(i+1)+'"><span class="lit-shot-idx">'+(i+1)+'</span><button type="button" data-shot-remove="'+i+'" title="移除这张截图"'+(busy?' disabled':'')+'>×</button></div>';
 }).join("");
 const countHtml=shots.length
  ?'<span class="lit-shot-count">多图队列 '+shots.length+' 张<small>按添加顺序上下拼接 · Alt+Enter 合成</small></span>'
  :'<span class="lit-shot-count">多图截图模式<small>连续框选多段（可跨页、避开图片），Alt+Enter 合成 · Alt+M 退出</small></span>';
 const thumbsHtml=shots.length?('<div class="lit-shot-thumbs">'+thumbs+'</div>'):'<div class="lit-shot-thumbs lit-shot-empty">尚未添加截图，请先框选/截取第一段</div>';
 const exitBtn=multi?'<button type="button" class="ghost-btn" data-shot-exit title="退出多图截图模式并清空队列（Alt+M）"'+(busy?' disabled':'')+'>退出多图</button>':'';
 tray.innerHTML=countHtml+thumbsHtml+'<div class="lit-shot-actions"><button type="button" data-shot-add="area" title="在 PDF 上框选一个区域加入队列（Alt+B，可跨页多次框选，避开图片）"'+(busy?' disabled':'')+'>＋框选区域</button><button type="button" data-shot-add="view" title="把当前可见区域加入队列（Alt+V，可翻页继续添加）"'+(busy?' disabled':'')+'>＋可见区域</button><button type="button" data-shot-add="page" title="把当前整页加入队列（Alt+C）"'+(busy?' disabled':'')+'>＋当前整页</button><button type="button" class="primary-btn" data-shot-run title="把队列里的截图按顺序上下合成为一次翻译（Alt+Enter）"'+(busy||!shots.length?' disabled':'')+'>合成翻译</button><button type="button" class="ghost-btn" data-shot-clear title="清空当前多图队列（Alt+Delete）"'+(busy||!shots.length?' disabled':'')+'>清空</button>'+exitBtn+'</div>';
 qa("[data-shot-remove]",tray).forEach(function(b){b.onclick=function(){const a=assist();if(a&&a.removeShot)a.removeShot(+b.dataset.shotRemove)}});
 qa("[data-shot-add]",tray).forEach(function(b){b.onclick=function(){const k=b.dataset.shotAdd;if(k==="area")armArea("capture");else if(k==="view")appendViewShot();else if(k==="page")captureCurrentPage()}});
 const run=q("[data-shot-run]",tray);if(run)run.onclick=function(){topAiAction("translate")};
 const clr=q("[data-shot-clear]",tray);if(clr)clr.onclick=clearShotsAndPending;
 const exit=q("[data-shot-exit]",tray);if(exit)exit.onclick=exitMultiAndClear;
}
document.addEventListener("keydown",e=>{
 const mod=e.ctrlKey||e.metaKey,key=String(e.key||"").toLowerCase();
 if(mod&&!e.altKey&&key==="c"&&S.pending?.kind==="text"&&!isTypingTarget(document.activeElement)){e.preventDefault();copyPendingText();return}
 if(mod&&!e.altKey&&key==="z"&&S.paper&&!isTypingTarget(document.activeElement)){e.preventDefault();undo();return}
 if(mod&&!e.altKey&&(key==="="||key==="+")&&S.pdf&&!isTypingTarget(document.activeElement)){e.preventDefault();zoom(.15);return}
 if(mod&&!e.altKey&&(key==="-"||key==="_")&&S.pdf&&!isTypingTarget(document.activeElement)){e.preventDefault();zoom(-.15);return}
 if(e.key==="Escape"&&(S.pending||S.area||S.locate||S.activeRecordId||S.noteActiveId||q("#lit-note-pop")||S.inplaceMode)){ /* v261009 · Esc 同步清空悬浮 Agent 选区 chip；v261218 同时清除原文标记高亮/关闭笔记弹层 */
  const hadArea=S.area;S.pending=null;S.area=false;S.locate=null;S.activeRecordId=null;S.figureTarget=null;S.inplaceMode=false;closeNotePopover(true);exitAreaOverlay();paintPending();toolbar();
  if(hadArea&&S.areaResolver){const rs=S.areaResolver;S.areaResolver=null;rs("")}
  document.dispatchEvent(new CustomEvent("erw-lit-selection",{detail:{kind:"",page:S.current||1,length:0}}));
  return;
 }
 if(!readerVisible()||isTypingTarget(document.activeElement))return;
 if(e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){
  const stNow=(assist()&&typeof assist().state==="function")?assist().state():{};
  if(key==="t"){e.preventDefault();aiShortcut("translate")}
  else if(key==="s"){e.preventDefault();aiShortcut("summarize")}
  else if(key==="o"){e.preventDefault();aiShortcut("organize")}
  else if(key==="p"){e.preventDefault();aiShortcut("polish")}
  else if(key==="m"){e.preventDefault();toggleMultiShot()}
  else if(key==="i"){e.preventDefault();if(S.inplaceMode){if(!S.area)startInplaceTranslation()}else if(stNow.multiMode){toast("多图模式中请先退出多图，再使用原位翻译（Alt+I）",true)}else{startInplaceTranslation()}}
  else if(key==="b"){e.preventDefault();armArea("capture")}
  else if(key==="v"){e.preventDefault();appendViewShot()}
  else if(key==="c"){e.preventDefault();captureCurrentPage()}
  else if(key==="x"){if(stNow.multiMode){e.preventDefault();toast("多图模式中请用 Alt+B / Alt+V / Alt+C 添加截图，Alt+Enter 合成翻译",true)}else{e.preventDefault();shotTranslatePage()}}
  else if(key==="r"){if(stNow.multiMode){e.preventDefault();toast("多图模式中请用 Alt+B 框选区域，Alt+Enter 合成翻译",true)}else{e.preventDefault();armArea("translate")}}
  else if(key==="n"){e.preventDefault();startNoteMark()}
  else if(key==="h"){if(S.pending&&!S.pending.multi){e.preventDefault();commit("highlight")}}
  else if(key==="u"){if(S.pending&&!S.pending.multi){e.preventDefault();commit("underline")}}
  else if(key==="l"){if(S.pending&&!S.pending.multi){e.preventDefault();commit("strikeout")}}
  else if(key==="enter"){if(stNow.multiMode||(stNow.shots&&stNow.shots.length)){e.preventDefault();topAiAction("translate")}}
  else if(key==="delete"||key==="backspace"){if(stNow.hasImage||stNow.multiMode){e.preventDefault();clearShotsAndPending()}}
 }
}); /* v261216 · 阅读区快捷键：Alt+X 截图翻译 / Alt+R 框选翻译（避开微信 Alt+A 截图冲突） / Alt+C 截取当前页 / Alt+T/S/O/P 翻译·总结·整理·润色 */
document.addEventListener("erw-lit-assist-state",()=>{try{toolbar();paintPending()}catch(e){}}); /* 助手截图/忙碌状态变化 → 刷新上方工具栏按钮 */
})();

/* 文献笔记面板 · 插件 litnote v1.1.0
 *
 * 两块 UI：
 *  ① **阅读区「笔记」tab**（`ERWPanels.readerTab`，v261009.12 新扩展点）——
 *     从核心阅读器 `web/literature.js` 原样搬出（textarea + 保存 + 插入图片 + AI 整理）。
 *     阅读器只负责把 tab 排进右侧 tab 行，并传入上下文 `{paper, refreshList, aiPolish}`。
 *  ② 没有导航页：这个插件不占侧栏（它是阅读区的一部分 + 两个 AI 工具）。
 *
 * 数据面走**插件自己的路由**（`/api/plugins/literature-reader/note|note-image`），
 * 后端再经 `core_api.lit_*` 访问核心文献库——插件不直接读 Workspace 下的文件。
 */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  function api(url, opts) {
    var init = Object.assign({}, opts || {}, { headers: { 'Content-Type': 'application/json' } });
    if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
    return (window.erwFetch || fetch)(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error((d && (d.message || d.error)) || ('HTTP ' + r.status));
        return d;
      });
    });
  }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(message, error) {
    if (typeof window.ERWToast === 'function') { window.ERWToast(message, error); return; }
    var stack = $('#toast-stack');
    if (!stack) return;
    var el = document.createElement('div');
    el.className = 'toast' + (error ? ' error' : '');
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(function () { el.remove(); }, 3200);
  }
  function insertAtCursor(ta, text) {
    if (!ta) return;
    var s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var e = ta.selectionEnd == null ? s : ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    var p = s + text.length;
    ta.focus();
    ta.setSelectionRange(p, p);
  }

  function renderNote(root, context) {
    var paper = (context && context.paper) || {};
    var paperId = String(paper.id || '');
    if (!paperId) {
      root.innerHTML = '<div class="empty">没有打开中的文献。</div>';
      return;
    }
    root.innerHTML = '<div class="empty">正在读取笔记…</div>';

    api('/api/plugins/literature-reader/note?paper_id=' + encodeURIComponent(paperId))
      .then(function (d) {
        root.innerHTML = '<textarea class="lit-note" data-ln-note placeholder="Markdown 文献笔记…（与知识库条目正文同源，文献编辑器里看到的是同一份）">'
          + esc(d.content || '') + '</textarea>'
          + '<div class="lit-note-actions"><span>与知识库条目正文同源 · Ctrl+S 保存</span>'
          + '<span style="display:flex;gap:6px">'
          + '<button type="button" class="secondary-btn" data-ln-img title="上传图片到笔记图片目录，并在光标处插入 Markdown 图片引用">插入图片</button>'
          + '<input type="file" data-ln-img-file accept="image/png,image/jpeg,image/webp" hidden>'
          + '<button type="button" class="secondary-btn" data-ln-ai title="把当前笔记交给 AI 整理润色，结果在 AI 面板确认后写入">AI 整理</button>'
          + '<button class="primary-btn" data-ln-save>保存笔记</button>'
          + '</span></div>';

        var ta = $('[data-ln-note]', root);
        var save = function () {
          return api('/api/plugins/literature-reader/note', {
            method: 'POST', body: { paper_id: paperId, content: ta.value },
          }).then(function () {
            toast('笔记已保存');
            if (context && typeof context.refreshList === 'function') context.refreshList();   /* 左栏摘要取自同一份正文 */
          }).catch(function (e) { toast('保存失败：' + e.message, true); });
        };
        $('[data-ln-save]', root).onclick = save;
        ta.addEventListener('keydown', function (e) {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
        });

        var imgBtn = $('[data-ln-img]', root);
        var imgFile = $('[data-ln-img-file]', root);
        imgBtn.onclick = function () { imgFile.click(); };
        imgFile.onchange = async function () {
          var f = imgFile.files && imgFile.files[0];
          imgFile.value = '';
          if (!f) return;
          var old = imgBtn.textContent;
          imgBtn.disabled = true;
          imgBtn.textContent = '上传中…';
          try {
            var dataUrl = await new Promise(function (res, rej) {
              var r = new FileReader();
              r.onload = function () { res(String(r.result)); };
              r.onerror = function () { rej(new Error('读取图片失败')); };
              r.readAsDataURL(f);
            });
            var out = await api('/api/plugins/literature-reader/note-image', {
              method: 'POST', body: { paper_id: paperId, data_url: dataUrl },
            });
            insertAtCursor(ta, '![' + (out.filename || '图片') + '](' + (out.path || '') + ')');
          } catch (e) {
            toast(e && e.message ? e.message : String(e), true);
          } finally {
            imgBtn.disabled = false;
            imgBtn.textContent = old;
          }
        };
        $('[data-ln-ai]', root).onclick = function () {
          if (context && typeof context.aiPolish === 'function') context.aiPolish(ta.value);
          else toast('当前阅读器不支持把笔记交给 AI 整理', true);
        };
      })
      .catch(function (e) {
        root.innerHTML = '<div class="empty danger">读取笔记失败：' + esc(e.message) + '</div>';
      });
  }

  if (window.ERWPanels) {
    window.ERWPanels.register({
      id: 'literature-reader-notes',
      label: '文献笔记',
      readerTab: {
        id: 'notes',
        label: '笔记',
        title: '文献笔记（由插件 litnote 提供：与知识库条目正文同源）',
        render: function (container, context) { renderNote(container, context); },
      },
    });
  }
})();


/* reader-assist · 阅读区 AI 对照助手（v261216 改版：工具上移到 PDF 工具栏，右侧只保留「对照」译文查看/本地译文库）
 *
 * 归属：本插件 = 阅读区 AI 工具的执行层 + 「对照」tab（结果查看、原文/译文对照、本地译文库、记入笔记）。
 *       LLM 调用仍走内核 `POST /api/agent/assist`；文献笔记读写走内核 `/api/literature/<id>/note`。
 *
 * 两个接缝：
 *   ① `window.ERWPanels.readerTab`（内核）——把「对照」这个 tab 贡献给阅读区；工具按钮在上方 PDF 工具栏；
 *   ② `window.ERWReaderAssist`（阅读区插件提供的公开接口）——工具栏按钮把动作派发给本助手：
 *        run(action, {text?, image?, meta?, instruction?}) / fromNote(text) / useImage(dataUrl, parts?, meta?)
 *      阅读区在派发前先切到 `tabId`，本助手只负责执行并保存结果。
 *
 * 本地译文库：localStorage `erw.lit.translations.v1`，每篇最多 30 条；每条保存译文（LaTeX 渲染前已规范为 $/$$ + 正确命令）、
 * 来源类型/页码/动作标签、原文文字或原文缩略图（截图类）、是否已记入笔记；可打自定义标签、上下条/库内切换、定位原文、
 * 删除、单条或全部按页顺序整理进文献笔记（结构化 Markdown 块，不重复追加）。
 */
(function () {
  'use strict';

  var q = function (s, r) { return (r || document).querySelector(s); };
  var qa = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  function api(url, opts) {
    var init = Object.assign({}, opts || {}, { headers: { 'Content-Type': 'application/json' } });
    if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
    return (window.erwFetch || fetch)(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.message || d.error || ('HTTP ' + r.status));
        return d;
      });
    });
  }
  function toast(msg, bad) {
    if (typeof window.ERWToast === 'function') { try { window.ERWToast(msg, bad); return; } catch (e) {} }
    var stack = q('#toast-stack'); if (!stack) return;
    var el = document.createElement('div');
    el.className = 'toast' + (bad ? ' error' : '');
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(function () { el.remove(); }, 3200);
  }

  var TAB_ID = 'compare';
  var A = { text: '', image: '', parts: [], shots: [], multiMode: false, srcMeta: null, result: '', error: '', busy: false, busyLabel: '', instruction: '', recordId: '', origOpen: true, libOpen: null };
  var CTX = null, ROOT = null;
  var LABELS = { translate: 'AI 翻译中…', summarize: 'AI 总结中…', organize: 'AI 整理中…', polish: 'AI 润色笔记中…', custom: 'AI 处理中…' };
  var STORE_KEY = 'erw.lit.translations.v1';

  function paper() { return (CTX && CTX.paper) || null; }
  function paperId() { var p = paper(); return p && p.id ? String(p.id) : ''; }
  function selection() { try { return (CTX && CTX.selection && CTX.selection()) || {}; } catch (e) { return {}; } }
  function selectionText() { var s = selection(); return s && s.kind === 'text' ? String(s.text || '') : ''; }
  function sourceInfo() { try { return (CTX && CTX.sourceInfo && CTX.sourceInfo()) || {}; } catch (e) { return {}; } }
  function pageNow() { return +sourceInfo().page || 1; }
  function refreshList() { try { CTX && CTX.refreshList && CTX.refreshList(); } catch (e) {} }
  function isActiveTab() { var b = q('#lit-side [data-tab].active'); return !!(b && b.dataset.tab === TAB_ID); }
  function activate() { try { CTX && CTX.activate && CTX.activate(); } catch (e) {} }
  function notifyState() { try { document.dispatchEvent(new CustomEvent('erw-lit-assist-state')); } catch (e) {} }

  function viewMeta() {
    var info = sourceInfo(), p = +info.page || 1, rects = Array.isArray(info.viewRect) ? info.viewRect : [];
    var parts = rects.length ? rects.map(function (r) { return { page: p, rects: [r] }; }) : [{ page: p, rects: [[0, 0, 1, 1]] }];
    return { kind: 'view', page: p, pages: [p], rects: rects, parts: parts, text: '' };
  }
  function textMeta() {
    var info = sourceInfo(), pend = info && info.pending;
    if (!pend || pend.kind !== 'text') return null;
    var parts = (pend.parts && pend.parts.length) ? pend.parts : [{ page: +pend.page || pageNow(), rects: pend.rects || [] }];
    return { kind: 'text', page: +pend.page || pageNow(), pages: parts.map(function (x) { return +x.page; }), rects: pend.rects || [], parts: parts, text: String(pend.text || '') };
  }
  function noteMeta() { var p = pageNow(); return { kind: 'note', page: p, pages: [p], rects: [], parts: [], text: '' }; }

  /* ---- 本地译文库 ---- */
  function readStore() {
    try { var raw = localStorage.getItem(STORE_KEY); var d = raw ? JSON.parse(raw) : null; return d && d.papers ? d : { papers: {} }; }
    catch (e) { return { papers: {} }; }
  }
  function writeStore(store) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); return true; } catch (e) {}
    try {
      var all = [];
      Object.keys(store.papers).forEach(function (pid) {
        (store.papers[pid] || []).forEach(function (r) { all.push({ pid: pid, id: r.id, ts: r.ts || 0 }); });
      });
      all.sort(function (a, b) { return a.ts - b.ts; });
      var cut = Math.max(1, Math.ceil(all.length * 0.25));
      all.slice(0, Math.min(cut, all.length)).forEach(function (x) {
        var list = (store.papers[x.pid] || []).filter(function (r) { return r.id !== x.id; });
        if (list.length) store.papers[x.pid] = list; else delete store.papers[x.pid];
      });
      localStorage.setItem(STORE_KEY, JSON.stringify(store)); return true;
    } catch (e2) { return false; }
  }
  function paperRecords() { var pid = paperId(); if (!pid) return []; return readStore().papers[pid] || []; }
  function isManualOrder(pid) {
    var key = pid || paperId(); var st = readStore();
    return !!(key && st.manualOrder && st.manualOrder[key]);
  }
  function orderedRecords() {
    var list = paperRecords().slice();
    if (isManualOrder()) return list; /* 手动排序：localStorage 数组顺序即展示顺序 */
    return list.sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.ts || 0) - (b.ts || 0)); });
  }
  function moveRecord(id, dir) {
    var pid = paperId(); if (!pid) return;
    var st = readStore(); if (!st.papers || !Array.isArray(st.papers[pid])) return;
    var list = st.papers[pid].slice();
    if (!(st.manualOrder && st.manualOrder[pid])) {
      list = list.slice().sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.ts || 0) - (b.ts || 0)); });
    }
    var idx = list.findIndex(function (r) { return r.id === id; }); if (idx < 0) return;
    var swap = dir === 'up' ? idx - 1 : idx + 1; if (swap < 0 || swap >= list.length) return;
    var tmp = list[swap]; list[swap] = list[idx]; list[idx] = tmp;
    st.papers[pid] = list;
    st.manualOrder = Object.assign({}, st.manualOrder || {}); st.manualOrder[pid] = true;
    if (!writeStore(st)) { toast('保存顺序失败：本地存储空间不足', true); return; }
    scheduleAutoArchive(); paint();
  }
  function resetRecordOrder() {
    var pid = paperId(); if (!pid) return;
    var st = readStore(); if (!st.papers || !Array.isArray(st.papers[pid])) return;
    st.papers[pid] = st.papers[pid].slice().sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.ts || 0) - (b.ts || 0)); });
    if (st.manualOrder) delete st.manualOrder[pid];
    if (!writeStore(st)) { toast('保存顺序失败：本地存储空间不足', true); return; }
    scheduleAutoArchive(); paint();
  }
  function latestRecord() {
    var list = paperRecords().slice().sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    return list[0] || null;
  }
  function findRecord(id) {
    var list = paperRecords();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function actionTag(action) { return ({ translate: '翻译', summarize: '总结', organize: '整理', polish: '润色', custom: '指令' }[action]) || (action || 'AI'); }
  function sourceTag(kind, multi) { return kind === 'shots' ? '多次截图' : kind === 'page' ? '全文' : kind === 'view' ? '可见区域' : kind === 'area' ? (multi ? '跨页框选' : '框选') : kind === 'text' ? '文字选区' : kind === 'note' ? '笔记' : '待处理'; }
  function pagesTag(rec) { var pages = (rec && rec.pages) || []; if (!pages.length) return ''; return pages.length > 1 ? ('P' + pages[0] + '-' + pages[pages.length - 1]) : ('P' + pages[0]); }
  function recordTags(action, meta) {
    var tags = [actionTag(action)], kind = (meta && meta.kind) || 'view', multi = !!(meta && meta.pages && meta.pages.length > 1);
    tags.push(sourceTag(kind, multi));
    var pg = pagesTag(meta); if (pg) tags.push(pg);
    return tags;
  }
  function shortTime(ts) {
    try { var d = new Date(ts), p2 = function (n) { return (n < 10 ? '0' : '') + n; }; return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()); }
    catch (e) { return ''; }
  }
  function inplaceRecordPartsOf(rec) {
    if (!rec || rec.sourceKind === 'text') return [];
    var m = recordMeta(rec);
    if (!m) return [];
    var rawParts = (Array.isArray(m.parts) && m.parts.length) ? m.parts : [];
    var parts = rawParts.map(function (p) {
      return { page: +p.page || 1, rects: (p.rects || []).filter(function (r) { return Array.isArray(r) && r.length >= 4; }).map(function (r) { return r.slice(); }) };
    }).filter(function (p) { return p.rects.length; });
    if (!parts.length && Array.isArray(m.rects) && m.rects.length) {
      parts = [{ page: +m.page || 1, rects: m.rects.filter(function (r) { return Array.isArray(r) && r.length >= 4; }).map(function (r) { return r.slice(); }) }];
    }
    return parts;
  }
  function recordMeta(rec) {
    if (!rec) return null;
    return {
      id: rec.id || '', kind: rec.sourceKind || 'view', page: +rec.page || 1, pages: (rec.pages || [rec.page || 1]).slice(),
      rects: rec.rects || [], parts: rec.parts || [],
      text: rec.sourceKind === 'text' ? String(rec.sourceText || '') : '',
    };
  }
  /* 原文缩略图：截图类记录存一张 ≤240px 宽的小图，体积可控且能对照原文 */
  function makeThumb(src) {
    return new Promise(function (resolve) {
      if (!src || String(src).indexOf('data:image/') !== 0) { resolve(''); return; }
      try {
        var img = new Image(), done = false;
        var finish = function (v) { if (!done) { done = true; resolve(v); } };
        img.onload = function () {
          try {
            var nw = img.naturalWidth || img.width || 1, nh = img.naturalHeight || img.height || 1;
            var sc = Math.min(1, 240 / nw, 360 / nh);
            var w = Math.max(1, Math.round(nw * sc)), h = Math.max(1, Math.round(nh * sc));
            var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
            cv.getContext('2d').drawImage(img, 0, 0, w, h);
            finish(cv.toDataURL('image/webp', 0.68));
          } catch (e) { finish(''); }
        };
        img.onerror = function () { finish(''); };
        setTimeout(function () { finish(''); }, 1200);
        img.src = src;
      } catch (e) { resolve(''); }
    });
  }
  async function saveRecord(action, label, result) {
    var p = paper(); if (!p || !p.id || !result) return null;
    var meta = A.srcMeta || viewMeta();
    var thumb = '';
    try { if (meta.kind !== 'text' && meta.kind !== 'note') thumb = await makeThumb(A.image || ''); } catch (e) {}
    var store = readStore(), pid = String(p.id), list = store.papers[pid] || [];
    var rec = {
      id: 'tr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), paperId: pid, paperTitle: String(p.title || ''),
      action: action, label: label || '', sourceKind: meta.kind || 'view', page: +meta.page || 1,
      pages: (meta.pages || [meta.page || 1]).slice(), parts: meta.parts || [], rects: meta.rects || [],
      sourceText: String(meta.text || '').slice(0, 6000), result: String(result || ''), userNote: '',
      tags: recordTags(action, meta), tag: '', noted: false, thumb: thumb, ts: Date.now(),
    };
    list.unshift(rec);
    if (list.length > 60) list.length = 60;
    store.papers[pid] = list;
    if (!writeStore(store)) { toast('本地存储空间不足，翻译记录未保存', true); return null; }
    return rec;
  }
  function deleteRecord(id) {
    var pid = paperId(); if (!pid) return;
    var st = readStore();
    st.papers[pid] = (st.papers[pid] || []).filter(function (r) { return r.id !== id; });
    if (!st.papers[pid].length) { delete st.papers[pid]; if (st.manualOrder) delete st.manualOrder[pid]; }
    if (!writeStore(st)) { toast('删除失败', true); return; }
    if (A.recordId === id) A = Object.assign({}, A, { recordId: '', result: '', error: '' });
    paint();
    scheduleAutoArchive();
  }
  function openRecord(id, doLocate) {
    var r = findRecord(id); if (!r) return;
    A = Object.assign({}, A, { recordId: r.id, result: resultForDisplay(r), error: '', busy: false, image: '', parts: [], shots: [], text: '', srcMeta: null, libOpen: false });
    if (doLocate && CTX && CTX.locate) { try { CTX.locate(recordMeta(r)); } catch (e) {} }
    paint();
  }
  function locateRecord(rec) {
    if (!rec || !CTX || !CTX.locate) return;
    try { CTX.locate(recordMeta(rec)); } catch (e) {}
  }

  /* ---- 记入笔记：结构化块，不重复追加 ---- */
  function recordBlock(rec) {
    var latest = (rec && rec.id && findRecord(rec.id)) || rec; rec = latest;
    var tags = (rec.tags || []).concat(rec.tag ? [rec.tag] : []).join('、');
    var head = '### 译文对照 · ' + (pagesTag(rec) || 'P?') + ' · ' + sourceTag(rec.sourceKind, (rec.pages || []).length > 1) + ' · ' + actionTag(rec.action);
    var lines = [head];
    var metaLine = '> 记录时间：' + new Date(rec.ts || Date.now()).toLocaleString() + (tags ? (' · 标签：' + tags) : '');
    lines.push(metaLine);
    if (rec.sourceKind === 'text' && rec.sourceText) lines.push('> 原文：' + String(rec.sourceText).replace(/\r?\n/g, ' ').slice(0, 1200));
    lines.push('');
    lines.push(resultForDisplay(rec).trim());
    var myNote = String(rec.userNote || '').trim();
    if (myNote) { lines.push(''); lines.push('#### 我的笔记'); lines.push(''); lines.push(myNote); }
    return lines.join('\n');
  }
  async function appendRecords(recs) {
    var p = paper(); if (!p || !p.id) return;
    var list = (recs || []).filter(function (r) { return r && r.id && !r.noted; });
    if (!list.length) { toast('没有尚未记入笔记的译文'); return; }
    list.sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.ts || 0) - (b.ts || 0)); });
    try {
      var d = await api('/api/literature/' + encodeURIComponent(p.id) + '/note');
      var cur = String(d.content || '');
      var added = list.map(recordBlock).join('\n\n---\n\n');
      var next = cur.replace(/\s+$/, '') + (cur.trim() ? '\n\n---\n\n' : '') + added + '\n';
      await api('/api/literature/' + encodeURIComponent(p.id) + '/note', { method: 'POST', body: { content: next } });
      var st = readStore(), pid = String(p.id), map = {};
      list.forEach(function (r) { map[r.id] = 1; });
      (st.papers[pid] || []).forEach(function (r) { if (map[r.id]) r.noted = true; });
      writeStore(st);
      toast('已把 ' + list.length + ' 条译文整理进文献笔记');
      refreshList();
      paint();
    } catch (e) { toast('记入笔记失败：' + String((e && e.message) || e), true); }
  }

  /* ---- 公式/渲染 ---- */
  function normalizeMathText(raw) {
    var s = String(raw || ''), slots = [];
    s = s.replace(/```[\s\S]*?```|`[^`\n]*`/g, function (m) { slots.push(m); return '\u0000CODE' + (slots.length - 1) + '\u0000'; });
    s = s.replace(/\\mathal(?![A-Za-z])/g, '\\mathcal').replace(/\\Mathal(?![A-Za-z])/g, '\\mathcal');
    s = s.replace(/\\\[/g, '$$').replace(/\\\]/g, '$$').replace(/\\\(/g, '$').replace(/\\\)/g, '$');
    s = s.replace(/\u0000CODE(\d+)\u0000/g, function (_, i) { return slots[Number(i)] || ''; });
    return s;
  }
  /* v261217 · 清理译文里说明性的英文括号注释：多词英文短语、单个小写英文词一律删除；
     保留全大写缩写/首字母大写专名（Transformer、DreamerV3、GPU、ISS、JAX）、带数字/引用/链接/单位的括号；公式与代码块不动。 */
  function cleanTranslationGlosses(raw) {
    var s = String(raw || ''); if (!s) return '';
    var slots = [];
    s = s.replace(/```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$]*?\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, function (m) {
      slots.push(m); return '\u0000GLOSS' + (slots.length - 1) + '\u0000';
    });
    s = s.replace(/[（(]\s*([A-Za-z][A-Za-z0-9\s'’\-.,/&+]*?)\s*[）)]/g, function (m, inner, offset, whole) {
      var t = inner.trim(); if (!t) return m;
      if (/(?:arxiv|doi|https?:|www\.)|[:\/\\]/.test(t)) return m;
      if (/^arxiv$/i.test(t)) return m;
      if (/\bet\s+al\b/i.test(t) || /\b(?:19|20)\d{2}\b/.test(t)) return m;
      if (/\s/.test(t)) return '';
      if (/^[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)?$/.test(t)) {
        var before = String(whole || '').slice(Math.max(0, offset - 40), offset);
        var escT = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        try { if (before.length >= t.length && new RegExp('(?:^|[^A-Za-z0-9])' + escT + '(?![A-Za-z0-9])', 'i').test(before)) return ''; } catch (e) {}
        return m;
      }
      return '';
    });
    s = s.replace(/\u0000GLOSS(\d+)\u0000/g, function (_, i) { return slots[Number(i)] || ''; });
    return s.replace(/[ \t]{2,}/g, ' ').replace(/\s+([，。；：、])/g, '$1');
  }
  function resultForDisplay(rec) {
    var text = normalizeMathText(String((rec && rec.result) || ''));
    return rec && rec.action === 'translate' ? cleanTranslationGlosses(text) : text;
  }
  /* v261218 · 持久化归档：译文/我的笔记/原文笔记写入文献条目的受管 Markdown 区块（含可恢复 JSON 备份与图片附件） */
  var ARCHIVE_START = '<!-- erw-reading-archive:start -->';
  var ARCHIVE_END = '<!-- erw-reading-archive:end -->';
  var ARCHIVE_DATA_RE = /<!--\s*erw-reading-archive:data\s+([A-Za-z0-9+/=]+)\s*-->/;
  var archiveBusy = false, autoArchiveTimer = null;
  function b64encodeUtf8(str) {
    var bytes = new TextEncoder().encode(String(str || '')), bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function b64decodeUtf8(b64) {
    var bin = atob(String(b64 || '')), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function workspaceFileUrl(path) {
    return path ? '/workspace-file/' + String(path).split('/').map(encodeURIComponent).join('/') : '';
  }
  function annotationFigures(a) {
    var out = [];
    (Array.isArray(a && a.points) ? a.points : []).forEach(function (p) { if (p && p.figure && p.figure.page) out.push(p.figure); });
    return out;
  }
  function recordFiguresHtml(view) {
    var figs = (view && Array.isArray(view.figures)) ? view.figures.filter(function (f) { return f && f.page; }) : [];
    if (!figs.length) return '';
    return figs.map(function (f) {
      var src = f.preview_path ? workspaceFileUrl(f.preview_path) : (f.thumb || '');
      return '<span class="lit-fig-chip" data-rec-fig-id="' + esc(f.id || '') + '">' + (src ? '<img src="' + esc(src) + '" alt="关联图位">' : '') + '<span class="lit-fig-label">P.' + f.page + ' 图位</span><button type="button" data-rec-fig-locate="' + esc(f.id || '') + '" title="定位到原文图片位置">定位</button><button type="button" class="danger" data-rec-fig-remove="' + esc(f.id || '') + '" title="取消关联这张图片">×</button></span>';
    }).join('');
  }
  function archiveRecordMd(rec, idx) {
    var tags = (rec.tags || []).concat(rec.tag ? [rec.tag] : []).join('、');
    var lines = ['#### 记录 ' + (idx + 1) + ' · ' + (pagesTag(rec) || 'P?') + ' · ' + sourceTag(rec.sourceKind, (rec.pages || []).length > 1) + ' · ' + actionTag(rec.action)];
    lines.push('> 记录时间：' + new Date(rec.ts || Date.now()).toLocaleString() + (tags ? (' · 标签：' + tags) : ''));
    if (rec.sourceKind === 'text' && rec.sourceText) lines.push('> 原文：' + String(rec.sourceText).replace(/\r?\n/g, ' ').slice(0, 1200));
    if (rec.thumbPath) lines.push('![原文截图](' + rec.thumbPath + ')');
    (rec.figures || []).forEach(function (f) { if (f && f.preview_path) lines.push('![关联图位 P.' + f.page + '](' + f.preview_path + ')'); });
    lines.push('');
    lines.push(resultForDisplay(rec).trim());
    var myNote = String(rec.userNote || '').trim();
    if (myNote) { lines.push(''); lines.push('**我的笔记**'); lines.push(''); lines.push(myNote); }
    lines.push('');
    return lines.join('\n');
  }
  function buildArchiveBlock(pid, records, notes, manualOrder) {
    var archivedAt = new Date().toISOString();
    var lines = [ARCHIVE_START, '## 文献阅读归档（自动维护）', '', '> 本区块由文献阅读工作区自动维护（更新于 ' + new Date().toLocaleString() + '）。译文、我的笔记、原文笔记均保存在此；可在阅读区点「从归档恢复」找回本地译文库。请勿手动删除本区块的标记注释。', '', '### 译文与我的笔记', ''];
    var sortedRecords = (records || []).slice();
    if (sortedRecords.length) sortedRecords.forEach(function (r, i) { lines.push(archiveRecordMd(r, i)); });
    else { lines.push('（暂无译文记录）', ''); }
    var noteList = (notes || []).filter(function (a) { return a && a.type === 'note'; }).slice().sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.no || 0) - (b.no || 0)); });
    if (noteList.length) {
      lines.push('### 原文笔记标记', '');
      noteList.forEach(function (a) {
        lines.push('#### 原文笔记 · P' + a.page + (a.no ? (' · #' + a.no) : '') + (a.updated_at ? (' · ' + new Date(a.updated_at).toLocaleString()) : ''));
        if (a.selection_kind === 'area') lines.push('> 原文选区：' + String(a.text || '区域截图'));
        else if (a.text) lines.push('> 原文：' + String(a.text).replace(/\r?\n/g, ' ').slice(0, 800));
        if (a.preview_path) lines.push('![原文选区](' + a.preview_path + ')');
        annotationFigures(a).forEach(function (f) { if (f.preview_path) lines.push('![原文笔记关联图位 P.' + f.page + '](' + f.preview_path + ')'); });
        lines.push('');
        lines.push(String(a.comment || '（未填写笔记）').trim());
        lines.push('');
      });
    }
    var snapshot = {
      v: 1, paperId: pid, archivedAt: archivedAt, manualOrder: !!manualOrder,
      records: (records || []).map(function (r) { var o = Object.assign({}, r); delete o.thumb; return o; }),
      notes: noteList.map(function (a) { return { id: a.id, no: a.no, page: a.page, text: a.text || '', comment: a.comment || '', selection_kind: a.selection_kind || 'text', preview_path: a.preview_path || '', points: a.points || [], created_at: a.created_at || '', updated_at: a.updated_at || '' }; }),
    };
    lines.push('<!-- erw-reading-archive:data ' + b64encodeUtf8(JSON.stringify(snapshot)) + ' -->');
    lines.push(ARCHIVE_END);
    return lines.join('\n');
  }
  async function ensureRecordThumbFile(rec, pid) {
    if (rec.thumbPath) return rec.thumbPath;
    if (!rec.thumb || String(rec.thumb).indexOf('data:image/') !== 0) return '';
    try {
      var d = await api('/api/plugins/literature-reader/note-image', { method: 'POST', body: { paper_id: pid, data_url: rec.thumb } });
      if (d && d.path) { rec.thumbPath = d.path; return d.path; }
    } catch (e) {}
    return '';
  }
  async function archivePaper(silent) {
    if (archiveBusy) { if (!silent) toast('正在归档中，请稍候…'); return null; }
    var p = paper(); if (!p || !p.id) { if (!silent) toast('没有打开中的文献', true); return null; }
    archiveBusy = true;
    try {
      var pid = String(p.id);
      var st = readStore(), records = orderedRecords();
      var anyThumb = false;
      for (var i = 0; i < records.length; i++) {
        if (!records[i].thumbPath && records[i].thumb) {
          var savedPath = await ensureRecordThumbFile(records[i], pid);
          if (savedPath) anyThumb = true;
        }
      }
      if (anyThumb) {
        var stThumb = readStore();
        (stThumb.papers[pid] || []).forEach(function (r) { var f = records.find(function (x) { return x.id === r.id; }); if (f && f.thumbPath && !r.thumbPath) r.thumbPath = f.thumbPath; });
        writeStore(stThumb);
      }
      var anns = [];
      try { anns = await api('/api/literature/' + encodeURIComponent(pid) + '/annotations'); } catch (e) { anns = []; }
      var notes = (Array.isArray(anns) ? anns : []).filter(function (a) { return a && a.type === 'note'; });
      var d = await api('/api/plugins/literature-reader/note?paper_id=' + encodeURIComponent(pid));
      var content = String((d && d.content) || '');
      var block = buildArchiveBlock(pid, records, notes, isManualOrder(pid));
      var si = content.indexOf(ARCHIVE_START), ei = content.indexOf(ARCHIVE_END);
      var next;
      if (si >= 0 && ei > si) next = content.slice(0, si) + block + content.slice(ei + ARCHIVE_END.length);
      else { var base = content.replace(/\s+$/, ''); next = base + (base ? '\n\n' : '') + block + '\n'; }
      await api('/api/plugins/literature-reader/note', { method: 'POST', body: { paper_id: pid, content: next } });
      var st2 = readStore(), list2 = st2.papers[pid] || [], now = Date.now();
      list2.forEach(function (r) { r.noted = true; r.archivedAt = now; });
      writeStore(st2);
      if (silent) {
        var ab = document.getElementById('lit-rec-archive');
        if (ab && list2.length && list2.every(function (r) { return !!r.archivedAt; })) ab.textContent = '更新归档';
      }
      refreshList();
      if (!silent) toast('已归档 ' + list2.length + ' 条译文与 ' + notes.length + ' 条原文笔记到文献笔记（可随时恢复）');
      return { records: list2.length, notes: notes.length };
    } catch (e) {
      if (!silent) toast('归档失败：' + String((e && e.message) || e), true);
      return null;
    } finally { archiveBusy = false; }
  }
  function mergeArchivedRecords(pid, data) {
    var st = readStore(), list = (st.papers[pid] || []).slice(), byId = {};
    list.forEach(function (r) { byId[r.id] = r; });
    var added = 0, updated = 0;
    (data.records || []).forEach(function (r) {
      if (!r || !r.id) return;
      if (byId[r.id]) {
        var cur = byId[r.id], ch = false;
        if (!String(cur.userNote || '').trim() && String(r.userNote || '').trim()) { cur.userNote = r.userNote; ch = true; }
        if (!cur.thumbPath && r.thumbPath) { cur.thumbPath = r.thumbPath; cur.thumb = workspaceFileUrl(r.thumbPath); ch = true; }
        if (!cur.archivedAt && r.archivedAt) { cur.archivedAt = r.archivedAt; ch = true; }
        if (ch) updated++;
      } else {
        var copy = Object.assign({}, r); delete copy.thumb;
        if (copy.thumbPath) copy.thumb = workspaceFileUrl(copy.thumbPath);
        copy.noted = true; list.push(copy); byId[copy.id] = copy; added++;
      }
    });
    if (added || updated) {
      if (data.manualOrder) {
        var order = {}; (data.records || []).forEach(function (r, i) { if (r && r.id) order[r.id] = i; });
        list.sort(function (a, b) {
          var ia = (a.id in order) ? order[a.id] : 1e9, ib = (b.id in order) ? order[b.id] : 1e9;
          if (ia !== ib) return ia - ib;
          return (b.ts || 0) - (a.ts || 0);
        });
        st.manualOrder = Object.assign({}, st.manualOrder || {}); st.manualOrder[pid] = true;
      } else {
        list.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
        if (st.manualOrder) delete st.manualOrder[pid];
      }
      st.papers[pid] = list.slice(0, 200);
      if (!writeStore(st)) throw new Error('本地存储空间不足');
    }
    return { added: added, updated: updated };
  }
  async function restoreFromArchive(showToast) {
    var p = paper(); if (!p || !p.id) return null;
    var pid = String(p.id);
    try {
      var d = await api('/api/plugins/literature-reader/note?paper_id=' + encodeURIComponent(pid));
      var m = String((d && d.content) || '').match(ARCHIVE_DATA_RE);
      if (!m) { if (showToast) toast('这篇文献的笔记里还没有归档区块，请先点「归档入库」', true); return null; }
      var data = JSON.parse(b64decodeUtf8(m[1]));
      if (!data || !Array.isArray(data.records)) throw new Error('归档数据格式不正确');
      var r = mergeArchivedRecords(pid, data);
      if (showToast) toast('已从工作区归档恢复译文记录：新增 ' + r.added + ' 条，合并 ' + r.updated + ' 条');
      return r;
    } catch (e) { if (showToast) toast('恢复失败：' + String((e && e.message) || e), true); return null; }
  }
  async function restoreAllFromArchives() {
    var all = await api('/api/literature?page_size=200');
    var items = Array.isArray(all.items) ? all.items : [];
    var totalRestored = 0, totalUpdated = 0, papers = 0, idx = 0;
    async function worker() {
      while (idx < items.length) {
        var p = items[idx++];
        try {
          var d = await api('/api/plugins/literature-reader/note?paper_id=' + encodeURIComponent(p.id));
          var m = String((d && d.content) || '').match(ARCHIVE_DATA_RE);
          if (!m) continue;
          var data = JSON.parse(b64decodeUtf8(m[1]));
          if (!data || !Array.isArray(data.records)) continue;
          var r = mergeArchivedRecords(String(p.id), data);
          if (r.added || r.updated) papers++;
          totalRestored += r.added; totalUpdated += r.updated;
        } catch (e) {}
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, items.length || 1) }, worker));
    return { restored: totalRestored, updated: totalUpdated, papers: papers, totalPapers: items.length };
  }
  function scheduleAutoArchive() {
    clearTimeout(autoArchiveTimer);
    autoArchiveTimer = setTimeout(function () {
      var act = document.querySelector('#lit-side [data-tab].active');
      if (act && act.dataset.tab === 'notes') return; /* 用户正在编辑整篇文献笔记时不要自动覆盖 */
      if (!paper()) return;
      archivePaper(true);
    }, 1500);
  }
  document.addEventListener("erw-lit-note-changed", scheduleAutoArchive);
  document.addEventListener("erw-lit-figure-add", function (ev) {
    var d = ev.detail || {}; if (!d.recordId || !d.figure) return;
    var p = paper(); if (!p || !p.id) return;
    var st = readStore(), list = st.papers[String(p.id)] || [], r = list.find(function (x) { return x.id === d.recordId; });
    if (!r) return;
    r.figures = Array.isArray(r.figures) ? r.figures.slice() : [];
    r.figures.push(d.figure);
    if (!writeStore(st)) { toast('保存图片位置失败：本地存储空间不足', true); return; }
    scheduleAutoArchive(); paint();
  });
  window.ERWReadingArchive = { restoreAll: restoreAllFromArchives, cleanResult: function (rec) { return resultForDisplay(rec); } };
  function mdLite(s) {
    var lines = String(s || '').split(/\r?\n/), out = '', inList = false, inCode = false;
    var inline = function (t) { return esc(t).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>'); };
    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i], t = raw.replace(/\s+$/, '');
      if (t.trim().indexOf('```') === 0) { if (inList) { out += '</ul>'; inList = false; } out += inCode ? '</code></pre>' : '<pre><code>'; inCode = !inCode; continue; }
      if (inCode) { out += esc(raw) + '\n'; continue; }
      var h = t.match(/^(#{1,6})\s+(.*)$/);
      if (h) { if (inList) { out += '</ul>'; inList = false; } out += '<h4>' + inline(h[2]) + '</h4>'; continue; }
      var li = t.match(/^\s*[-*·]\s+(.*)$/);
      if (li) { if (!inList) { out += '<ul>'; inList = true; } out += '<li>' + inline(li[1]) + '</li>'; continue; }
      if (!t.trim()) { if (inList) { out += '</ul>'; inList = false; } continue; }
      if (inList) { out += '</ul>'; inList = false; }
      out += '<p>' + inline(t) + '</p>';
    }
    if (inList) out += '</ul>';
    if (inCode) out += '</code></pre>';
    return out;
  }

  /* ---- 对照视图 + 本地译文库 ---- */
  async function paint() {
    notifyState();
    var root = ROOT || q('#lit-side-body'); if (!root) return;
    var a = A;
    var recs = orderedRecords();
    var rec = a.recordId ? findRecord(a.recordId) : null;
    var busy = !!a.busy, err = String(a.error || '');
    var view = rec;
    if (!view && !busy && !err && a.result) {
      view = { id: '', action: 'custom', sourceKind: (a.srcMeta && a.srcMeta.kind) || 'view', page: (a.srcMeta && a.srcMeta.page) || 1, pages: (a.srcMeta && a.srcMeta.pages) || [1], tags: [], tag: '', ts: Date.now(), noted: false, thumb: '', sourceText: (a.srcMeta && a.srcMeta.text) || '', result: a.result };
    }
    var idx = rec ? recs.findIndex(function (r) { return r.id === rec.id; }) : -1;
    var allArchived = recs.length > 0 && recs.every(function (r) { return !!r.archivedAt; });
    var manualOrder = isManualOrder();
    var libItems = recs.map(function (r, ri) {
      var rtags = (r.tags || []).concat(r.tag ? [r.tag] : []).map(function (t) { return '<span class="lit-ai-hist-tag">' + esc(t) + '</span>'; }).join('');
      var brief = resultForDisplay(r).replace(/\s+/g, ' ').trim().slice(0, 90);
      var moveBtns = '<span class="lit-ai-hist-move">'
        + '<button type="button" data-rec-move="up" data-rec-id="' + esc(r.id) + '" title="上移"' + (ri === 0 ? ' disabled' : '') + ' aria-label="上移">↑</button>'
        + '<button type="button" data-rec-move="down" data-rec-id="' + esc(r.id) + '" title="下移"' + (ri === recs.length - 1 ? ' disabled' : '') + ' aria-label="下移">↓</button></span>';
      return '<div class="lit-ai-hist-item' + (r.id === (view && view.id) ? ' active' : '') + '">'
        + '<button type="button" class="lit-ai-hist-open" data-rec-open="' + esc(r.id) + '" title="点击查看译文并定位原文"><span class="lit-ai-hist-tags">' + rtags + '</span>'
        + '<span class="lit-ai-hist-meta">' + esc(shortTime(r.ts) + ' · ' + actionTag(r.action) + (r.noted ? ' · 已记笔记' : '') + ((r.userNote && String(r.userNote).trim()) ? ' · ✎ 有笔记' : '')) + '</span>'
        + '<span class="lit-ai-hist-brief">' + esc(brief || '(空译文)') + '</span></button>'
        + moveBtns
        + '<button type="button" class="lit-ai-hist-del" data-rec-del="' + esc(r.id) + '" title="删除这条本地记录">×</button></div>';
    }).join('');
    var libOpen = a.libOpen != null ? !!a.libOpen : !view;
    var sortBar = manualOrder ? '<div class="lit-ai-hist-sortbar"><span>已手动排序，可用 ↑ ↓ 调整</span><button type="button" class="lit-ai-hist-sort-reset" id="lit-rec-sort-reset" title="恢复按页排序">恢复按页排序</button></div>' : '';
    var libHtml = '<details class="lit-ai-hist lit-compare-lib" id="lit-compare-lib"' + (libOpen ? ' open' : '') + '>'
      + '<summary>本地译文库（' + recs.length + '，' + (manualOrder ? '手动排序' : '按页排序') + '）</summary>'
      + sortBar
      + (recs.length ? '<div class="lit-ai-hist-list">' + libItems + '</div>' : '<div class="lit-ai-src-empty" style="margin-top:6px">暂无记录；翻译完成后会自动按页保存到本地，并带上来源与页码标签。</div>')
      + '</details>';
    var html = '<div class="lit-compare">' + libHtml;
    if (busy) {
      html += '<div class="lit-compare-view"><div class="lit-ai-result busy">' + esc(a.busyLabel || 'AI 处理中…') + '</div></div>';
    } else if (err && !view) {
      html += '<div class="lit-compare-view"><div class="lit-ai-result err">' + esc(err) + '</div></div>';
    } else if (view) {
      var tags = (view.tags || []).concat(view.tag ? [view.tag] : []);
      var chips = tags.map(function (t) { return '<span class="lit-ai-hist-tag">' + esc(t) + '</span>'; }).join('');
      if (view.userNote && String(view.userNote).trim()) chips += '<span class="lit-ai-hist-tag lit-note-chip">✎ 有笔记</span>';
      var srcLabel = sourceTag(view.sourceKind, (view.pages || []).length > 1) + (pagesTag(view) ? (' · ' + pagesTag(view)) : '');
      var origHtml;
      if (view.thumb) origHtml = '<img class="lit-compare-thumb" src="' + esc(view.thumb) + '" alt="原文截图">';
      else if (view.sourceKind === 'text' && view.sourceText) origHtml = '<blockquote>' + esc(view.sourceText.slice(0, 1600)) + (view.sourceText.length > 1600 ? '…' : '') + '</blockquote>';
      else origHtml = '<div class="lit-compare-nosrc">这条记录没有保存原文截图或文字，点「定位原文」可回到 PDF 对应页面查看。</div>';
      html += '<div class="lit-compare-view">'
        + '<div class="lit-compare-head"><span class="lit-ai-chip">' + esc(actionTag(view.action) + ' · ' + srcLabel) + '</span>'
        + '<span class="lit-compare-time">' + esc(shortTime(view.ts)) + '</span>'
        + '<span class="lit-ai-hist-tags">' + chips + '</span>'
        + '<span class="lit-compare-nav"><button type="button" id="lit-rec-prev"' + (idx > 0 ? '' : ' disabled') + ' title="上一条译文（并按原文页定位）">‹ 上一条</button><button type="button" id="lit-rec-next"' + (idx >= 0 && idx < recs.length - 1 ? '' : ' disabled') + ' title="下一条译文（并按原文页定位）">下一条 ›</button></span></div>'
        + '<div class="lit-compare-tools">'
        + '<input id="lit-ai-tag" placeholder="给这条译文打标签，如：摘要 / Introduction" value="' + esc(view.tag || '') + '"><button type="button" class="ghost-btn" id="lit-ai-tag-save" title="保存/清除标签（回车也可）">保存标签</button>'
        + '<button type="button" class="secondary-btn" id="lit-rec-copy" title="复制译文 Markdown">复制</button>'
        + (view.id ? '<button type="button" class="primary-btn" id="lit-rec-archive" title="把这篇文献的全部译文、我的笔记与原文笔记写入文献笔记的归档区块（可重复更新，不会重复追加）">' + (allArchived ? '更新归档' : '归档入库') + '</button>'
          + '<button type="button" class="ghost-btn" id="lit-rec-restore" title="从这篇文献笔记的归档区块恢复本地译文库（清缓存后也可找回）">从归档恢复</button>'
          + '<button type="button" class="ghost-btn danger" id="lit-rec-del" title="删除这条本地译文记录">删除</button>' : '')
        + '<button type="button" class="ghost-btn" id="lit-rec-locate" title="滚动 PDF 到原文并高亮来源区域">定位原文</button>'
        + '<button type="button" class="ghost-btn" id="lit-rec-inplace" title="把这条翻译按文字位置贴回原文对应区域">贴回原位</button>'
        + '</div>'
        + '<details class="lit-compare-orig" id="lit-compare-orig"' + (a.origOpen ? ' open' : '') + '><summary>原文对照 · ' + esc(srcLabel) + '</summary><div class="lit-compare-orig-body">' + origHtml + '</div></details>'
        + '<section class="lit-mynote" id="lit-mynote"><div class="lit-mynote-head"><strong>✎ 我的笔记</strong><span class="lit-mynote-state" id="lit-mynote-state">' + (view.id ? '自动保存' : '生成结果后可写笔记') + '</span></div><textarea id="lit-rec-mynote" rows="3" placeholder="写下对这段原文/译文的笔记、疑问或要点…（自动保存，记入笔记时会一并写入）"' + (view.id ? '' : ' disabled') + '>' + esc(view.userNote || '') + '</textarea>' + (view.id ? '<div class="lit-mynote-figs" id="lit-rec-figures">' + recordFiguresHtml(view) + '</div><div class="lit-mynote-tools"><button type="button" class="ghost-btn" id="lit-rec-fig-add" title="在原文 PDF 上框选与这条笔记相关的图片/图表位置">＋关联图片位置</button><span class="lit-mynote-fig-hint">可框选原文中的图片/图表；点击「定位」跳回原图位置</span></div>' : '') + '</section>'
        + '<div class="lit-ai-result" id="lit-ai-out"></div>'
        + '</div>';
    } else {
      html += '<div class="lit-compare-view"><div class="lit-compare-empty">在上方工具栏选中文字或点击截图工具，再点「翻译 / 总结 / 整理 / 润色」；<br>译文会完整显示在这里，并与原始页面/文字上下对照。<br>本地译文库会按页保存，可随时回看原文与对比。</div></div>';
    }
    html += '</div>';
    root.innerHTML = html;

    var out = q('#lit-ai-out');
    if (out && view) {
      var rendered = resultForDisplay(view);
      if (window.ERWMathMarkdown && typeof window.ERWMathMarkdown.renderInto === 'function') {
        try { await window.ERWMathMarkdown.renderInto(out, rendered); }
        catch (e) { out.innerHTML = mdLite(rendered); try { if (window.ERWRenderLibraries?.renderMath) await window.ERWRenderLibraries.renderMath([out]); } catch (e2) {} }
      } else if (window.ERWMarkdown && typeof window.ERWMarkdown.renderInto === 'function') {
        try { await window.ERWMarkdown.renderInto(out, rendered); }
        catch (e) { out.innerHTML = mdLite(rendered); try { if (window.ERWRenderLibraries?.renderMath) await window.ERWRenderLibraries.renderMath([out]); } catch (e2) {} }
      } else {
        out.innerHTML = mdLite(rendered);
        try { if (window.ERWRenderLibraries?.renderMath) await window.ERWRenderLibraries.renderMath([out]); } catch (e2) {}
      }
    }

    var prevBtn = q('#lit-rec-prev'); if (prevBtn) prevBtn.onclick = function () { if (rec && idx > 0) openRecord(recs[idx - 1].id, true); };
    var nextBtn = q('#lit-rec-next'); if (nextBtn) nextBtn.onclick = function () { if (rec && idx >= 0 && idx < recs.length - 1) openRecord(recs[idx + 1].id, true); };
    var cp = q('#lit-rec-copy');
    if (cp) cp.onclick = async function () {
      try { await navigator.clipboard.writeText(resultForDisplay(view)); cp.textContent = '已复制'; setTimeout(function () { if (cp) cp.textContent = '复制'; }, 900); } catch (e) {}
    };
    var archBtn = q('#lit-rec-archive'); if (archBtn) archBtn.onclick = async function () { var r = await archivePaper(false); if (r) paint(); };
    var restoreBtn = q('#lit-rec-restore'); if (restoreBtn) restoreBtn.onclick = async function () { var r = await restoreFromArchive(true); if (r) paint(); };
    var delBtn = q('#lit-rec-del'); if (delBtn) delBtn.onclick = function () { if (rec) deleteRecord(rec.id); };
    var locBtn = q('#lit-rec-locate'); if (locBtn) locBtn.onclick = function () { locateRecord(view); };
    var ipRecBtn = q('#lit-rec-inplace');
    if (ipRecBtn) {
      var ipParts = inplaceRecordPartsOf(view);
      if (!view || !view.id || !ipParts.length) {
        ipRecBtn.disabled = true;
        ipRecBtn.title = '这条记录没有可用于贴回原位的图片选框区域（文字翻译没有选框位置）';
      } else if (view.sourceKind === 'text') {
        ipRecBtn.disabled = true;
        ipRecBtn.title = '文字翻译没有图片选框位置，无法贴回原位';
      } else {
        ipRecBtn.title = ipParts.length > 1
          ? '把这条翻译按 ' + ipParts.length + ' 处原文区域分别贴回原位（多页/多次截图逐区域贴回）'
          : '把这条翻译按图中文字位置贴回原文对应位置';
        ipRecBtn.onclick = function () {
          var m = recordMeta(view);
          document.dispatchEvent(new CustomEvent('erw-lit-inplace-from-record', { detail: { page: m.page, pages: m.pages, rects: m.rects, parts: ipParts, text: resultForDisplay(view) } }));
        };
      }
    }
    var myNoteEl = q('#lit-rec-mynote');
    if (myNoteEl && view && view.id) {
      var myNoteState = q('#lit-mynote-state');
      var myNoteTimer = null, myNoteDirty = false;
      var setMyNoteState = function (t) { if (myNoteState) myNoteState.textContent = t; };
      var saveMyNote = function () {
        clearTimeout(myNoteTimer); myNoteTimer = null;
        if (!myNoteDirty || !view.id) return;
        myNoteDirty = false;
        var v = String(myNoteEl.value || ''), pid = paperId(); if (!pid) return;
        var st = readStore(), list = st.papers[pid] || [], found = false;
        list.forEach(function (r) { if (r.id === view.id) { r.userNote = v; found = true; } });
        if (!found) { setMyNoteState('保存失败'); return; }
        if (writeStore(st)) {
          if (rec) rec.userNote = v;
          if (view) view.userNote = v;
          setMyNoteState('已保存 ' + new Date().toLocaleTimeString().slice(0, 5));
          notifyState(); /* 刷新原图标记上的笔记样式 */
          scheduleAutoArchive();
        } else { myNoteDirty = true; setMyNoteState('保存失败：本地存储空间不足'); }
      };
      myNoteEl.addEventListener('input', function () {
        myNoteDirty = true; setMyNoteState('保存中…');
        clearTimeout(myNoteTimer); myNoteTimer = setTimeout(saveMyNote, 500);
      });
      myNoteEl.addEventListener('blur', function () { if (myNoteDirty) saveMyNote(); });
    }
    var figAdd = q('#lit-rec-fig-add');
    if (figAdd && view && view.id) figAdd.onclick = function () { document.dispatchEvent(new CustomEvent('erw-lit-start-figure', { detail: { kind: 'record', id: view.id } })); };
    qa('[data-rec-fig-locate]').forEach(function (b) {
      b.onclick = function () {
        var f = ((view && view.figures) || []).find(function (x) { return x.id === b.dataset.recFigLocate; });
        if (!f || !CTX || !CTX.locate) return;
        try { CTX.locate({ id: f.id, kind: 'figure', page: +f.page, pages: [+f.page], rects: f.rects || [], parts: [{ page: +f.page, rects: f.rects || [] }] }); } catch (e) {}
      };
    });
    qa('[data-rec-fig-remove]').forEach(function (b) {
      b.onclick = function () {
        var st = readStore(), pid = paperId(), list = st.papers[pid] || [];
        var r = list.find(function (x) { return x.id === view.id; }); if (!r) return;
        r.figures = (r.figures || []).filter(function (x) { return x.id !== b.dataset.recFigRemove; });
        if (!writeStore(st)) { toast('保存失败：本地存储空间不足', true); return; }
        scheduleAutoArchive(); paint();
      };
    });

    function saveTag() {
      if (!view || !view.id) return;
      var pid = paperId(); if (!pid) return;
      var v = String((q('#lit-ai-tag') || {}).value || '').trim();
      var st = readStore(), list = st.papers[pid] || [], found = false;
      list.forEach(function (r) { if (r.id === view.id) { r.tag = v; found = true; } });
      if (!found) return;
      if (writeStore(st)) { toast(v ? '标签已保存' : '标签已清除'); paint(); }
      else toast('保存标签失败：本地存储空间不足', true);
    }
    var tagInput = q('#lit-ai-tag');
    if (tagInput) tagInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); saveTag(); } });
    var tagBtn = q('#lit-ai-tag-save'); if (tagBtn) tagBtn.onclick = saveTag;
    var origEl = q('#lit-compare-orig'); if (origEl) origEl.addEventListener('toggle', function () { A.origOpen = !!origEl.open; });
    var libEl = q('#lit-compare-lib'); if (libEl) libEl.addEventListener('toggle', function () { A.libOpen = !!libEl.open; });
    qa('[data-rec-open]').forEach(function (btn) { btn.onclick = function () { openRecord(btn.dataset.recOpen, true); }; });
    qa('[data-rec-del]').forEach(function (btn) { btn.onclick = function (ev) { ev.stopPropagation(); deleteRecord(btn.dataset.recDel); }; });
    qa('[data-rec-move]').forEach(function (btn) { btn.onclick = function (ev) { ev.stopPropagation(); moveRecord(btn.dataset.recId, btn.dataset.recMove); }; });
    var sortReset = q('#lit-rec-sort-reset'); if (sortReset) sortReset.onclick = function (ev) { ev.preventDefault(); ev.stopPropagation(); resetRecordOrder(); };
  }

  function loadShotImage(url) {
    return new Promise(function (resolve, reject) {
      var im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { reject(new Error('截图读取失败')); };
      im.src = url;
    });
  }
  async function composeShots(shots) {
    var imgs = [];
    for (var i = 0; i < shots.length; i++) imgs.push(await loadShotImage(shots[i].url));
    var maxW = 0;
    imgs.forEach(function (im) { maxW = Math.max(maxW, im.naturalWidth || im.width || 1); });
    var scale = Math.min(1, 1280 / maxW);
    var widths = imgs.map(function (im) { return Math.max(1, Math.round((im.naturalWidth || im.width || 1) * scale)); });
    var heights = imgs.map(function (im) { return Math.max(1, Math.round((im.naturalHeight || im.height || 1) * scale)); });
    var gap = 12, totalH = heights.reduce(function (a, b) { return a + b; }, 0) + gap * (imgs.length - 1);
    if (totalH > 4096) {
      var f = 4096 / totalH;
      widths = widths.map(function (w) { return Math.max(1, Math.round(w * f)); });
      heights = heights.map(function (h) { return Math.max(1, Math.round(h * f)); });
      gap = Math.max(4, Math.round(gap * f));
      totalH = heights.reduce(function (a, b) { return a + b; }, 0) + gap * (imgs.length - 1);
    }
    var outW = Math.max.apply(null, widths.concat([1]));
    var cv = document.createElement('canvas');
    cv.width = outW; cv.height = Math.max(1, totalH);
    var ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    var y = 0;
    for (var k = 0; k < imgs.length; k++) {
      ctx.drawImage(imgs[k], Math.round((outW - widths[k]) / 2), y, widths[k], heights[k]);
      y += heights[k] + gap;
    }
    return { url: cv.toDataURL('image/webp', 0.82), width: outW, height: cv.height };
  }
  function shotsMeta(shots) {
    var pages = [], parts = [];
    shots.forEach(function (s) {
      var m = s.meta || {};
      var ps = (m.pages && m.pages.length) ? m.pages : (m.page ? [m.page] : []);
      ps.forEach(function (p) { p = +p; if (p && pages.indexOf(p) < 0) pages.push(p); });
      var mp = (m.parts && m.parts.length) ? m.parts : (m.page ? [{ page: +m.page, rects: m.rects || [] }] : []);
      mp.forEach(function (pt) { parts.push({ page: +pt.page, rects: (pt.rects || []).slice() }); });
    });
    pages.sort(function (a, b) { return a - b; });
    return { kind: 'shots', page: pages[0] || 1, pages: pages, rects: [], parts: parts, text: '', appendShots: false };
  }

  async function runAssist(action, instruction, label, explicitText) {
    if (A.busy) return;
    if (action === 'translate' && explicitText === undefined && A.image && A.parts && A.parts.length > 1) {
      return runParts('translate', A.parts, label);
    }
    var img = A.image || '';
    var explicit = (typeof explicitText === 'string' && explicitText) ? explicitText : '';
    var meta = A.srcMeta;
    var shots = Array.isArray(A.shots) ? A.shots.slice() : [];
    if (!explicit && shots.length) {
      if (shots.length === 1) {
        img = shots[0].url; meta = shots[0].meta || meta;
      } else {
        try {
          var composed = await composeShots(shots);
          img = composed.url; meta = shotsMeta(shots);
        } catch (e) {
          A = Object.assign({}, A, { result: '', busy: false, recordId: '', error: '多张截图合成失败：' + String((e && e.message) || e) });
          notifyState(); paint(); return;
        }
      }
    }
    var liveText = selectionText();
    var src = img ? '' : (explicit || liveText || A.text || '');
    if (!src && !img) {
      A = Object.assign({}, A, { result: '', busy: false, recordId: '', error: '没有可处理的内容：先在 PDF 中选中文字，或点上方「截图翻译 / 截取当前页 / 框选」后再试。' });
      paint(); return;
    }
    if (img) { if (!meta || (meta.kind !== 'view' && meta.kind !== 'page' && meta.kind !== 'area' && meta.kind !== 'shots')) meta = viewMeta(); }
    else if (!explicit && liveText) { var tm = textMeta(); if (tm) meta = tm; }
    A = Object.assign({}, A, {
      text: src, image: img, srcMeta: meta || null, recordId: '', result: '', error: '', busy: true, libOpen: false,
      instruction: action === 'custom' ? (instruction || A.instruction) : A.instruction,
      busyLabel: LABELS[action] || (label ? 'AI ' + label + '中…' : 'AI 处理中…'),
    });
    notifyState(); paint();
    try {
      var body = { action: action, text: src, instruction: action === 'custom' ? (instruction || A.instruction) : '' };
      if (img) body.image = img;
      var d = await api('/api/agent/assist', { method: 'POST', body: body });
      var content = normalizeMathText(String(d.content || ''));
      if (action === 'translate') content = cleanTranslationGlosses(content);
      var rec = await saveRecord(action, label, content);
      var wasMulti = !!A.multiMode;
      A = Object.assign({}, A, { result: content, error: '', busy: false, recordId: rec ? rec.id : '', libOpen: false });
      if (wasMulti) { A = Object.assign({}, A, { multiMode: false, shots: [], image: '', parts: [], text: '', srcMeta: null }); try { document.dispatchEvent(new CustomEvent('erw-lit-multishot-done')); } catch (e) {} }
      scheduleAutoArchive();
    } catch (e) {
      A = Object.assign({}, A, { error: String((e && e.message) || e), result: '', busy: false, recordId: '' });
    }
    notifyState(); paint();
  }

  async function runParts(action, parts, label) {
    if (A.busy) return;
    A = Object.assign({}, A, { result: '', error: '', busy: true, recordId: '', libOpen: false, busyLabel: (LABELS[action] || 'AI 处理中…') + '（' + parts.length + ' 段并行）' });
    notifyState(); paint();
    try {
      var settled = await Promise.all(parts.map(function (p) {
        return api('/api/agent/assist', { method: 'POST', body: { action: action, text: '', instruction: '', image: p } }).then(
          function (d) { return { ok: true, content: String(d.content || '').trim() }; },
          function (e) { return { ok: false, content: '', error: String((e && e.message) || e) }; }
        );
      }));
      var ok = settled.filter(function (x) { return x.ok && x.content; });
      var bad = settled.filter(function (x) { return !x.ok; });
      if (!ok.length) {
        A = Object.assign({}, A, { error: bad.length ? bad[0].error : 'AI 没有返回内容', result: '', busy: false, recordId: '' });
      } else {
        var joined = normalizeMathText(ok.map(function (x) { return x.content; }).join('\n\n'));
        if (action === 'translate') joined = cleanTranslationGlosses(joined);
        joined += (bad.length ? '\n\n> 注：另有 ' + bad.length + ' 段翻译失败：' + bad[0].error : '');
        var rec = await saveRecord(action, label, joined);
        var wasMulti2 = !!A.multiMode;
        A = Object.assign({}, A, { result: joined, error: '', busy: false, recordId: rec ? rec.id : '', libOpen: false });
        if (wasMulti2) { A = Object.assign({}, A, { multiMode: false, shots: [], image: '', parts: [], text: '', srcMeta: null }); try { document.dispatchEvent(new CustomEvent('erw-lit-multishot-done')); } catch (e) {} }
        scheduleAutoArchive();
      }
    } catch (e) {
      A = Object.assign({}, A, { error: String((e && e.message) || e), result: '', busy: false, recordId: '' });
    }
    notifyState(); paint();
  }

  /* 选区变化只更新「待处理来源」，不打断对照区正在查看的译文 */
  var syncTimer = null;
  function syncSelection() {
    var s = selection();
    if (!s || s.kind !== 'text' || !s.text) return;
    var t = String(s.text);
    if (t === A.text && !A.image) return;
    if (A.busy) return;
    A = Object.assign({}, A, { text: t, image: '', parts: [], shots: [], srcMeta: textMeta() || A.srcMeta });
    notifyState();
  }
  document.addEventListener('erw-lit-selection', function () {
    if (syncTimer) return;
    syncTimer = setTimeout(function () { syncTimer = null; syncSelection(); }, 140);
  });

  document.addEventListener('erw-lit-open-record', function (ev) {
    var id = ev && ev.detail && ev.detail.id; if (!id) return;
    if (!findRecord(id)) return;
    activate(); openRecord(id, true);
  });

  /* ── 注册：阅读区「对照」tab + 助手接缝 ── */
  function mount(rootEl, ctx) {
    ROOT = rootEl; CTX = ctx || null;
    if (A.recordId && !findRecord(A.recordId)) A = Object.assign({}, A, { recordId: '', result: '', error: '' });
    if (!A.recordId && !A.result && !A.busy && !A.error) {
      var latest = latestRecord();
      if (latest) A = Object.assign({}, A, { recordId: latest.id, result: resultForDisplay(latest) });
    }
    paint();
  }
  function attach(ctx) { CTX = ctx || CTX; }
  if (window.ERWPanels) {
    window.ERWPanels.register({
      id: 'literature-reader-compare',
      label: '阅读对照',
      readerTab: { id: TAB_ID, label: '对照', title: '译文对照与本地译文库（AI 工具在上方工具栏）', render: mount },
    });
  } else {
    console.error('[reader-assist] 内核缺少 window.ERWPanels，插件不生效');
  }
  var assistRegistered = false;
  function registerAssist() {
    if (assistRegistered) return true;
    if (!window.ERWReaderAssist || typeof window.ERWReaderAssist.register !== 'function') return false;
    window.ERWReaderAssist.register({
      id: 'literature-reader-ai',
      tabId: TAB_ID,
      attach: attach,
      run: function (action, payload) {
        payload = payload || {};
        activate();
        if (payload.image != null) A = Object.assign({}, A, { image: String(payload.image || ''), parts: [], shots: [], text: payload.image ? '' : A.text, srcMeta: payload.meta || viewMeta() });
        if (payload.text != null) A = Object.assign({}, A, { text: String(payload.text || ''), parts: [], shots: [], image: payload.text ? '' : A.image, srcMeta: payload.meta || { kind: 'text', page: pageNow(), pages: [pageNow()], rects: [], parts: [], text: String(payload.text || '') } });
        if (payload.instruction != null) A = Object.assign({}, A, { instruction: String(payload.instruction || '') });
        return runAssist(action, payload.instruction || '', payload.label || '', payload.text != null ? String(payload.text || '') : undefined);
      },
      fromNote: function (text) {
        var t = String(text || '').trim();
        activate();
        if (!t) { A = Object.assign({}, A, { error: '笔记为空：先写点内容，或回到 PDF 选中段落用「AI 整理」生成。', result: '', busy: false, recordId: '' }); paint(); return; }
        A = Object.assign({}, A, { text: t, image: '', parts: [], shots: [], instruction: '', srcMeta: noteMeta() });
        return runAssist('polish', '', '', t);
      },
      useImage: function (dataUrl, parts, meta) {
        activate();
        if (A.busy) { toast('AI 正在处理中，请稍候再试', true); return; }
        if (meta && meta.appendShots) {
          var shots = Array.isArray(A.shots) ? A.shots.slice() : [];
          shots.push({ url: String(dataUrl || ''), meta: Object.assign({}, meta, { appendShots: false }) });
          if (shots.length > 12) shots = shots.slice(-12);
          A = Object.assign({}, A, { shots: shots, image: '', parts: [], text: '', srcMeta: null });
        } else {
          A = Object.assign({}, A, { image: String(dataUrl || ''), text: '', shots: [], parts: (Array.isArray(parts) && parts.length > 1) ? parts.slice() : [], srcMeta: meta || viewMeta() });
        }
        notifyState(); paint();
      },
      clearSource: function () {
        if (A.busy) return;
        A = Object.assign({}, A, { image: '', parts: [], shots: [], text: '', srcMeta: null });
        notifyState(); paint();
      },
      removeShot: function (idx) {
        if (A.busy) return;
        var list = Array.isArray(A.shots) ? A.shots.slice() : [];
        if (idx < 0 || idx >= list.length) return;
        list.splice(idx, 1);
        A = Object.assign({}, A, { shots: list });
        notifyState(); paint();
      },
      startMulti: function () {
        if (A.busy) return;
        A = Object.assign({}, A, { multiMode: true, shots: [], image: '', parts: [], text: '', srcMeta: null, error: '' });
        notifyState(); paint();
      },
      exitMulti: function () {
        if (A.busy) return;
        A = Object.assign({}, A, { multiMode: false, shots: [], image: '', parts: [], text: '', srcMeta: null });
        notifyState(); paint();
      },
      state: function () {
        var live = selectionText();
        var shotList = Array.isArray(A.shots) ? A.shots : [];
        var hasImage = !!A.image || shotList.length > 0;
        var hasText = !!A.text, label = '';
        if (shotList.length) {
          var pgs = [];
          shotList.forEach(function (s) {
            var m = s.meta || {};
            ((m.pages && m.pages.length) ? m.pages : (m.page ? [m.page] : [])).forEach(function (p) { p = +p; if (p && pgs.indexOf(p) < 0) pgs.push(p); });
          });
          pgs.sort(function (a, b) { return a - b; });
          label = '已截 ' + shotList.length + ' 张' + ((A.multiMode || !pgs.length) ? '' : (' · P' + pgs.join('、P')));
        } else if (hasImage) {
          var m = A.srcMeta || {};
          label = m.kind ? (sourceTag(m.kind, (m.pages || []).length > 1) + (pagesTag(m) ? (' · ' + pagesTag(m)) : '')) : '已截图';
        } else if (live) label = '已选 ' + live.length + ' 字';
        else if (hasText) label = '待处理文字 ' + String(A.text).length + ' 字';
        if (A.multiMode && !shotList.length && !hasImage && !label) label = '多图模式';
        return { hasContent: !!(hasImage || hasText || live), hasImage: hasImage, busy: !!A.busy, busyLabel: A.busyLabel || '', sourceLabel: label, multiMode: !!A.multiMode, shots: shotList.map(function (s) { return { url: s.url, meta: s.meta || {} }; }) };
      },
      busy: function () { return !!A.busy; },
    });
    assistRegistered = true;
    return true;
  }
  if (!registerAssist()) {
    document.addEventListener('DOMContentLoaded', function () {
      if (!registerAssist()) setTimeout(function () {
        if (!registerAssist())
          console.error('[literature-reader] 对照面板未找到 window.ERWReaderAssist（需启用「文献阅读工作区」插件，且内核 ≥ v261009.14）');
      }, 400);
    });
  }
})();

/* v261218 · 统一「阅读笔记」页面：汇总全部文献的「我的笔记」（译文记录）与原文笔记标记，支持搜索、筛选、恢复工作区归档与跳回文献 */
(function () {
  'use strict';
  if (!window.ERWPanels || typeof window.ERWPanels.register !== 'function') return;
  var STORE = 'erw.lit.translations.v1';
  var ANN_CACHE = 'erw.lit.notes.anncache.v1';
  var state = { papers: [], local: [], original: [], query: '', filter: 'all', loading: false, scanning: false, scanDone: 0, scanTotal: 0 };
  var rootEl = null;

  function api(url, opts) {
    var init = Object.assign({}, opts || {}, { headers: { 'Content-Type': 'application/json' } });
    if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
    return (window.erwFetch || fetch)(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error((d && (d.message || d.error)) || ('HTTP ' + r.status));
        return d;
      });
    });
  }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(message, error) {
    if (typeof window.ERWToast === 'function') { window.ERWToast(message, error); return; }
    var stack = document.querySelector('#toast-stack');
    if (!stack) return;
    var el = document.createElement('div');
    el.className = 'toast' + (error ? ' error' : '');
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(function () { el.remove(); }, 3600);
  }
  function readStore() { try { return JSON.parse(localStorage.getItem(STORE) || '{}'); } catch (e) { return {}; } }
  function readCache() { try { return JSON.parse(localStorage.getItem(ANN_CACHE) || 'null'); } catch (e) { return null; } }
  function writeCache(obj) { try { localStorage.setItem(ANN_CACHE, JSON.stringify(obj)); } catch (e) {} }
  function pagesLabel(rec) {
    var pages = (rec && rec.pages && rec.pages.length) ? rec.pages : [rec && rec.page || 1];
    pages = pages.map(Number).filter(Boolean);
    if (!pages.length) return '';
    var uniq = pages.filter(function (p, i) { return pages.indexOf(p) === i; }).sort(function (a, b) { return a - b; });
    if (uniq.length === 1) return 'P' + uniq[0];
    return uniq[0] === uniq[uniq.length - 1] ? 'P' + uniq[0] : 'P' + uniq[0] + '-' + uniq[uniq.length - 1];
  }
  function sourceLabel(kind, multi) {
    return kind === 'shots' ? '多次截图' : kind === 'page' ? '全文' : kind === 'view' ? '可见区域' : kind === 'area' ? (multi ? '跨页框选' : '框选') : kind === 'text' ? '文字选区' : kind === 'note' ? '笔记' : '';
  }
  function shortTime(ts) {
    if (!ts) return '';
    var d = new Date(ts); if (isNaN(d.getTime())) return '';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  async function loadPapers() {
    var all = [], page = 1, total = 0;
    do {
      var d = await api('/api/literature?page_size=200&page=' + page);
      total = Number(d.total || 0);
      (d.items || []).forEach(function (x) { all.push(x); });
      page++;
    } while (all.length < total && page <= 10);
    return all;
  }
  function buildLocalNotes(papers) {
    var map = {}; papers.forEach(function (p) { map[String(p.id)] = p; });
    var st = readStore(), out = [];
    Object.keys(st.papers || {}).forEach(function (pid) {
      var p = map[pid] || { id: pid, title: '未知文献', authors: '', year: '', venue: '' };
      (st.papers[pid] || []).forEach(function (r) {
        var note = String(r.userNote || '').trim(); if (!note) return;
        out.push({ kind: 'translation', id: r.id, paperId: pid, paperTitle: p.title || '未命名文献', authors: p.authors || '', year: p.year || '', venue: p.venue || '', page: +r.page || 1, pages: r.pages || [r.page || 1], sourceKind: r.sourceKind || 'view', action: r.action || 'translate', ts: r.ts || 0, note: note, translation: String(r.result || ''), tags: (r.tags || []).concat(r.tag ? [r.tag] : []), excerpt: String(r.sourceText || '').slice(0, 240), figures: Array.isArray(r.figures) ? r.figures : [], archivedAt: r.archivedAt || 0 });
      });
    });
    return out;
  }
  async function scanAnnotations(papers, onProgress) {
    var out = [], idx = 0;
    async function worker() {
      while (idx < papers.length) {
        var i = idx++; var p = papers[i];
        try {
          var arr = await api('/api/literature/' + encodeURIComponent(p.id) + '/annotations');
          (Array.isArray(arr) ? arr : []).forEach(function (a) {
            if (!a || a.type !== 'note') return;
            var note = String(a.comment || '').trim(); if (!note) return;
            var figs = [];
            (Array.isArray(a.points) ? a.points : []).forEach(function (pt) { if (pt && pt.figure && pt.figure.page) figs.push(pt.figure); });
            out.push({ kind: 'original', id: a.id, paperId: String(p.id), paperTitle: p.title || '未命名文献', authors: p.authors || '', year: p.year || '', venue: p.venue || '', page: +a.page || 1, no: a.no || 0, ts: Date.parse(a.updated_at || a.created_at) || 0, note: note, excerpt: String(a.text || '').slice(0, 240), preview: a.preview_path || '', selectionKind: a.selection_kind || 'text', updatedAt: a.updated_at || a.created_at || '', figures: figs });
          });
        } catch (e) {}
        if (onProgress) onProgress(idx, papers.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, papers.length || 1) }, worker));
    return out;
  }
  function matches(n, q) {
    if (!q) return true;
    var hay = [n.note, n.paperTitle, n.authors, n.year, n.venue, n.excerpt, (n.tags || []).join(' '), 'p' + n.page, n.kind === 'original' ? '原文笔记' : '译文笔记'].join(' ').toLowerCase();
    return q.split(/\s+/).filter(Boolean).every(function (t) { return hay.indexOf(t) >= 0; });
  }
  function renderStats() {
    if (!rootEl) return;
    var el = rootEl.querySelector('#rnotes-stats'); if (!el) return;
    var all = state.local.concat(state.original);
    var total = all.length;
    var papers = {};
    all.forEach(function (n) { if (matches(n, state.query.trim().toLowerCase()) && (state.filter === 'all' || n.kind === state.filter)) papers[n.paperId] = 1; });
    var text = '共 ' + total + ' 条笔记 · 来自 ' + Object.keys(papers).length + ' 篇文献';
    if (state.scanning) text += ' · 正在扫描原文笔记 ' + state.scanDone + '/' + state.scanTotal + '…';
    else if (state.loading) text += ' · 正在读取…';
    el.textContent = text;
  }
  function noteFiguresHtml(n) {
    var figs = (n && Array.isArray(n.figures)) ? n.figures.filter(function (f) { return f && f.page && f.preview_path; }) : [];
    if (!figs.length) return '';
    return '<div class="rnotes-figs">' + figs.map(function (f) {
      var src = '/workspace-file/' + String(f.preview_path).split('/').map(encodeURIComponent).join('/');
      var payload = esc(JSON.stringify({ paperId: n.paperId, figure: f }));
      return '<div class="rnotes-fig"><img src="' + esc(src) + '" alt="关联图片位置"><span class="rnotes-fig-label">P.' + f.page + ' 图位</span><button type="button" class="ghost-btn" data-rn-fig="' + payload + '" title="打开文献并定位到原图这张图片/图表">定位图片</button></div>';
    }).join('') + '</div>';
  }
  function noteCard(n) {
    var kindLabel = n.kind === 'translation' ? '✎ 我的笔记' : '✍ 原文笔记';
    var meta = 'P.' + n.page + (n.kind === 'translation' ? ' · ' + sourceLabel(n.sourceKind, (n.pages || []).length > 1) : (n.no ? ' · #' + n.no : ''));
    var excerpt = n.excerpt ? '<div class="rnotes-excerpt">原文：' + esc(n.excerpt) + '</div>' : '';
    var thumb = n.kind === 'original' && n.preview ? '<img class="rnotes-thumb" src="/workspace-file/' + String(n.preview).split('/').map(encodeURIComponent).join('/') + '" alt="原文选区缩略图">' : '';
    var trans = '';
    if (n.kind === 'translation' && n.translation) {
      var cleaned = n.translation;
      try { if (window.ERWReadingArchive && window.ERWReadingArchive.cleanResult) cleaned = window.ERWReadingArchive.cleanResult({ action: n.action, result: n.translation }); } catch (e) {}
      trans = '<details class="rnotes-trans"><summary>查看对应译文</summary><div class="rnotes-trans-body">' + esc(cleaned) + '</div></details>';
    }
    return '<article class="rnotes-card kind-' + n.kind + '">'
      + '<div class="rnotes-card-head"><span class="rnotes-kind">' + kindLabel + '</span><span class="rnotes-pos">' + esc(meta) + '</span><span class="rnotes-time">' + esc(shortTime(n.ts)) + '</span>'
      + '<span class="rnotes-actions"><button type="button" class="ghost-btn" data-rn-open="' + esc(n.kind) + '" data-rn-paper="' + esc(n.paperId) + '" data-rn-id="' + esc(n.id) + '">' + (n.kind === 'translation' ? '定位到译文' : '查看原文笔记') + '</button></span></div>'
      + '<div class="rnotes-note">' + esc(n.note) + '</div>' + noteFiguresHtml(n) + thumb + excerpt + trans + '</article>';
  }
  function render() {
    if (!rootEl) return;
    var q = state.query.trim().toLowerCase();
    var filtered = state.local.concat(state.original).filter(function (n) {
      if (state.filter !== 'all' && n.kind !== state.filter) return false;
      return matches(n, q);
    });
    var groups = {};
    filtered.forEach(function (n) {
      if (!groups[n.paperId]) groups[n.paperId] = { paperId: n.paperId, title: n.paperTitle, authors: n.authors, year: n.year, venue: n.venue, notes: [] };
      groups[n.paperId].notes.push(n);
    });
    var glist = Object.keys(groups).map(function (k) {
      var g = groups[k];
      g.latest = Math.max.apply(null, g.notes.map(function (n) { return n.ts || 0; }));
      g.notes.sort(function (a, b) { return ((a.page || 1) - (b.page || 1)) || ((a.ts || 0) - (b.ts || 0)); });
      return g;
    }).sort(function (a, b) { return b.latest - a.latest; });
    var box = rootEl.querySelector('#rnotes-results');
    if (box) {
      box.innerHTML = glist.length ? glist.map(function (g) {
        var meta = [g.authors, g.year, g.venue].filter(Boolean).join(' · ');
        return '<section class="rnotes-paper"><header class="rnotes-paper-head"><div><h3>' + esc(g.title) + '</h3><div class="rnotes-paper-meta">' + esc(meta) + (meta ? ' · ' : '') + g.notes.length + ' 条笔记</div></div><button type="button" class="secondary-btn" data-rn-open-paper="' + esc(g.paperId) + '" title="在阅读区打开这篇文献">打开文献</button></header><div class="rnotes-notes">' + g.notes.map(noteCard).join('') + '</div></section>';
      }).join('') : '<div class="rnotes-empty">' + (state.loading || state.scanning ? '正在汇总笔记…' : (state.local.length + state.original.length ? '没有符合搜索/筛选条件的笔记，试试清空搜索词或切换筛选。' : '还没有笔记记录。可在阅读区「对照」页的译文下方写「我的笔记」，或在原文上点「✎ 笔记」添加原文笔记；译文笔记会自动归档到文献笔记，也可点右上角「从工作区归档恢复」找回本地被清理的译文库。')) + '</div>';
    }
    renderStats();
    if (!rootEl) return;
    rootEl.querySelectorAll('[data-rn-open-paper]').forEach(function (b) { b.onclick = function () { openReader(b.dataset.rnOpenPaper, {}); }; });
    rootEl.querySelectorAll('[data-rn-open]').forEach(function (b) {
      b.onclick = function () {
        var kind = b.dataset.rnOpen, pid = b.dataset.rnPaper, id = b.dataset.rnId;
        openReader(pid, kind === 'translation' ? { recordId: id } : { noteId: id });
      };
    });
    rootEl.querySelectorAll('[data-rn-fig]').forEach(function (b) {
      b.onclick = function () {
        try { var d = JSON.parse(b.dataset.rnFig); openFigure(d.paperId, d.figure); } catch (e) {}
      };
    });
  }
  async function ensureLiteratureRoute() {
    if (location.hash === '#literature') return;
    location.hash = '#literature';
    /* 等内核文献列表页完成首次编辑器渲染后再接管，避免异步 renderDocEditor 与阅读区 shell 竞争 */
    for (var i = 0; i < 50; i++) {
      await new Promise(function (r) { setTimeout(r, 60); });
      if (document.querySelector('#main .docs-layout') && document.querySelector('#doc-editor .doc-editor-content')) break;
    }
    await new Promise(function (r) { setTimeout(r, 100); });
  }
  async function openReader(paperId, opts) {
    opts = opts || {};
    try {
      await ensureLiteratureRoute();
      var L = window.ERWLiterature;
      if (!L) { toast('阅读区插件未就绪', true); return; }
      if (opts.recordId && typeof L.openRecord === 'function') { await L.openRecord(paperId, opts.recordId); return; }
      if (opts.noteId && typeof L.openNote === 'function') { await L.openNote(paperId, opts.noteId); return; }
      if (typeof L.openPaper === 'function') { await L.openPaper(paperId); return; }
      await L.start();
    } catch (e) { toast('打开文献失败：' + String((e && e.message) || e), true); }
  }
  async function openFigure(paperId, fig) {
    try {
      await ensureLiteratureRoute();
      var L = window.ERWLiterature;
      if (!L) { toast('阅读区插件未就绪', true); return; }
      if (typeof L.openFigure === 'function') { await L.openFigure(paperId, fig); return; }
      await openReader(paperId, {});
    } catch (e) { toast('定位图片失败：' + String((e && e.message) || e), true); }
  }
  async function loadData(forceScan) {
    if (state.loading) return;
    state.loading = true; render();
    try {
      state.papers = await loadPapers();
      state.local = buildLocalNotes(state.papers);
      var cache = readCache();
      if (cache && Array.isArray(cache.notes)) state.original = cache.notes;
      render();
      var now = Date.now();
      if (!forceScan && cache && cache.ts && (now - cache.ts) < 60000) { state.loading = false; render(); return; }
      state.scanning = true; state.scanDone = 0; state.scanTotal = state.papers.length; renderStats();
      var notes = await scanAnnotations(state.papers, function (done, total) { state.scanDone = done; state.scanTotal = total; renderStats(); });
      state.original = notes;
      writeCache({ ts: Date.now(), notes: notes });
      state.scanning = false; state.loading = false;
      render();
    } catch (e) {
      state.loading = false; state.scanning = false;
      var el = rootEl && rootEl.querySelector('#rnotes-stats');
      if (el) el.textContent = '加载失败：' + String((e && e.message) || e);
    }
  }
  function renderUnified(main) {
    rootEl = main;
    state.query = ''; state.filter = 'all'; state.local = []; state.original = []; state.loading = false; state.scanning = false;
    main.innerHTML = '<div class="rnotes-page">'
      + '<div class="rnotes-head"><div><div class="card-kicker">READING NOTES</div><h2>阅读笔记</h2><p>汇总所有文献中的「我的笔记」与原文笔记标记，按文献分组快速阅读；点击可回到对应文献、译文记录或原文笔记位置。</p></div>'
      + '<div class="rnotes-head-actions"><button type="button" class="secondary-btn" id="rnotes-restore" title="扫描工作区中所有文献笔记的归档区块，把被清理的本地译文库恢复回来">从工作区归档恢复</button><button type="button" class="ghost-btn" id="rnotes-refresh" title="重新读取本地记录并扫描原文笔记">刷新</button></div></div>'
      + '<div class="rnotes-controls"><input class="search-input" id="rnotes-search" placeholder="搜索笔记、文献标题、作者、页码…"><div class="rnotes-filters"><button type="button" data-rn-filter="all" class="active">全部</button><button type="button" data-rn-filter="translation">✎ 我的笔记</button><button type="button" data-rn-filter="original">✍ 原文笔记</button></div></div>'
      + '<div class="rnotes-stats" id="rnotes-stats">正在读取…</div><div class="rnotes-list" id="rnotes-results"></div></div>';
    var search = main.querySelector('#rnotes-search');
    var searchTimer = null;
    if (search) search.addEventListener('input', function () { clearTimeout(searchTimer); searchTimer = setTimeout(function () { state.query = search.value || ''; render(); }, 100); });
    main.querySelectorAll('[data-rn-filter]').forEach(function (b) {
      b.onclick = function () {
        state.filter = b.dataset.rnFilter || 'all';
        main.querySelectorAll('[data-rn-filter]').forEach(function (x) { x.classList.toggle('active', x === b); });
        render();
      };
    });
    var refresh = main.querySelector('#rnotes-refresh'); if (refresh) refresh.onclick = function () { loadData(true); };
    var restore = main.querySelector('#rnotes-restore'); if (restore) restore.onclick = async function () {
      if (!window.ERWReadingArchive || typeof window.ERWReadingArchive.restoreAll !== 'function') { toast('归档恢复接口尚未就绪', true); return; }
      var old = restore.textContent; restore.disabled = true; restore.textContent = '正在扫描工作区归档…';
      try {
        var r = await window.ERWReadingArchive.restoreAll();
        state.papers = await loadPapers();
        state.local = buildLocalNotes(state.papers);
        render();
        toast(r.restored || r.updated ? ('已从工作区归档恢复：新增 ' + r.restored + ' 条译文记录，合并 ' + r.updated + ' 条（涉及 ' + r.papers + ' 篇文献）') : '没有发现可恢复的归档区块（或本地已是最新）');
      } catch (e) { toast('恢复失败：' + String((e && e.message) || e), true); }
      restore.disabled = false; restore.textContent = old;
    };
    loadData(false);
  }
  window.ERWPanels.register({
    id: 'literature-reading-notes',
    group: 'research',
    before: 'graph',
    label: '阅读笔记',
    icon: '✎',
    eyebrow: 'READING NOTES',
    title: '阅读笔记',
    render: function (main) { renderUnified(main); },
  });
})();
