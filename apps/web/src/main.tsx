import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, setCsrf, write } from './api.js';
import { Page, Shell, setDisplayTimezone } from './components.js';
import { LoginPage, SetupPage } from './pages/AuthPages.js';
import { CalendarPage } from './pages/CalendarPage.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { ReviewPage } from './pages/ReviewPage.js';
import { ScansPage } from './pages/ScansPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { TasksPage } from './pages/TasksPage.js';
import './style.css';

type State='loading'|'setup'|'login'|'app';
const pagePaths:Record<Page,string>={overview:'/',calendar:'/calendar',inbox:'/inbox',tasks:'/tasks',completed:'/completed',review:'/review-queue',scans:'/scan-history',settings:'/settings'};
const pageFromPath=(pathname:string):Page=>({
  '/calendar':'calendar','/inbox':'inbox','/tasks':'tasks','/completed':'completed','/review':'review','/review-queue':'review','/scans':'scans','/scan-history':'scans','/settings':'settings',
} as Record<string,Page>)[pathname]||'overview';
function App(){const [state,setState]=useState<State>('loading');const [page,setPage]=useState<Page>(()=>pageFromPath(window.location.pathname));async function load(){try{const me=await api<{csrfToken:string}>('/auth/me');setCsrf(me.csrfToken);const settings=await api<{general:{timezone:string}}>('/settings');setDisplayTimezone(settings.general.timezone);setState('app')}catch{try{const setup=await api<{needsSetup:boolean}>('/setup/status');setState(setup.needsSetup?'setup':'login')}catch{setState('login')}}}useEffect(()=>{void load()},[]);useEffect(()=>{const sync=()=>setPage(pageFromPath(window.location.pathname));window.addEventListener('popstate',sync);return()=>window.removeEventListener('popstate',sync)},[]);if(state==='loading')return <main className="auth"><div className="auth-card">Loading Cam Board…</div></main>;if(state==='setup')return <SetupPage done={load}/>;if(state==='login')return <LoginPage done={load}/>;const navigate=(next:Page)=>{if(window.location.pathname!==pagePaths[next])window.history.pushState(null,'',pagePaths[next]);setPage(next)};const logout=async()=>{try{await write('/auth/logout','POST')}finally{setCsrf('');setState('login')}};const content={overview:<OverviewPage/>,calendar:<CalendarPage/>,inbox:<TasksPage mode="inbox"/>,tasks:<TasksPage mode="tasks"/>,completed:<TasksPage mode="completed"/>,review:<ReviewPage/>,scans:<ScansPage/>,settings:<SettingsPage onLoggedOut={()=>{setCsrf('');setState('login')}}/>}[page];return <Shell page={page} setPage={navigate} onLogout={()=>void logout()}>{content}</Shell>}
createRoot(document.getElementById('root')!).render(<App/>);
