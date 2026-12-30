import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

export type WindowRect = { x: number; y: number; w: number; h: number | null }
export type WindowBounds = { minW: number; maxW: number; minH: number; maxH: number }
export type ResizeDir = 'e' | 's' | 'se' | 'w'
export type WindowAnchor = 'bottom-left' | 'bottom-right'
export type ViewportSize = { w: number; h: number }

const EDGE_PAD_X = 8
const EDGE_PAD_TOP = 8
const EDGE_PAD_BOTTOM = 8

function getViewport(): ViewportSize {
  if (typeof window === 'undefined') return { w: 1280, h: 800 }
  return { w: window.innerWidth, h: window.innerHeight }
}

/** 将窗口尺寸与位置夹紧在合法范围和当前浏览器视口内。 */
export function clampWindowRect(
  rect: WindowRect,
  bounds: WindowBounds,
  viewport: ViewportSize,
  estimatedHeight = 320,
): WindowRect {
  const maxAllowedW = Math.max(bounds.minW, Math.min(bounds.maxW, viewport.w - EDGE_PAD_X * 2))
  const w = Math.round(Math.max(bounds.minW, Math.min(maxAllowedW, rect.w)))
  const maxAllowedH = Math.max(
    bounds.minH,
    Math.min(bounds.maxH, viewport.h - EDGE_PAD_TOP - EDGE_PAD_BOTTOM - 8),
  )
  const h =
    rect.h === null ? null : Math.round(Math.max(bounds.minH, Math.min(maxAllowedH, rect.h)))
  const estH = h ?? Math.min(estimatedHeight, maxAllowedH)
  const maxX = Math.max(EDGE_PAD_X, viewport.w - w - EDGE_PAD_X)
  const maxY = Math.max(EDGE_PAD_TOP, viewport.h - estH - EDGE_PAD_BOTTOM)
  const x = Math.round(Math.max(EDGE_PAD_X, Math.min(maxX, rect.x)))
  const y = Math.round(Math.max(EDGE_PAD_TOP, Math.min(maxY, rect.y)))
  return { x, y, w, h }
}

/** 计算首次打开时贴合左下或右下角的默认窗口矩形（h=null 表示先自适应内容高度）。 */
export function computeInitialRect(
  anchor: WindowAnchor,
  initW: number,
  initH: number,
  viewport: ViewportSize,
  margin = 20,
): WindowRect {
  const maxW = Math.max(240, viewport.w - EDGE_PAD_X * 2)
  const w = Math.round(Math.min(initW, maxW))
  const estH = Math.min(initH, Math.max(180, viewport.h - margin * 2))
  const x = anchor === 'bottom-left' ? margin : viewport.w - w - margin
  const y = viewport.h - estH - margin
  return {
    x: Math.round(Math.max(EDGE_PAD_X, Math.min(viewport.w - w - EDGE_PAD_X, x))),
    y: Math.round(Math.max(EDGE_PAD_TOP, Math.min(viewport.h - estH - EDGE_PAD_BOTTOM, y))),
    w,
    h: null,
  }
}

/** 根据拖拽方向与位移计算缩放后的新窗口矩形。 */
export function resizeWindowRect(
  startRect: WindowRect,
  actualHeight: number,
  dir: ResizeDir,
  dx: number,
  dy: number,
  bounds: WindowBounds,
  viewport: ViewportSize,
): WindowRect {
  let nextX = startRect.x
  let nextW = startRect.w
  let nextH: number | null = startRect.h

  if (dir === 'e' || dir === 'se') {
    const maxWFromX = Math.max(bounds.minW, viewport.w - startRect.x - EDGE_PAD_X)
    const maxW = Math.min(bounds.maxW, maxWFromX)
    nextW = Math.max(bounds.minW, Math.min(maxW, startRect.w + dx))
  } else if (dir === 'w') {
    const right = startRect.x + startRect.w
    const maxWFromRight = Math.max(bounds.minW, right - EDGE_PAD_X)
    const maxW = Math.min(bounds.maxW, maxWFromRight)
    nextW = Math.max(bounds.minW, Math.min(maxW, startRect.w - dx))
    nextX = right - nextW
  }

  if (dir === 's' || dir === 'se') {
    const maxHFromY = Math.max(bounds.minH, viewport.h - startRect.y - EDGE_PAD_BOTTOM)
    const maxH = Math.min(bounds.maxH, maxHFromY)
    nextH = Math.max(bounds.minH, Math.min(maxH, actualHeight + dy))
  }

  return clampWindowRect({ x: nextX, y: startRect.y, w: nextW, h: nextH }, bounds, viewport, actualHeight)
}

export function useFloatingWindow({
  open,
  anchor,
  defaultWidth,
  estimatedHeight,
  minW,
  maxW,
  minH,
  maxH,
  margin = 20,
}: {
  open: boolean
  anchor: WindowAnchor
  defaultWidth: number
  estimatedHeight: number
  minW: number
  maxW: number
  minH: number
  maxH: number
  margin?: number
}) {
  const boxRef = useRef<HTMLElement | null>(null)
  const boundsRef = useRef<WindowBounds>({ minW, maxW, minH, maxH })
  boundsRef.current = { minW, maxW, minH, maxH }

  const makeDefault = useCallback(() => {
    const vp = getViewport()
    const raw = computeInitialRect(anchor, defaultWidth, estimatedHeight, vp, margin)
    return clampWindowRect(raw, { minW, maxW, minH, maxH }, vp, estimatedHeight)
  }, [anchor, defaultWidth, estimatedHeight, minW, maxW, minH, maxH, margin])

  const [rect, setRect] = useState<WindowRect>(() => makeDefault())
  const rectRef = useRef(rect)
  rectRef.current = rect
  const hasOpenedRef = useRef(false)

  // 每次打开面板时确保落在当前视口内，并在浏览器窗口缩放时自动夹紧
  useEffect(() => {
    if (!open) return
    const clampToNow = () => {
      const vp = getViewport()
      const actualH = boxRef.current?.getBoundingClientRect().height ?? estimatedHeight
      setRect((prev) => clampWindowRect(prev, boundsRef.current, vp, actualH))
    }
    if (!hasOpenedRef.current) {
      hasOpenedRef.current = true
      setRect(makeDefault())
    } else {
      clampToNow()
    }
    window.addEventListener('resize', clampToNow)
    // 内容展开/折叠导致面板高度变化时（如展开「高级功能」），自动上移并夹紧到当前视口内
    let ro: ResizeObserver | undefined
    const el = boxRef.current
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        clampToNow()
      })
      ro.observe(el)
    }
    return () => {
      window.removeEventListener('resize', clampToNow)
      ro?.disconnect()
    }
  }, [open, makeDefault, estimatedHeight])

  const onDragStart = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if ((e.target as HTMLElement).closest('button')) return
      e.preventDefault()
      const sx = e.clientX
      const sy = e.clientY
      const start = rectRef.current
      const actualH = boxRef.current?.getBoundingClientRect().height ?? estimatedHeight

      const onMove = (ev: PointerEvent) => {
        const vp = getViewport()
        const hNow = boxRef.current?.getBoundingClientRect().height ?? actualH
        const next = clampWindowRect(
          { x: start.x + (ev.clientX - sx), y: start.y + (ev.clientY - sy), w: start.w, h: start.h },
          boundsRef.current,
          vp,
          hNow,
        )
        setRect(next)
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [estimatedHeight],
  )

  const onResizeStart = useCallback(
    (dir: ResizeDir) => (e: ReactPointerEvent<HTMLElement>) => {
      e.preventDefault()
      e.stopPropagation()
      const sx = e.clientX
      const sy = e.clientY
      const start = rectRef.current
      const actualH = boxRef.current?.getBoundingClientRect().height ?? estimatedHeight

      const onMove = (ev: PointerEvent) => {
        const vp = getViewport()
        const next = resizeWindowRect(
          start,
          actualH,
          dir,
          ev.clientX - sx,
          ev.clientY - sy,
          boundsRef.current,
          vp,
        )
        setRect(next)
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [estimatedHeight],
  )

  const reset = useCallback(() => {
    setRect(makeDefault())
  }, [makeDefault])

  return { boxRef, rect, onDragStart, onResizeStart, reset }
}
