import artwork from './assets/polar-frontend-transparent.svg'

const fullName = 'POLAR (Point-cloud Optimization, Localization, Automation & Recognition)'
// Keep the supplied geometry and reserve the same wordmark width across system fonts.
const lightSvg = artwork.replace('<text ', '<text textLength="488" lengthAdjust="spacingAndGlyphs" ')
const darkSvg = lightSvg
  .replaceAll('#0A2E6E', '#82B8FF')
  .replaceAll('#1A56C4', '#519BFF')
  .replace('fill="#82B8FF">POLAR', 'fill="#F1F6FF">POLAR')
const url = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
const logos = { light: url(lightSvg), dark: url(darkSvg) }

export function Brand({ light }: { light: boolean }) {
  return (
    <div className="logo" title={fullName}>
      <img
        className="brandLogo"
        src={light ? logos.light : logos.dark}
        alt="POLAR"
        aria-label={fullName}
        draggable={false}
      />
    </div>
  )
}
