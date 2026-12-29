import { useState } from 'react'
import { Search, Radio, ShieldAlert, Check } from 'lucide-react'
import { feeds, type Feed } from './Live'
import type { Link } from './link'

const channels = [
  ['cloud','原厂避障雷达点云','nearCloud'],
  ['radar','原厂雷达 IMU','radar'],
  ['body','本体 IMU · 姿态与电机温度','body'],
  ['dogImu','机身主 IMU','dogImu'],
  ['gemini','Gemini 335L IMU','gemini','/camera/gyro_accel/sample'],
  ['xt','XT-16 点云','cloud'],
  ['color','彩色图像','image'],
  ['depth','深度图像','depth'],
  ['sport','运动状态',''],
  ['wheelOdom','轮腿里程计',''],
  ['ekfOdom','定位里程计','odom','/Odometry · /odometry/filtered'],
  ['reg','配准点云','registered'],
  ['octomap','OctoMap 占据点','', '/octomap_occupied_markers'],
  ['map2d','投影栅格图','', '/projected_map'],
  ['plannedPath','规划路径',''],
  ['cmdVel','速度指令 · 只读',''],
  ['bridgeStatus','导航桥状态','', '/go2w_nav/cmd_vel_bridge/status'],
  ['','机身遥测','telemetry'],
]
export function Subscriptions({feed,link,applied}:{feed?:Feed;link:Link;applied:(msg:string)=>void}){
  const rows=channels.flatMap(([id,label,key,topic])=>{
    const k=feed?id:key
    if(!k||(!feed&&link.mode==='campus'&&!['telemetry','odom','image'].includes(k)))return []
    const name=feed?(topic||feeds[id as keyof typeof feeds]):link.topics[key]
    return [{k,label: !feed&&key==='body'?'本体 IMU':label,name}]
  })
  const [off,setOff]=useState(()=>new Set(feed?(feed.conn.disabled??['cloud','radar']):link.muted))
  const [search,filter]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,message]=useState('')
  const lidar=feed?'cloud':'nearCloud'
  const selected=rows.filter(r=>!off.has(r.k)).length
  const visible=rows.filter(r=>(r.label+' '+r.name).toLowerCase().includes(search.trim().toLowerCase()))
  async function apply(next:Set<string>){
    setBusy(true);message('')
    try {
      if(feed)await feed.selectChannels([...next])
      else link.setMuted([...next])
      setOff(next)
      applied((feed&&!feed.conn.connected?'订阅已保存，连接后生效':'工作台订阅已更新')+(next.has(lidar)&&next.has('radar')?' · 原厂雷达两路已停订':''))
    }catch(e){message(e instanceof Error?e.message:String(e))}
    finally{setBusy(false)}
  }
  return <div className="subscriptions">
    <div className="subWarning"><ShieldAlert size={20}/><div><b>原厂避障雷达 · {off.has(lidar)&&off.has('radar')?'两路未选':'硬件状态未知'}</b>
    <div>停订只影响本工作台，无法确认雷达停转。出现异响请停用设备并检查。</div></div>
    {rows.some(r=>r.k===lidar)&&<button disabled={busy} onClick={()=>void apply(new Set([...off,lidar,'radar']))}>立即停订雷达</button>}</div>
    <div className="row wrap">
      <label className="subSearch"><Search size={15}/><input aria-label="搜索数据" placeholder="搜索 IMU、点云或话题" value={search} onChange={e=>filter(e.target.value)}/></label>
      <button onClick={()=>setOff(new Set(rows.filter(r=>!['body','dogImu','gemini'].includes(r.k)).map(r=>r.k)))}>仅机身与相机 IMU</button>
      <button onClick={()=>setOff(new Set(rows.map(r=>r.k)))}>全不选</button>
      <button onClick={()=>setOff(new Set())}>全选</button>
    </div>
    <div className="subList">
    {visible.map(({k,name,label})=>{
      const enabled=feed?feed.isEnabled(k):!link.muted.has(k)
      const fresh=feed?feed.conn.connected&&feed.fresh(k):Date.now()-(link.seen[k]||0)<3500
      return <label className="subRow" key={k}>
        <input type="checkbox" checked={!off.has(k)} disabled={busy} onChange={()=>{const n=new Set(off);if(n.has(k))n.delete(k);else n.add(k);setOff(n)}}/>
        <span><b>{label}</b><small>{name}</small></span>
        <span className={enabled&&fresh?'good':''}>{!enabled?'已停订':fresh?'接收中':feed&&!feed.conn.connected?'待连接':'待数据'}</span>
      </label>
    })}
    {!visible.length&&<p>没有匹配的话题</p>}
    </div>
    {error&&<p role="alert" className="bad">{error}</p>}
    <div className="row wrap"><Radio size={16}/><b>已选 {selected} / {rows.length}</b><small>{feed?'切换时短暂重连数据流，设置自动保留':'仅影响当前面板'}</small>
    <button className="primary push" disabled={busy} onClick={()=>void apply(off)}><Check size={15}/>{busy?'应用中…':'应用订阅'}</button></div>
  </div>
}
