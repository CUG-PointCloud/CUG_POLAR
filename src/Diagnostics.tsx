import {useState} from 'react'
import {Search} from 'lucide-react'
import type {Link} from './link'
import type {Feed} from './Live'

export function readableTemps(link:Link,feed?:Feed){
  if(feed&&(!feed.conn.connected||!feed.fresh('body')))return []
  return feed?.temps??link.telemetry?.temps??link.snapshot?.temperatures??[]
}
export function Diagnostics({link,feed}:{link:Link;feed?:Feed}){
  const [q,search]=useState('')
  const [sort,toggle]=useState(false)
  const [group,show]=useState('全部')
  const [example,setExample]=useState(false)
  const demo=example&&!feed?.conn.connected
  const data=demo?[35,33,37,34,38,36,35,38,42,36,34,39,33,36,35,38]:readableTemps(link,feed)
  const nodes=Array.from({length:16},(_,i)=>({i,type:i<12?'关节':'轮端',v:Number.isFinite(data[i])?data[i]:undefined}))
  const valid=nodes.filter(n=>n.v!=null)
  const rows=nodes.filter(n=>(group==='全部'||group===n.type)&&(n.type+'电机 #'+n.i+' motor_state['+n.i+']').includes(q.trim().toLowerCase()))
  if(sort) rows.sort((a,b)=>(b.v??-Infinity)-(a.v??-Infinity))
  const t=demo?{roll:0.31,pitch:-0.78,yaw:37.5,battery:78,state:'0.00 m/s'}:link.telemetry
  return <div className="diagnostics">
    <div className="row wrap"><b>{demo?'离线示例 · 非实机读数':valid.length?'电机温度 · '+valid.length+' / 16':'暂无实时温度'}</b>
      {!feed?.conn.connected&&<button className="push" onClick={()=>setExample(!demo)}>{demo?'退出示例':'查看离线示例'}</button>}
    </div>
    <div className="nodeVitals">{[['横滚',t?.roll?.toFixed(1),'°'],['俯仰',t?.pitch?.toFixed(1),'°'],['航向',t?.yaw?.toFixed(1),'°'],['电量',t?.battery,'%'],['最高温度',valid.length?Math.max(...valid.map(n=>n.v!)):undefined,'°C']].map(([label,v,u])=><div key={label}><small>{label}</small><strong>{v??'—'}{u}</strong></div>)}</div>
    <div className="row wrap">
      <label className="subSearch"><Search size={16}/><input aria-label="搜索温度节点" placeholder="节点编号或名称" value={q} onChange={e=>search(e.target.value)}/></label>
      {['全部','关节','轮端'].map(g=><button key={g} aria-pressed={g===group} className={g===group?'primary':''} onClick={()=>show(g)}>{g}</button>)}
      <button onClick={()=>toggle(!sort)}>{sort?'按编号排序':'按温度降序'}</button>
    </div>
    <div className="nodeGrid">
      {rows.map(n=><div key={n.i} title={'motor_state['+n.i+'].temperature'}><small>{n.type}电机 · #{n.i}</small><strong>{n.v??'—'} <small>°C</small></strong></div>)}
    </div>
    {!rows.length&&<p>没有匹配的电机节点</p>}
    <small>数据来自 /lf/lowstate 的 motor_state，编号 0–11 为关节，12–15 为轮端。{feed&&!feed.isEnabled('body')?'本体状态已停订。':'缺少读数时显示 —。'}</small>
  </div>
}
