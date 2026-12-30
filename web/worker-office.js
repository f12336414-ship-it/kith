import {escapeHtml as esc} from './markdown.js';
import {workerPortrait} from './worker-avatar.js';

const labels={available:'槽位有余量',busy:'执行槽已满',disabled:'已停用',unconfigured:'连接未配置',unknown:'状态待确认'};
export const modes={general:'通用执行',read_only:'仅限可信只读任务',specialist:'指定角色的受限专项'};
const kinds={'agent-job':'普通任务','workstream-step':'长期任务执行','mission-step':'计划步骤','temp-worker':'临时专项任务',sandbox:'沙箱任务','system-sandbox':'系统沙箱',agent:'普通任务',research:'调研任务'};
export const kindLabel=kind=>kinds[kind]||kind;
export const taskLabels={queued:'排队中',running:'执行中',waiting_approval:'等待确认',needs_human_check:'结果待核实',done:'执行已结束',failed:'失败',cancelled:'已取消',interrupted:'执行中断'};
export const dateText=at=>at&&Number.isFinite(Date.parse(at))?new Date(at).toLocaleString('zh-CN'):'未知';
export function modelLabel(profile,connections){
  if(!profile.model)return '继承任务已选连接';
  const c=connections.find(item=>item.id===profile.model.connectionId);
  if(!c)return '所绑定的连接已不存在';
  const model=profile.model.model;
  const valid=c.models.includes(model)||(c.kind==='acp'&&model==='');
  return [c.name,c.kind==='acp'?'ACP':'API',model||'客户端默认',...(!valid?['模型不在当前配置']:[])].join(' · ');
}
export function pinLabel(pin){return pin?[pin.name||pin.connectionId,pin.model||'客户端默认','连接版本 '+pin.version].join(' · '):'未记录';}
export function capacityLabel(w,schedulerState){
  if(schedulerState==='stopped'&&w.state==='available')return '调度已暂停';
  if(schedulerState!=='running'&&w.state==='available')return '调度状态待核实';
  return labels[w.state]||labels.unknown;
}
/** Capacity is independent from presence: a half-full worker can still take work. */
export function officeState(w){
  const count=Number.isFinite(w.occupiedCount)?w.occupiedCount:null;
  return {status:labels[w.state]||labels.unknown,active:Number.isFinite(w.activeCount)&&w.activeCount>0,count,
    state:Object.hasOwn(labels,w.state)?w.state:'unknown'};
}

// Original, static furniture. The person uses the same deterministic portrait
// as the Worker identity, with the portrait's background removed for this scene.
function deskDrawing(id,active){
  const portrait=workerPortrait(id).match(/<svg[^>]*>([\s\S]*)<\/svg>/)?.[1]||'';
  const face=portrait.replace(/<rect width="72"[^>]*\/>/,'').replace(/<circle cx="53"[^>]*\/>/,'');
  return `<svg class="office-desk-art" viewBox="0 0 246 160" aria-hidden="true" focusable="false">
    <ellipse cx="129" cy="137" rx="105" ry="18" fill="var(--office-shadow)" opacity=".36"/>
    <path d="M27 104 187 83 220 111 62 138Z" fill="var(--office-rug)" stroke="var(--office-rug-edge)" stroke-width="1.4"/>
    <!-- Chair and seated AI character; no motion or inferred activity. -->
    <path d="M134 94v26m-17 9 17-9 22 5m-22-5 2 13" fill="none" stroke="#64748b" stroke-width="3.5" stroke-linecap="round"/>
    <circle cx="117" cy="130" r="4" fill="#475569"/><circle cx="157" cy="126" r="4" fill="#475569"/><circle cx="136" cy="135" r="4" fill="#475569"/>
    <path d="M105 30Q105 23 113 22L145 20Q156 19 157 29L160 79 109 87Z" fill="#354865" stroke="#293951" stroke-width="1.7"/>
    <path d="M112 31Q114 25 120 25L145 23 149 76 115 82Z" fill="#4c6587"/>
    <path d="M104 80 153 74 172 88 123 96Z" fill="#2a3d5a" stroke="#233148" stroke-width="2"/>
    <svg x="86" y="0" width="86" height="86" viewBox="0 0 72 72" focusable="false">${face}</svg>
    <path d="M114 85l19-2-2 33-10 4-10-4Zm21-2 18-2 8 31-10 5-11-5Z" fill="#334964" stroke="#263851" stroke-width="1.5"/>
    <path d="m112 115 15 2-3 9-18-1Zm36 0 15-3 5 9-18 4Z" fill="#253248"/>
    <!-- Furniture top and legs, deliberately shared visual language across seats. -->
    <path d="M27 74 33 78 33 123 27 119Z" fill="var(--office-leg)"/><path d="M63 102 69 104 69 149 63 146Z" fill="var(--office-leg)"/>
    <path d="M211 52 218 56 218 100 211 98Z" fill="var(--office-leg)"/><path d="M228 82 233 86 233 136 228 134Z" fill="var(--office-leg)"/>
    <path d="M25 70 189 48 233 79 67 102Z" fill="var(--office-desk-top)" stroke="var(--office-desk-edge)" stroke-width="1.4"/>
    <path d="M25 70 67 102v9L25 79Z" fill="var(--office-desk-edge)"/>
    <path d="M67 102 233 79v9L67 111Z" fill="var(--office-desk-front)"/>
    <!-- work surface: computer, keyboard, notepad and mug. State is data, not simulation. -->
    <path d="M45 71 84 66 98 76 57 82Z" fill="#556981" opacity=".48"/>
    <path d="M67 53v17l-14 3 20 6 18-3-13-5V51Z" fill="#293a52"/>
    <path d="M40 31 91 24 94 62 43 70Z" fill="#26364e" stroke="#18263d" stroke-width="2" stroke-linejoin="round"/>
    <path d="M46 36 86 30 88 56 49 63Z" fill="${active?'#355f8f':'#526176'}"/>
    ${active?'<path d="m52 42 27-4m-26 11 20-3m-19 10 15-2" stroke="#c7dcff" stroke-width="2.5" stroke-linecap="round"/>':''}
    <path d="m110 78 39-5 14 10-40 6Z" fill="#f3f6fa" stroke="#8799b4" stroke-width="1.3"/>
    <path d="m117 81 33-5m-29 9 33-5" stroke="#8b9bb2" stroke-width="1.4" stroke-dasharray="2 2"/>
    <path d="m180 64 20-3 13 9-21 3Z" fill="#f1d4a0" stroke="#a58157" stroke-width="1.3"/>
    <path d="m185 66 14-2m-10 5 14-2" stroke="#a58157" stroke-width="1"/>
    <ellipse cx="172" cy="81" rx="7" ry="4" fill="#33415b" opacity=".3"/>
    <path d="M166 65h12v12q-6 7-12 1Z" fill="#edf2fb" stroke="#7185a1" stroke-width="1.2"/><ellipse cx="172" cy="65" rx="6" ry="2.5" fill="#8a604b"/>
    <path d="M178 68c9-2 8 9 0 8" fill="none" stroke="#7185a1" stroke-width="1.7"/>
  </svg>`;
}
/** One real Worker profile maps to one native, keyboard-selectable seat. */
export function officeStation(w,index,selected,connections=[],schedulerState='unknown'){
  const {active,count,state}=officeState(w),status=capacityLabel(w,schedulerState),name=w.name||'未命名 Worker';
  const runs=Array.isArray(w.runs)?w.runs:[],workTitle=runs[0]?.title;
  const title=workTitle?(runs[0].status==='waiting_approval'?'待确认：':'')+String(workTitle):'有已记录的当前工作',more=workTitle&&runs.length>1?' + '+(runs.length-1)+' 项':'';
  const caption=title+more,unreconciled=Array.isArray(w.unreconciledRuns)?w.unreconciledRuns.length:0;
  const capability=Array.isArray(w.taskKinds)&&w.taskKinds.length?w.taskKinds.map(kindLabel).join('、'):'兼容类别不限';
  return `<button type="button" class="office-station" data-worker-id="${esc(w.id)}" aria-pressed="${selected?'true':'false'}" aria-controls="worker-office-detail" aria-label="${esc(name+'，'+status+(active?'，'+caption:'')+'，执行槽 '+(count??'未知')+'/'+w.maxConcurrency)}">
    <div class="office-station-code">工位 ${String(index+1).padStart(2,'0')} <span class="office-state-mark" data-state="${esc(state)}"></span></div>
    ${deskDrawing(w.id,active)}
    <div class="office-nameline"><strong>${esc(name)}</strong></div>
    <span class="office-seat-role">${esc(w.role||'未设置角色')}</span>
    <span class="office-seat-model" title="${esc(modelLabel(w,connections))}">${esc(modelLabel(w,connections))}</span>
    <span class="office-seat-mode">${esc(modes[w.mode]||'模式待核实')} · ${esc(capability)}</span>
    <span class="office-seat-state" data-worker-state="${esc(state)}" data-scheduler-state="${esc(schedulerState)}"><span class="office-dot" aria-hidden="true"></span>${esc(status)} <span class="office-slot-count">${esc(count??'未知')}/${esc(w.maxConcurrency)}</span></span>
    ${active?`<span class="office-active-caption" title="${esc(caption)}"><span class="office-active-title">${esc(title)}</span>${more?`<span class="office-active-more">${esc(more)}</span>`:''}</span>`:'<span class="office-seat-idle">无活跃执行</span>'}
    ${unreconciled?`<span class="office-seat-unreconciled">${esc(unreconciled)} 个占用待核实</span>`:''}
  </button>`;
}
/** Decorative backdrop is not an extra Worker, clickable object or virtual simulation. */
export function officeFurnishings(){
  return `<div class="office-rear-wall" aria-hidden="true">
    <svg class="office-wall-art" viewBox="0 0 620 108" preserveAspectRatio="xMidYMid meet" focusable="false">
      <path d="M0 2H620V91H0Z" fill="var(--office-wall)"/>
      <path d="M0 91H620V98H0Z" fill="var(--office-baseboard)"/>
      <rect x="36" y="13" width="142" height="63" rx="4" fill="var(--office-window-frame)"/>
      <rect x="42" y="19" width="130" height="51" rx="1" fill="var(--office-window)"/>
      <path d="M42 66l29-20 18 15 17-23 25 22 17-17 24 20v7H42Z" fill="var(--office-window-view)" opacity=".7"/>
      <path d="M107 19v51M42 45h130" stroke="var(--office-window-frame)" stroke-width="4"/>
      <rect x="420" y="13" width="142" height="63" rx="4" fill="var(--office-window-frame)"/>
      <rect x="426" y="19" width="130" height="51" rx="1" fill="var(--office-window)"/>
      <path d="M426 66l48-25 27 17 21-16 34 17v11H426Z" fill="var(--office-window-view)" opacity=".7"/>
      <path d="M491 19v51m-65-25h130" stroke="var(--office-window-frame)" stroke-width="4"/>
      <rect x="240" y="25" width="140" height="42" rx="5" fill="var(--office-sign)"/>
      <text x="310" y="43" text-anchor="middle" font-family="system-ui,sans-serif" font-size="13" font-weight="700" letter-spacing="3" fill="var(--office-sign-text)">KITH</text>
      <text x="310" y="56" text-anchor="middle" font-family="system-ui,sans-serif" font-size="8.5" letter-spacing="1.6" fill="var(--office-sign-text)">AI OFFICE</text>
      <path d="M13 74h21l-4 23H17Z" fill="#73859d"/><path d="M24 76q-5-32-15-30 2 22 15 30m0 0q8-39 18-28-2 17-18 28m0-2Q5 45 21 32t3 42" fill="#498468"/>
      <path d="M587 74h21l-4 23h-13Z" fill="#73859d"/><path d="M598 76q-5-32-15-30 2 22 15 30m0 0q8-39 18-28-2 17-18 28m0-2q-19-29-3-42t3 42" fill="#498468"/>
    </svg>
  </div>`;
}
