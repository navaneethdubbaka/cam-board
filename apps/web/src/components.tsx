import { type ReactNode } from 'react';
import { CalendarDays, CheckCircle2, ClipboardCheck, History, Inbox, LayoutDashboard, ListTodo, LogOut, Settings, X } from 'lucide-react';

export type Page = 'overview'|'calendar'|'inbox'|'tasks'|'completed'|'review'|'scans'|'settings';
const links:[Page, typeof LayoutDashboard, string][] = [
  ['overview',LayoutDashboard,'Overview'],['calendar',CalendarDays,'Calendar'],['inbox',Inbox,'Inbox'],['tasks',ListTodo,'All tasks'],['completed',CheckCircle2,'Completed'],['review',ClipboardCheck,'Review queue'],['scans',History,'Scan history'],['settings',Settings,'Settings'],
];
export function Shell({page,setPage,onLogout,children}:{page:Page;setPage:(page:Page)=>void;onLogout:()=>void;children:ReactNode}){return <div className="shell"><aside><div className="brand">Cam Board</div><nav>{links.map(([key,Icon,label])=><button type="button" className={page===key?'active':''} key={key} onClick={()=>setPage(key)}><Icon size={18}/><span>{label}</span></button>)}</nav><button type="button" className="logout" onClick={onLogout}><LogOut size={18}/><span>Log out</span></button></aside><main className="content">{children}</main></div>}
export function PageHeader({title,subtitle,actions}:{title:string;subtitle?:string;actions?:ReactNode}){return <header className="page-header"><div><h1>{title}</h1>{subtitle&&<p>{subtitle}</p>}</div>{actions&&<div className="header-actions">{actions}</div>}</header>}
export function Loading({label='Loading…'}:{label?:string}){return <div className="state loading">{label}</div>}
export function Empty({title,detail}:{title:string;detail?:string}){return <div className="state"><strong>{title}</strong>{detail&&<p>{detail}</p>}</div>}
export function ErrorMessage({message,onRetry}:{message:string;onRetry?:()=>void}){return <div className="error-box"><span>{message}</span>{onRetry&&<button type="button" className="quiet" onClick={onRetry}>Try again</button>}</div>}
export function Modal({title,onClose,children}:{title:string;onClose:()=>void;children:ReactNode}){return <div className="modal-backdrop" role="presentation"><section className="modal" role="dialog" aria-modal="true" aria-label={title}><div className="modal-title"><h2>{title}</h2><button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X size={19}/></button></div>{children}</section></div>}
export function Status({children,tone='neutral'}:{children:ReactNode;tone?:'neutral'|'good'|'warn'|'bad'}){return <span className={'status '+tone}>{children}</span>}
export const fmt = (value?:string|null) => value ? new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(value)) : '—';
export const localInput = (value?:string|null) => value ? new Date(value).toISOString().slice(0,16) : '';
export const asIso = (value:string) => value ? new Date(value).toISOString() : null;
