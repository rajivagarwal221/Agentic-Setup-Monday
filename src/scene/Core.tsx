import { useRef, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import type { Drive } from './Scene'

/**
 * The reactor — a solid glowing orb.
 *
 * No wireframe, no grid. Just a luminous ball with a hot core and a soft
 * rim; the Particles layer sits in front of it as a dense 3D cloud that
 * covers the surface and spills outward. Together they read as a sphere
 * built from particles, which is the look the reference frame asks for.
 */

const vertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const fragment = /* glsl */ `
  uniform vec3  uColor;
  uniform vec3  uHot;
  uniform float uLevel;
  uniform float uPhase;
  uniform float uOpen;
  uniform float uZoom;
  uniform float uIntensity;

  varying vec2 vUv;

  // -- value noise + fbm ----------------------------------------------------
  vec2 hash(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
  }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(dot(hash(i + vec2(0.0, 0.0)), f - vec2(0.0, 0.0)),
          dot(hash(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0)), u.x),
      mix(dot(hash(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0)),
          dot(hash(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0)), u.x),
      u.y);
  }
  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.02; a *= 0.5; }
    return v;
  }

  #define PI  3.14159265359
  #define TAU 6.28318530718

  // Narrow bright band at a target value t, width w.
  float band(float x, float t, float w) {
    return exp(-pow((x - t) / w, 2.0));
  }

  void main() {
    // Pixel in unit sphere space. Everything scales with uZoom so the sphere
    // sits in the middle of a 5.4x5.4 quad with dark margin around it.
    vec2 p = (vUv * 2.0 - 1.0) * uZoom;
    float r = length(p);

    // The sphere is no longer a solid body — the particle layer IS the
    // sphere. All that remains here is a bright white heart at the centre;
    // intensified so it visibly outshines every orange sun around it.
    float core = exp(-r * 18.0) * (2.6 + uLevel * 1.2);
    // A soft bloom-catching halo right at the core so it does not render
    // as a single aliased pixel at wide zoom.
    float heart = exp(-pow(r * 10.0, 1.5)) * (0.75 + uLevel * 0.3);

    float v = core + heart;

    // The heart runs hot toward uHot; the surrounding falloff keeps the
    // accent so the particles sit on a warm tone rather than flat white.
    vec3 col = mix(uColor, uHot, clamp(core * 0.95, 0.0, 1.0));

    // Radial reveal on power-up: the sphere resolves outward from its centre.
    v *= smoothstep(0.0, 0.35, uOpen - r * 0.45);
    v *= uIntensity;

    gl_FragColor = vec4(col * v, v);
  }
`

const HALF = 2.7
const SPHERE_R = 0.74
/* 20% smaller than before (0.58 / 1.25) so the whole orb + orbit assembly
   sits with more breathing room between it and the side chrome. */
const FIT = 0.464

export function Core({ drive }: { drive: Drive }) {
  const mat = useRef<THREE.ShaderMaterial>(null)
  const mesh = useRef<THREE.Mesh>(null)
  const viewport = useThree((s) => s.viewport)

  const uniforms = useMemo(
    () => ({
      uColor: { value: new THREE.Color('#bba7ff') },
      /* Pure white hot — this is the ONE place in the scene that burns
         truly white, so the central heart reads as the hottest point in
         the entire frame against the lavender particle swarm around it. */
      uHot: { value: new THREE.Color('#ffffff') },
      uLevel: { value: 0 },
      uPhase: { value: 0 },
      uOpen: { value: 0 },
      uZoom: { value: 1.2 },
      uIntensity: { value: 1 },
    }),
    [],
  )

  useFrame((_, dt) => {
    if (!mat.current || !mesh.current) return
    const u = mat.current.uniforms
    const r = drive.reactor

    mesh.current.visible = r.visible
    mesh.current.scale.setScalar(r.scale)

    const fit = Math.min(viewport.width, viewport.height)
    u.uZoom.value = (SPHERE_R * HALF) / (FIT * 0.5 * fit)
    u.uLevel.value += (drive.level - u.uLevel.value) * Math.min(1, dt * 8)
    u.uPhase.value += dt * (0.5 + u.uLevel.value * 0.7) * r.spin
    u.uOpen.value += (drive.open - u.uOpen.value) * Math.min(1, dt * 1.6)
    u.uIntensity.value = r.intensity
    ;(u.uColor.value as THREE.Color).lerp(r.color, Math.min(1, dt * 2.5))
  })

  return (
    <mesh ref={mesh} frustumCulled={false}>
      <planeGeometry args={[5.4, 5.4]} />
      <shaderMaterial
        ref={mat}
        uniforms={uniforms}
        vertexShader={vertex}
        fragmentShader={fragment}
        transparent
        blending={THREE.AdditiveBlending}
        depthWrite={false}
      />
    </mesh>
  )
}
