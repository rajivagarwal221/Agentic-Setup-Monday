import { useRef, useMemo } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import type { Drive } from './Scene'

/**
 * A shell of points around the core. Each one drifts on its own orbit and gets
 * pushed outward by loudness, so the whole cloud expands when MONDAY speaks.
 */

/* Thousands of discrete points clustered into a hollow spherical shell
   around the core. The shell IS the sphere — no solid body underneath,
   just particles making a ball. A thinner outer wisp fills the margin so
   the swarm fades into the surrounding dark instead of ending at a seam. */
const COUNT = 18000
/* Approximate world-unit radius of the Core quad's visible sphere.
   Matches Core.tsx's FIT=0.464 so the shell clings to the actual surface
   (shrunk by 20% from the previous 2.1). */
const SPHERE_R = 1.68

const vertex = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  uniform float uSize;

  attribute float aSeed;
  attribute float aRadius;

  varying float vAlpha;

  void main() {
    float t = uTime * (0.06 + aSeed * 0.05);

    // Rotate each point about Y at its own rate — cheap parallax.
    float c = cos(t), s = sin(t);
    vec3 p = vec3(position.x * c - position.z * s, position.y, position.x * s + position.z * c);

    // Loudness pushes the shell out and adds a little jitter.
    float push = 1.0 + uLevel * 0.35 + sin(uTime * 2.0 + aSeed * 12.0) * 0.02;
    p *= push;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;

    // Full-brightness floor so every particle on the near side blows out
    // and catches the bloom. Outer halo drifters still taper off.
    vAlpha = smoothstep(-11.5, -2.5, mv.z)
           * (1.4 + uLevel * 0.6)
           * (1.0 - aRadius * 0.55);

    // Perspective-correct sizing. The constant is tuned for the default 6-unit
    // camera distance — bigger values make the cloud read as fog, not points.
    gl_PointSize = uSize * (1.0 + uLevel * 0.7) * (13.0 / -mv.z);
  }
`

const fragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying float vAlpha;

  void main() {
    // Each particle is a tiny sun: a bright white-hot pinprick at the centre,
    // a saturated hot ring just outside it, and a soft corona dissolving to
    // the dark. Three layered falloffs, composed by mixing between a near-
    // white highlight and the accent colour.
    vec2 d = gl_PointCoord - 0.5;
    float r = length(d);
    if (r > 0.5) discard;

    // Pinprick core — tight, but capped below the bloom threshold so the
    // orange hue survives instead of washing to white.
    float core = exp(-r * 42.0) * 1.1;
    // Saturated mid ring — the body of the sun.
    float body = exp(-r * 9.0) * 0.75;
    // Soft corona — wide gaussian halo that fades into the dark.
    float halo = exp(-pow(r * 3.5, 2.0)) * 0.5;

    float v = (core + body + halo) * vAlpha * uIntensity;

    // Blend from the accent hue in the halo to a hot PALE VIOLET at the
    // core — each sun stays in the lavender family rather than blowing to
    // white. The only white-hot point in the scene is the central heart.
    vec3 hot = mix(uColor, vec3(0.86, 0.76, 1.0), clamp(core * 0.9, 0.0, 1.0));
    vec3 col = mix(uColor, hot, clamp(core + body * 0.4, 0.0, 1.0));

    // A gentle hard edge at the quad border so the corona does not read as a
    // sharp disc when alpha stacks hit 1.
    float edge = 1.0 - smoothstep(0.46, 0.5, r);
    gl_FragColor = vec4(col * v, v * edge);
  }
`

export function Particles({ drive }: { drive: Drive }) {
  const mat = useRef<THREE.ShaderMaterial>(null)
  const pts = useRef<THREE.Points>(null)

  const { positions, seeds, radii } = useMemo(() => {
    const positions = new Float32Array(COUNT * 3)
    const seeds = new Float32Array(COUNT)
    const radii = new Float32Array(COUNT)
    for (let i = 0; i < COUNT; i++) {
      // Even distribution on a sphere.
      const u = Math.random() * 2 - 1
      const theta = Math.random() * Math.PI * 2
      const r = Math.sqrt(1 - u * u)
      /* 85% of the budget sits in a tight shell hugging the sphere radius,
         with a narrow jitter in both directions — this is the ball itself.
         The remaining 15% is a sparse halo drifting outward so the swarm
         dissolves into the background rather than ending at a hard seam. */
      const shell = i < COUNT * 0.85
      let radius: number
      if (shell) {
        // Thin shell: ±8% around SPHERE_R, biased slightly to the surface.
        const jitter = (Math.random() + Math.random() - 1) * 0.08
        radius = SPHERE_R * (1 + jitter)
      } else {
        radius = SPHERE_R * (1.1 + Math.pow(Math.random(), 1.4) * 1.2)
      }
      positions[i * 3] = Math.cos(theta) * r * radius
      positions[i * 3 + 1] = u * radius
      positions[i * 3 + 2] = Math.sin(theta) * r * radius
      seeds[i] = Math.random()
      // 0 for a shell particle, up to 1 for the furthest halo drifter —
      // the fragment shader uses this to fade the outer ones further.
      radii[i] = shell ? 0 : Math.min(1, (radius / SPHERE_R - 1.1) / 1.2)
    }
    return { positions, seeds, radii }
  }, [])

  const uniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uLevel: { value: 0 },
      /* Large, bright lavender motes so every one of the 18 000 particles
         reads as a distinct glowing point rather than background dust. */
      uSize: { value: 3.6 },
      uColor: { value: new THREE.Color('#dfd2ff') },
      uIntensity: { value: 1 },
    }),
    [],
  )

  useFrame((state, dt) => {
    if (!mat.current || !pts.current) return
    const u = mat.current.uniforms
    pts.current.visible = drive.reactor.visible
    u.uIntensity.value = drive.reactor.intensity
    u.uTime.value = state.clock.elapsedTime
    u.uLevel.value += (drive.level - u.uLevel.value) * Math.min(1, dt * 6)
    ;(u.uColor.value as THREE.Color).lerp(drive.color, Math.min(1, dt * 3))
  })

  // Each point's own orbit runs at a constant per-particle rate, so unlike the
  // core the shader can take the clock directly — nothing here rescales time by
  // a value that changes. Culling, though, is off for the same reason as the
  // core: loudness pushes the shell out past its authored radius.
  return (
    <points ref={pts} frustumCulled={false}>
      <bufferGeometry>
        <bufferAttribute
          attach="attributes-position"
          args={[positions, 3]}
        />
        <bufferAttribute attach="attributes-aSeed" args={[seeds, 1]} />
        <bufferAttribute attach="attributes-aRadius" args={[radii, 1]} />
      </bufferGeometry>
      <shaderMaterial
        ref={mat}
        uniforms={uniforms}
        vertexShader={vertex}
        fragmentShader={fragment}
        transparent
        blending={THREE.AdditiveBlending}
        depthWrite={false}
      />
    </points>
  )
}
