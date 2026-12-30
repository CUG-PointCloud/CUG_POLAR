import { createRoot } from 'react-dom/client'
import type { ExtensionContext, PanelExtensionContext } from '@lichtblick/suite'
import App from './App'
import { Feed, Live } from './Live'
import { Link } from './link'
import styles from './style.css'
import bagStyles from './bagLibrary.css'
function mount(target: HTMLElement, context?: PanelExtensionContext) {
  const frame = document.createElement('div')
  frame.style.cssText = 'height:100%;width:100%;min-height:0;overflow:hidden;'
  target.appendChild(frame)
  const shadow = frame.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = styles + '\n' + bagStyles
  const host = document.createElement('div')
  host.style.cssText = 'height:100%;overflow:auto;container-type:inline-size;'
  shadow.append(style, host)
  const root = createRoot(host),
    link = new Link(context)
  const direct = STANDALONE && target.dataset.go2wLive === '1'
  if (direct && location.hash === '#compact') root.render(<Live />)
  else {
    const feed = direct ? new Feed() : undefined
    if (feed) {
      link.mode = 'direct'
      link.state = 'connecting'
    }
    root.render(<App link={link} feed={feed} />)
  }
  return () => {
    root.unmount()
    frame.remove()
  }
}
export function activate(ctx: ExtensionContext) {
  ctx.registerPanel({
    name: 'POLAR',
    initPanel: (context) => mount(context.panelElement, context),
  })
}
declare const STANDALONE: boolean
if (STANDALONE) mount(document.getElementById('app')!)
