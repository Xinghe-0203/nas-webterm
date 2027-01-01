import { apiFetch } from './browser-proof';
import { withRequestTimeout } from './requestTimeout';
import './store-access.css';

// A packaging hint controls the availability of bundled help; it grants NO permissions.
// Execution capabilities and identity come exclusively from the protected backend.
export const STORE_BUILD = import.meta.env.VITE_PACKAGE_PROFILE === 'store';
export interface ExecutionInfo {
  profile: 'store' | 'manual' | 'unknown';
  restricted: boolean;
  account: string;
  workspace: boolean;
}
export function executionInfo(data: Record<string, unknown>): ExecutionInfo {
  const profile = data.executionProfile === 'store' || data.executionProfile === 'manual' ? data.executionProfile : 'unknown';
  const account = typeof data.terminalAccount === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}\$?$/.test(data.terminalAccount) ? data.terminalAccount : '';
  const uid = data.terminalUid;
  const identified = !!account && typeof uid === 'number' && Number.isSafeInteger(uid) && uid >= 0;
  return { profile,
    restricted: profile === 'store' && identified && uid !== 0 && data.appName === account &&
      (account === 'nas-webterm' || account === 'nas-webterm-ai'),
    account: identified ? (uid === 0 ? '管理员 ' : '') + account + ' (UID ' + uid + ')' : '',
    // Older manual editions predate the capability flag, but reported an exact attach socket.
    workspace: !STORE_BUILD && profile !== 'store' && (data.workspaceAttach === true ||
      (profile === 'unknown' && data.workspaceAttach === undefined &&
      ['nas-webterm','nas-webterm-assistant'].includes(String(data.workspaceSocket)))),
  };
}

const docs = { privacy: ['隐私政策','privacy.md'], terms: ['用户协议','terms.md'],
  permissions: ['权限说明','permissions.md'], notices: ['第三方许可','THIRD_PARTY_NOTICES.md'] } as const;
type Doc = keyof typeof docs;
function el<K extends keyof HTMLElementTagNameMap>(tag:K, value = ''):HTMLElementTagNameMap[K] {
  const result = document.createElement(tag); result.textContent = value; return result;
}
function action(name: string, onClick: () => void): HTMLButtonElement {
  const btn = el('button', name); btn.type = 'button'; btn.className = 'wt-btn text';
  btn.addEventListener('click', onClick); return btn;
}
function modal(title: string, kicker: string, returnTo?: HTMLElement): { dialog:HTMLDialogElement; card:HTMLElement } {
  const dialog = el('dialog'); dialog.className = 'modal access-dialog'; dialog.setAttribute('aria-label', title);
  const card = el('article'), head = el('header'), label = el('div'), marker = el('p',kicker);
  card.className = 'modal-card'; head.className = 'modal-head'; marker.className = 'access-kicker';
  label.append(marker,el('h2',title)); const close = action('关闭',()=>dialog.close()); close.autofocus = true;
  head.append(label, close); card.append(head); dialog.append(card); document.body.append(dialog);
  dialog.addEventListener('close',()=>{ dialog.remove(); if(returnTo?.isConnected) returnTo.focus(); },{once:true});
  return {dialog, card};
}
export function openBundledDocument(base:string, doc: Doc, trigger?: HTMLElement): void {
  if (!STORE_BUILD) return;
  const [title, filename] = docs[doc], {dialog, card} = modal(title, '随包文档', trigger);
  const body = el('div'), state = el('p','正在读取安装包内的文档…'); state.setAttribute('role','status');
  body.className = 'access-document'; body.tabIndex=0; body.setAttribute('aria-label',title); card.append(state,body);
  dialog.showModal();
  const controller = new AbortController();
  dialog.addEventListener('close',()=>controller.abort(),{once:true});
  void withRequestTimeout(async signal => {
    const url = new URL((base.endsWith('/') ? base : base + '/') + 'legal/' + filename, document.baseURI);
    const abort = () => controller.abort();
    signal.addEventListener('abort',abort,{once:true});
    try {
      const res = await apiFetch(url,{signal:controller.signal, cache:'no-store'});
      if (!res.ok || res.headers.get('content-type')?.includes('text/html')) throw new Error();
      const content = await res.text(); if (!content.trim() || content.length > 750_000) throw new Error();
      if (!dialog.open) return;
      // Local documentation is text, not markup to execute. Never fetch remote illustrations or embed HTML.
      const fragment = document.createDocumentFragment();
      // Render only the tiny Markdown subset our own documents use, without innerHTML.
      const inline=(target:HTMLElement, src:string) => {
        const token=/\[([^\]\n]+)\]\(([^\s()]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
        let pos=0;
        for(const match of src.matchAll(token)) {
          const index=match.index!; target.append(src.slice(pos,index)); pos=index+match[0].length;
          if(match[3]) target.append(el('strong',match[3]));
          else if(match[4]) target.append(el('code',match[4]));
          else {
            const href=match[2], allowedLocal=/^(?:licenses\/[a-zA-Z0-9_.-]+\.txt|privacy\.md|permissions\.md|terms\.md|THIRD_PARTY_NOTICES\.md)$/.test(href);
            try {
              const link=new URL(href,url);
              if(!allowedLocal && (!href.startsWith('https://') || link.protocol!=='https:' || link.username||link.password)) throw new Error();
              const a=el('a',match[1]); a.href=link.href; a.rel='noopener noreferrer'; a.target='_blank';
              const localDoc=Object.entries(docs).find(([,value])=>value[1]===href);
              if (localDoc && localDoc[0]!==doc) {
                a.addEventListener('click',event=>{event.preventDefault(); openBundledDocument(base,localDoc[0] as Doc,a);});
              }
              target.append(a);
            } catch {target.append(match[1]);}
          }
        }
        target.append(src.slice(pos));
      };
      let table:HTMLTableElement|undefined;
      for (const line of content.split(/\r?\n/)) {
        const s = line.trim(); if(!s) {table=undefined; continue;}
        if(s.startsWith('|') && s.endsWith('|')) {
          const cells=s.slice(1,-1).split('|').map(x=>x.trim());
          if(cells.every(x=>/^:?-{3,}:?$/.test(x))) continue;
          const isHead=!table;
          if(!table) {const scroll=el('div'); scroll.className='doc-scroll'; table=el('table'); scroll.append(table); fragment.append(scroll);}
          const tr=el('tr'); table.append(tr);
          for(const value of cells) {const td=el(isHead?'th':'td'); if(isHead) td.setAttribute('scope','col'); inline(td,value); tr.append(td);}
          continue;
        }
        table=undefined; const heading = /^#{1,6}\s+(.+)$/.exec(s), node=el(heading?'h3':'p');
        inline(node,heading?heading[1]:s.replace(/^(?:- |\* )/, '• ')); fragment.append(node);
      }
      body.replaceChildren(fragment); state.hidden = true;
    } finally {signal.removeEventListener('abort',abort);}
  },8000).catch(()=>{if(dialog.open) state.textContent='未能读取随包文档。请检查应用连接和安装包完整性，再关闭并重试。';});
}

export function showAccess(base:string, opener:HTMLElement): void {
  const {dialog,card}=modal('访问与权限','终端设置',opener);
  const summary=el('section'), title=el('h3','正在核实运行身份…'), description=el('p');
  title.setAttribute('role','status'); summary.className='access-summary'; summary.append(title,description);
  const identity=el('dl'); identity.className='access-facts';
  const source=el('dd','待确认'), uid=el('dd','待确认'), extra=el('p');
  identity.append(el('dt','安装方式'),source,el('dt','终端启动账户'),uid);
  card.append(summary,identity,extra);
  if(STORE_BUILD) {
    const links=el('nav'); links.className='access-links'; links.setAttribute('aria-label','随包文档');
    for(const [key,[name]] of Object.entries(docs)) {const b=action(name,()=>openBundledDocument(base,key as Doc,b)); links.append(b);}
    card.append(links);
  }
  dialog.showModal();
  // The service may have restarted since this tab loaded. Don't stamp a green
  // package-account label based only on the bundle, cached state or account name.
  void withRequestTimeout(async signal=>{
    const response=await apiFetch(base+'api/config',{signal,cache:'no-store'});
    if(!response.ok) throw new Error();
    const json=await response.json(); if(!json?.ok || !json.data) throw new Error();
    const info=executionInfo(json.data); if(!dialog.open) return;
    const store=info.profile==='store', manual=info.profile==='manual';
    title.textContent=info.restricted ? '应用专用账户' : store || STORE_BUILD ? '运行身份未确认' : manual ? '手动安装配置' : '服务端未声明运行方式';
    description.textContent=info.restricted?'管理员登录飞牛桌面用于打开应用；终端本身不是管理员 Shell。':store || STORE_BUILD?'未取得与商店安装包匹配的账户信息。请检查版本和安装状态，不要据此判断权限。':manual?'终端以安装时指定的身份启动，可能拥有管理员权限。':'请向安装者核实终端的权限。';
    source.textContent=store?'商店版':manual?'手动版':'未声明'; uid.textContent=info.account||'未取得';
    extra.textContent=info.restricted?'可访问的文件和命令取决于此账户的系统权限。不能在此切换为 root 或其他用户。':'这里仅显示启动身份，不会改变正在运行的进程或系统权限。';
  },8000).catch(()=>{if(dialog.open){
    title.textContent='未能核实运行身份'; description.textContent='请检查飞牛登录状态与应用连接，再重新打开此页。';
    source.textContent=uid.textContent='未取得';
  }});
}
