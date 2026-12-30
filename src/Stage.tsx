import { useState, type ReactNode } from 'react'
import {
  Box,
  Scan,
  Layers,
  Maximize,
  Minimize,
  LocateFixed,
  Map,
  Navigation2,
  Orbit,
} from 'lucide-react'
import Scene, { demoCloud, type SceneProps } from './scene'
import { Map2D, projectCloudToGrid, type Grid2D } from './Map2D'
import { defaultLayers } from './core'

const text = {
  lidar: 'XT-16 主雷达',
  near: '原厂避障雷达',
  axes: '机身 / 雷达坐标轴',
  fov: '335L 视锥',
  path: '轨迹与路线',
  boxes: '障碍物包围盒',
  cost: '2D 代价带',
  compare: '轮腿 Odom 对比',
}
export function Stage(
  props: Partial<SceneProps> & {
    time: number
    light: boolean
    title?: string
    subtitle?: string
    lidarLabel?: string
    sensorFrame?: boolean
    children?: ReactNode
    fullscreen?: boolean
    expand?: () => void
    grid2d?: Grid2D
    cmdVel?: { vx: number; vy: number; wz: number }
    allowMapToggle?: boolean
    mapMode?: '3d' | '2d'
    onMapModeChange?: (mode: '3d' | '2d') => void
  },
) {
  const [view, change] = useState<SceneProps['view']>('orbit'),
    [reset, again] = useState(0)
  const [innerMode, setInnerMode] = useState<'3d' | '2d'>('3d')
  const [overrides, set] = useState<Partial<typeof defaultLayers>>({}),
    [open, show] = useState(false)
  const layers = { ...defaultLayers, ...props.layers, ...overrides }
  const mapMode = props.mapMode ?? innerMode
  const setMapMode = (m: '3d' | '2d') => {
    setInnerMode(m)
    props.onMapModeChange?.(m)
  }
  const points = (props.cloud ?? demoCloud()).length / 3
  const showCompare = !!props.compareTrail?.length || !!props.layers?.compare
  const active = { ...layers, compare: overrides.compare ?? (layers.compare || (!!props.compareTrail?.length && props.layers?.compare !== false)) }
  const effectiveGrid =
    mapMode === '2d'
      ? props.grid2d ?? projectCloudToGrid(props.cloud ?? demoCloud(), 0, 0.2, props.cloud ? 'cloud_proj' : 'demo_proj')
      : undefined
  return (
    <section className="panel stage">
      {mapMode === '2d' ? (
        <Map2D
          grid={effectiveGrid}
          light={props.light}
          pose={props.pose}
          yaw={props.yaw}
          liveTrail={active.path ? props.liveTrail : undefined}
          compareTrail={active.path ? props.compareTrail : undefined}
          showCompare={active.compare}
          route={active.path ? props.route : undefined}
          waypoints={props.waypoints}
          cmdVel={props.cmdVel}
          follow={view === 'follow'}
          reset={reset}
          onPick={props.onPick}
        />
      ) : (
        <Scene
          mode="manual"
          {...props}
          waypoints={props.waypoints ?? []}
          route={props.route ?? []}
          view={view}
          reset={reset}
          layers={active}
        />
      )}
      <div className="stagehead">
        <div className="stageTitle">
          <div className="row">
            <Box />
            <h2>{props.title ?? '原始点云'}</h2>
          </div>
          <small className="mono">
            {mapMode === '2d'
              ? (effectiveGrid
                  ? `${effectiveGrid.source ?? '2D'} · ${effectiveGrid.w}×${effectiveGrid.h} (${effectiveGrid.res.toFixed(2)}m)`
                  : '等待 2D 地图数据')
              : `${props.subtitle ?? 'XT-16'}　${points ? points.toLocaleString('en-US') + ' pts' : '暂无点云'}`}
          </small>
        </div>
        {props.allowMapToggle && (
          <div className="views row mapToggle">
            <button
              className={mapMode === '3d' ? 'chosen' : ''}
              onClick={() => setMapMode('3d')}
              aria-label="切换 3D 地图"
            >
              3D 地图
            </button>
            <button
              className={mapMode === '2d' ? 'chosen' : ''}
              onClick={() => setMapMode('2d')}
              aria-label="切换 2D 地图"
            >
              2D 地图
            </button>
          </div>
        )}
        <div className="views row">
          {(mapMode === '2d'
            ? ([['follow', '跟随', Navigation2]] as const)
            : ([
                ['orbit', '3D', Orbit],
                ['top', '俯视', Map],
                ['follow', '跟随', Navigation2],
              ] as const)
          ).filter(([id])=>!props.sensorFrame||id!=="follow").map(([id, name, I]) => (
            <button className={view === id ? 'chosen' : ''} onClick={() => change(id)} key={id}>
              <I />
              {name}
            </button>
          ))}
        </div>
        <button
          className="icon"
          title="复位视角"
          aria-label="复位视角"
          onClick={() => again((n) => n + 1)}
        >
          <LocateFixed />
        </button>
        {props.expand && (
          <button className="icon" title="切换沉浸模式" aria-label="切换沉浸模式" onClick={props.expand}>
            {props.fullscreen ? <Minimize /> : <Maximize />}
          </button>
        )}
      </div>
      {!props.sensorFrame && <div className="layerTools">
        <button className={open ? 'chosen' : ''} onClick={() => show(!open)}>
          <Layers /> 图层
        </button>
        {open && (
          <div className="layerMenu">
            {(Object.keys(layers) as Array<keyof typeof layers>)
              .filter(
                (k) =>
                  (k !== 'compare' || showCompare) &&
                  (!props.lidarLabel || k === 'lidar' || k === 'axes' || k === 'path' || k === 'compare') &&
                  (!props.cloud || !['cost', 'boxes'].includes(k)) &&
                  (k !== 'near' || !props.cloud || props.nearCloud),
              )
              .map((k) => (
                <label className="row" key={k}>
                  <input
                    type="checkbox"
                    checked={k === 'compare' ? active.compare : layers[k]}
                    onChange={() => set({ ...overrides, [k]: !active[k] })}
                  />
                  {k === 'lidar' && props.lidarLabel ? props.lidarLabel : text[k]}
                </label>
              ))}
          </div>
        )}
      </div>}
      {props.cloud?.length === 0 && !props.pose && mapMode === '3d' && (
        <div className="noCloud empty">
          <Scan size={22} /> 此数据源暂无点云
        </div>
      )}
      {props.children}
    </section>
  )
}
