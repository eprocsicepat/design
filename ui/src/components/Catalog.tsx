import {useEffect,useState} from 'react';
import type {ComponentProps} from 'react';
import DashboardPage from './DashboardPage';
import BarangPage from './BarangPage';
import AlamatPage from './AlamatPage';
import VendorPage from './VendorPage';
import type {MasterAddress,MasterItem} from '../types/chat';
import type {VendorDirectoryEntry,VendorLogEntry} from '../data/vendorDirectory';
type RecordValue=MasterItem|MasterAddress|VendorDirectoryEntry;
export default function Catalog({kind,common}:{kind:'vendor'|'barang'|'alamat';common:ComponentProps<typeof DashboardPage>}){
  const [records,setRecords]=useState<RecordValue[]>([]);
  const [logs,setLogs]=useState<Record<string,VendorLogEntry[]>>({});
  const [error,setError]=useState('');
  const path='/api/catalog/'+kind;
  async function load(signal?:AbortSignal){
    const r=await fetch(path,{signal});const data=await r.json();if(!r.ok)throw Error(data.error || 'Gagal memuat data.');
    setRecords(data.records);
    const history:Record<string,VendorLogEntry[]>={};
    for(const item of data.logs)(history[item.vendor_id]||=[]).push({actor:item.actor,action:item.action,time:new Date(item.changed_at).toLocaleString('id-ID')});
    setLogs(history);
  }
  useEffect(()=>{const c=new AbortController();load(c.signal).catch(e=>{if(!c.signal.aborted)setError(e.message)});return ()=>c.abort();},[path]);
  async function save(record:RecordValue,create:boolean,action?:string){
    try{
      const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({record,create,action})});
      const data=await r.json().catch(()=>({}));
      if(!r.ok)throw Error((data as {error?:string}).error || 'Gagal menyimpan data.');
      await load();
      setError('');
    }catch(e){
      const msg=e instanceof Error ? e.message : String(e);
      setError(msg);
      throw new Error(msg);
    }
  }
  async function toggle(id:string){
    const row=records.find(r=>r.id===id);
    if(row&&'status'in row) await save({...row,status:row.status==='Active'?'Inactive':'Active'},false);
  }
  return <>{error&&<p role="alert" className="p-3 text-red-800">{error}</p>}
    {kind==='barang'?<BarangPage {...common} items={records as MasterItem[]} onSaveItem={save} onToggleItemStatus={toggle}/>:
     kind==='alamat'?<AlamatPage {...common} addresses={records as MasterAddress[]} onSaveAddress={save} onToggleAddressStatus={toggle}/>:
     <VendorPage {...common} directoryEntries={records as VendorDirectoryEntry[]} vendorLogs={logs} onAddDirectoryEntry={row=>save(row,true,'Tambah vendor')} onUpdateDirectoryEntry={async (id,patch,action)=>{const row=records.find(r=>r.id===id) as VendorDirectoryEntry;if(!row)throw new Error('Data vendor tidak ditemukan.');await save({...row,...patch},false,action)}} onOpenLiveChatWithVendor={id=>{location.hash='/live-chat?vendor='+encodeURIComponent(id)}}/>}
  </>;
}
