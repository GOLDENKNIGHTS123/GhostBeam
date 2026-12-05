import { useEffect, useRef } from 'react'

type ConstellationBackgroundProps = {
  isDark: boolean
  isTransferring: boolean
}

type Crosshair = {
  baseX: number
  baseY: number
  x: number
  y: number
  vx: number
  vy: number
}

type PulseWave = { x: number; y: number; age: number }

const GRID_SPACING = 34
const LENS_RADIUS = 240
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount

export default function ConstellationBackground({ isDark, isTransferring }: ConstellationBackgroundProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const modeRef = useRef({ isDark, isTransferring })

  useEffect(() => { modeRef.current = { isDark, isTransferring } }, [isDark, isTransferring])

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d', { alpha: true })
    if (!canvas || !context) return

    let width = 0
    let height = 0
    let dpr = 1
    let frame = 0
    let lastTime = 0
    let grid: Crosshair[] = []
    const targetMouse = { x: -1000, y: -1000 }
    const currentMouse = { x: -1000, y: -1000 }
    const waves: PulseWave[] = []
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const rebuildGrid = () => {
      width = window.innerWidth
      height = window.innerHeight
      dpr = Math.max(1, window.devicePixelRatio || 1)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = '100vw'
      canvas.style.height = '100vh'
      context.setTransform(dpr, 0, 0, dpr, 0, 0)

      const columns = Math.ceil(width / GRID_SPACING) + 2
      const rows = Math.ceil(height / GRID_SPACING) + 2
      const offsetX = (width % GRID_SPACING) / 2
      const offsetY = (height % GRID_SPACING) / 2
      grid = []
      for (let row = -1; row < rows - 1; row++) {
        for (let column = -1; column < columns - 1; column++) {
          const x = offsetX + column * GRID_SPACING
          const y = offsetY + row * GRID_SPACING
          grid.push({ baseX: x, baseY: y, x, y, vx: 0, vy: 0 })
        }
      }
    }

    const onPointerMove = (event: PointerEvent) => {
      targetMouse.x = event.clientX
      targetMouse.y = event.clientY
    }
    const onMouseMove = (event: MouseEvent) => {
      targetMouse.x = event.clientX
      targetMouse.y = event.clientY
    }
    const launchWave = (event: MouseEvent | PointerEvent) => {
      // Pointerdown handles physical input; click is retained for keyboard activation.
      if (event.type === 'click' && event.detail !== 0) return
      waves.push({ x: event.clientX, y: event.clientY, age: 0 })
      if (waves.length > 5) waves.shift()
    }

    const renderFrame = (time: number) => {
      const dt = lastTime ? Math.min((time - lastTime) / 1000, 0.032) : 1 / 60
      lastTime = time
      const { isDark: dark, isTransferring: transferring } = modeRef.current
      const rest = dark ? [161, 161, 170] : [100, 116, 139]
      const activeStart = dark ? [129, 140, 248] : [79, 70, 229]
      const activeEnd = dark ? [192, 132, 252] : [124, 58, 237]
      const maxOpacity = dark ? 0.95 : 0.85
      const elapsed = time * 0.001

      currentMouse.x += (targetMouse.x - currentMouse.x) * 0.18
      currentMouse.y += (targetMouse.y - currentMouse.y) * 0.18
      context.clearRect(0, 0, width, height)

      const pulseFronts = waves.map((wave) => ({
        wave,
        radius: wave.age * 760,
      }))

      for (const point of grid) {
        const dx = currentMouse.x - point.baseX
        const dy = currentMouse.y - point.baseY
        const distance = Math.hypot(dx, dy)
        const intensity = distance < LENS_RADIUS ? Math.pow(1 - distance / LENS_RADIUS, 2) : 0
        const safeDistance = Math.max(distance, 0.001)
        const pull = intensity * 8
        const targetX = point.baseX + (dx / safeDistance) * pull
        const targetY = point.baseY + (dy / safeDistance) * pull

        // A damped spring keeps every crosshair attached to the geometric lattice.
        const spring = 42
        const damping = Math.exp(-10.5 * dt)
        point.vx = (point.vx + (targetX - point.x) * spring * dt) * damping
        point.vy = (point.vy + (targetY - point.y) * spring * dt) * damping
        point.x += point.vx * dt
        point.y += point.vy * dt

        let waveEnergy = 0
        for (const { wave, radius } of pulseFronts) {
          const waveDistance = Math.hypot(point.x - wave.x, point.y - wave.y)
          const band = Math.abs(waveDistance - radius)
          if (band < 42) waveEnergy = Math.max(waveEnergy, (1 - band / 42) * (1 - wave.age / 1.5))
        }

        let red = rest[0]
        let green = rest[1]
        let blue = rest[2]
        let opacity = dark ? 0.14 : 0.16
        let arm = 3.5 + intensity * 3

        if (intensity > 0) {
          const colorMix = clamp((dx / (LENS_RADIUS * 2) + 0.5) * 0.72 + 0.14, 0, 1)
          red = mix(activeStart[0], activeEnd[0], colorMix)
          green = mix(activeStart[1], activeEnd[1], colorMix)
          blue = mix(activeStart[2], activeEnd[2], colorMix)
          opacity = mix(opacity, maxOpacity, intensity)
        }

        if (transferring) {
          const sweep = ((point.x * 0.72 + point.y * 0.38 - elapsed * 180) % 460 + 460) % 460
          const sweepDistance = Math.min(Math.abs(sweep), Math.abs(sweep - 460))
          const transferEnergy = Math.max(0, 1 - sweepDistance / 95) * 0.68
          red = mix(red, 103, transferEnergy)
          green = mix(green, 232, transferEnergy)
          blue = mix(blue, 249, transferEnergy)
          opacity = Math.max(opacity, transferEnergy * (dark ? 0.76 : 0.68))
        }

        if (waveEnergy > 0) {
          red = mix(red, 165, waveEnergy * 0.75)
          green = mix(green, 180, waveEnergy * 0.75)
          blue = mix(blue, 255, waveEnergy * 0.75)
          opacity = Math.max(opacity, waveEnergy * 0.9)
          arm = Math.max(arm, 3.5 + waveEnergy * 2.5)
        }

        context.strokeStyle = `rgba(${Math.round(red)},${Math.round(green)},${Math.round(blue)},${clamp(opacity, 0, 1)})`
        context.lineWidth = 1.25
        context.lineCap = 'square'
        context.beginPath()
        context.moveTo(point.x - arm, point.y)
        context.lineTo(point.x + arm, point.y)
        context.moveTo(point.x, point.y - arm)
        context.lineTo(point.x, point.y + arm)
        context.stroke()
      }

      for (const wave of waves) {
        const progress = wave.age / 1.5
        context.strokeStyle = dark
          ? `rgba(129,140,248,${(1 - progress) * 0.22})`
          : `rgba(79,70,229,${(1 - progress) * 0.2})`
        context.lineWidth = 1
        context.beginPath()
        context.arc(wave.x, wave.y, wave.age * 760, 0, Math.PI * 2)
        context.stroke()
        wave.age += dt
      }
      for (let index = waves.length - 1; index >= 0; index--) {
        if (waves[index].age > 1.5) waves.splice(index, 1)
      }

      if (!reducedMotion.matches) frame = window.requestAnimationFrame(renderFrame)
    }

    const handleResize = () => {
      window.cancelAnimationFrame(frame)
      rebuildGrid()
      // Paint synchronously after changing the backing store so snapping/zoom never leaves a blank frame.
      renderFrame(performance.now())
    }

    let resolutionQuery: MediaQueryList | null = null
    const onResolutionChange = () => {
      resolutionQuery?.removeEventListener('change', onResolutionChange)
      handleResize()
      watchDevicePixelRatio()
    }
    const watchDevicePixelRatio = () => {
      resolutionQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      resolutionQuery.addEventListener('change', onResolutionChange, { once: true })
    }

    const resizeObserver = new ResizeObserver(handleResize)
    resizeObserver.observe(document.documentElement)
    window.addEventListener('resize', handleResize, { passive: true })
    watchDevicePixelRatio()
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('mousemove', onMouseMove, { passive: true })
    window.addEventListener('pointerdown', launchWave, { passive: true })
    window.addEventListener('click', launchWave, { passive: true })

    const onMotionPreference = () => {
      window.cancelAnimationFrame(frame)
      lastTime = 0
      frame = window.requestAnimationFrame(renderFrame)
    }
    reducedMotion.addEventListener('change', onMotionPreference)

    return () => {
      window.cancelAnimationFrame(frame)
      resizeObserver.disconnect()
      window.removeEventListener('resize', handleResize)
      resolutionQuery?.removeEventListener('change', onResolutionChange)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('pointerdown', launchWave)
      window.removeEventListener('click', launchWave)
      reducedMotion.removeEventListener('change', onMotionPreference)
    }
  }, [])

  return <canvas ref={canvasRef} className="crosshair-matrix-canvas" aria-hidden="true" />
}
