import Catalog from './components/Catalog';
import TimelineView from './components/TimelineView';
import FeatureView from './components/FeatureView';
import ReverseAuctionReal from './components/ReverseAuctionReal';
import TopikReal from './components/TopikReal';
import { useEffect, useState } from 'react';
import DashboardPage from './components/DashboardPage';
import LiveChatReal from './components/LiveChatReal';
import AppSidebar from './components/AppSidebar';
import {useAuctionBadge} from './auctionBadge';
import {useNativeNotifications} from './nativeNotifications';
import {setBadgeAccount} from './unread';
import type {PageRoute, ProcurementMember, VendorContact} from './types/chat';

type Person = {id:string;name:string;role:'vendor'|'procurement'|'admin';online?:number};
async function api(path:string, data?:unknown) {
  const response=await fetch('/api/'+path, data===undefined ? {} : {
    method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
  });
  const result=await response.json();
  if(!response.ok) throw Error(result.error || 'Permintaan gagal');
  return result;
}
const DEFAULT_DESIGN_PERSON: Person = {
  id: 'u_design_admin',
  name: 'Admin Procurement',
  role: 'admin',
};

function readRoute():PageRoute {
  const value=location.hash.replace(/^#\/?/,'').split(/[/?]/)[0];
  const mapped:Record<string,string>={
    auction:'reverse-auction',
    livechat:'live-chat',
    'change-password':'dashboard',
    login:'dashboard',
    register:'dashboard',
    home:'dashboard',
  };
  return (mapped[value] || value || 'dashboard') as PageRoute;
}
function isDashboardRoute(page:PageRoute):page is 'dashboard'|'vendor'|'barang'|'alamat'{
  return page==='dashboard'||page==='vendor'||page==='barang'||page==='alamat';
}
export default function App() {
  const [people,setPeople]=useState<Person[]>([]);
  const [person,setPerson]=useState<Person>(DEFAULT_DESIGN_PERSON);
  const [sessionAttempt,setSessionAttempt]=useState(0);
  const [sessionFailed,setSessionFailed]=useState(false);
  const [ready,setReady]=useState(false);
  const [error,setError]=useState('');
  const [page,setPage]=useState<PageRoute>(readRoute());
  useEffect(()=>{
    let current=true;
    api('session').then(session=>{
      if(!current)return;
      setPerson(session.user || DEFAULT_DESIGN_PERSON);
      setReady(true);
    }).catch(()=>{if(current){setPerson(DEFAULT_DESIGN_PERSON);setReady(true);}});
    return ()=>{current=false};
  },[sessionAttempt]);
  useEffect(()=>{
    if(!person)return;
    let current=true;
    let loading=false;
    const refresh=async()=>{
      if(document.hidden || loading)return;
      loading=true;
      try{
        const data=await api('directory');
        if(current)setPeople(data.people || []);
      }catch{/* Keep the last available directory on a temporary network error. */}
      finally{loading=false;}
    };
    void refresh();
    const timer=(page==='live-chat' && person.role==='vendor') ? window.setInterval(refresh,30000) : undefined;
    document.addEventListener('visibilitychange',refresh);
    return ()=>{
      current=false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',refresh);
    };
  },[person.id,page]);
  useEffect(()=>{
    if(!person || person.role==='vendor')return;
    const beat=()=>{
      if (!document.hidden) void fetch('/api/admin/live-chat/availability',{method:'PATCH'}).catch(()=>{});
    };
    void beat();
    const timer=window.setInterval(beat,45_000);
    document.addEventListener('visibilitychange',beat);
    return ()=>{
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',beat);
    };
  },[person.id]);
  useEffect(()=>{setBadgeAccount(person.id)},[person.id]);
  const nativePage=['live-chat','workspace','reverse-auction','home','dashboard','vendor','barang','alamat'].includes(page) && !location.search.includes('view=conversation') && !/^#\/(?:livechat|live-chat)\//.test(location.hash);
  useEffect(()=>{
    if (!nativePage || person.role !== 'vendor') return;
    const report = () => {
      if (document.visibilityState === 'visible') {
        void fetch('/api/presence?count=0', {method:'PATCH'}).catch(()=>{});
      }
    };
    report();
    const timer = window.setInterval(report, 25000);
    document.addEventListener('visibilitychange', report);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', report);
    };
  }, [nativePage, person.id, person.role]);
  useAuctionBadge(person.id, page);
  useNativeNotifications(nativePage?person.id:undefined,Boolean(person && person.role!=='vendor'));
  useEffect(()=>{
    const update=()=>setPage(readRoute());
    window.addEventListener('hashchange',update);
    return ()=>window.removeEventListener('hashchange',update);
  },[]);
  useEffect(()=>{
    const onRoleChange=(event:Event)=>{
      const nextUser=(event as CustomEvent<{user?:Person}>).detail?.user;
      if(!nextUser)return;
      setPerson(nextUser);
      const current=readRoute();
      const restrictedForNext=(nextUser.role!=='admin' && ['users','categories','custom-1','custom-2','custom-3','custom-4'].includes(current)) || (nextUser.role==='vendor' && ['announcement','vendor','barang','alamat','projects','faq','team','profile'].includes(current));
      if(restrictedForNext){location.hash='/dashboard';setPage('dashboard');}
    };
    window.addEventListener('vdp-role-change',onRoleChange);
    return ()=>window.removeEventListener('vdp-role-change',onRoleChange);
  },[]);
  const rows=people.map(p=>({...p,initials:p.name.split(' ').map(w=>w[0]).slice(0,2).join(''),avatarUrl:'',email:'',phone:'',colorClass:'bg-[#cff4fc] text-[#087990]' as const,online:Boolean(p.online),muted:false,fav:false}));
  const vendors:VendorContact[]=rows.filter(p=>p.role==='vendor').map(p=>({...p,company:p.name,baseTime:'',baseUnread:0,basePreview:'',assignedProcurementId:'',defaultMessages:[]}));
  const procurementMembers:ProcurementMember[]=rows.filter(p=>p.role==='procurement').map(p=>({...p,title:'Procurement',section:'Tim Procurement'}));
  function logout(){
    location.hash='/dashboard';
    setPage('dashboard');
    setError('');
  }
  function navigate(next:PageRoute){
    if(next==='login' || next==='home'){location.hash='/dashboard';setPage('dashboard');return;}
    location.hash='/'+next;
    setPage(next);
  }
  const notice=error && <p role="alert" className="p-3 text-red-800">{error}</p>;
  if(!ready)return sessionFailed ? <main className="p-4">
    <p role="alert">Sesi belum berhasil diperiksa. Periksa koneksi Anda lalu coba lagi.</p>
    <button type="button" className="mt-2 rounded bg-slate-900 px-4 py-2 text-white" onClick={()=>{setSessionFailed(false);setSessionAttempt(n=>n+1)}}>Coba lagi</button>
  </main> : <p role="status">Memuat portal…</p>;
  if(new URLSearchParams(location.search).get('view')==='conversation' || /^#\/(?:livechat|live-chat)\/.+/.test(location.hash))return <FeatureView page={page}/>;
  const roleRestricted=(person.role!=='admin' && ['users','categories','custom-1','custom-2','custom-3','custom-4'].includes(page)) || (person.role==='vendor' && ['announcement','vendor','barang','alamat','projects','faq','team','profile'].includes(page));
  const common={userName:person.name,userRoleLabel:person.role==='admin'?'Super Admin':person.role,portalRole:person.role,simulationRole:person.role==='admin'?'procurement' as const:person.role,
    activeVendorId:person.role==='vendor'?person.id:(vendors[0]?.id||''), activeProcurementId:person.role==='procurement'?person.id:(procurementMembers[0]?.id||''),
    vendors,procurementMembers,purchaseOrders:[],auctions:[],onNavigate:navigate,onSignOut:logout};
  const content=()=>{
  if(roleRestricted)return <div className="min-h-dvh flex flex-col min-[993px]:flex-row"><AppSidebar {...common} activePage={page}/><main className="p-6"><h1>Akses terbatas</h1><a href="#/timeline">Kembali ke Update</a></main></div>;
  if((page==='vendor'||page==='barang'||page==='alamat')&&person.role!=='vendor')return <Catalog key={page+person.id} kind={page} common={common}/>;
  if(isDashboardRoute(page))return <>{notice}<DashboardPage key={person.id} {...common}/></>;
  if(page==='live-chat')return <>{notice}<LiveChatReal key={person.id} person={person} directoryVendors={vendors} procurementMembers={procurementMembers} onNavigate={navigate} onSignOut={logout}/></>;
  if(page==='reverse-auction')return <>{notice}<ReverseAuctionReal key={person.id} person={person} vendors={vendors} procurementMembers={procurementMembers} onNavigate={navigate} onSignOut={logout}/></>;
  if(page==='timeline')return <div className="flex h-dvh overflow-hidden flex-col min-[993px]:flex-row bg-[#f8f9fa]">
    <AppSidebar {...common} activePage="timeline"/>
    <main className="flex min-w-0 min-h-0 flex-1 flex-col">{notice}<TimelineView key={person.id}/></main>
  </div>;
  if(page==='workspace')return <>{notice}<TopikReal key={person.id} person={person} vendors={vendors} procurementMembers={procurementMembers} onNavigate={navigate} onSignOut={logout}/></>;
  return <div className="min-h-dvh bg-[#f8f9fa] flex flex-col min-[993px]:flex-row"><AppSidebar {...common} activePage={page==='workspace-full'?'workspace':page==='live-chat-full'?'live-chat':page}/><main className="stage-workspace flex-1 min-w-0">{notice}
    <FeatureView key={person.id+':'+page} page={page}/>
  </main></div>;
  };
  return content();
}










