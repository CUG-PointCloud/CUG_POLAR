import lightArtwork from './assets/polar-frontend-transparent.svg'
import darkArtwork from './assets/polar-frontend-dark-transparent.svg'

const fullName = 'CUG-POLAR (Point-cloud Optimization, Localization, Automation & Recognition)'
const url = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
const logos = { light: url(lightArtwork), dark: url(darkArtwork) }

export function Brand({ light }: { light: boolean }) {
  return (
    <div className="logo" title={fullName}>
      <img
        className="brandLogo"
        src={light ? logos.light : logos.dark}
        alt="CUG-POLAR"
        aria-label={fullName}
        draggable={false}
      />
    </div>
  )
}
