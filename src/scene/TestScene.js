import {
  ACESFilmicToneMapping,
  AmbientLight,
  BackSide,
  CanvasTexture,
  DirectionalLight,
  Fog,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  WebGLRenderer,
  AxesHelper,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { QUALITY_PRESETS } from '../settings.js';

/** Soft radial blob used as a contact shadow under the car. */
function contactShadowTexture() {
  const s = 256;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(0,0,0,0.78)');
  g.addColorStop(0.35, 'rgba(0,0,0,0.5)');
  g.addColorStop(0.7, 'rgba(0,0,0,0.16)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  return new CanvasTexture(c);
}

/** Vertical gradient sky. One canvas per time of day, both built at startup. */
function skyTexture(stops, { stars = 0 } = {}) {
  const c = document.createElement('canvas');
  // a few pixels wide is enough for a vertical gradient; stars need room
  c.width = stars ? 512 : 8;
  c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  for (const [at, colour] of stops) g.addColorStop(at, colour);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, c.width, 256);

  // Stars only above the horizon, thinning out as they approach it, which is
  // what haze does to them. Deterministic, so the sky does not reshuffle.
  let seed = 20270101;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < stars; i++) {
    const y = rnd() * 118;
    const a = (1 - y / 118) * (0.35 + rnd() * 0.65);
    ctx.fillStyle = `rgba(255,255,248,${a.toFixed(3)})`;
    const r = rnd() < 0.08 ? 1.6 : 0.9;
    ctx.fillRect(rnd() * c.width, y, r, r);
  }

  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  return tex;
}

/**
 * Everything that differs between day and night, in one place.
 *
 * Only the lighting changes — no geometry is swapped and nothing is reloaded,
 * so switching is instant. The city's lit windows and street lamps are not
 * here: `Environment.setNightLevel` owns those, and main.js drives it from the
 * same setting.
 */
const TIMES = {
  day: {
    sky: [[0.0, '#4d7ec4'], [0.45, '#93b4d9'], [0.52, '#c9d3d8'], [0.6, '#5d6a68'], [1.0, '#2f3833']],
    stars: 0,
    fog: { colour: 0x8aa2bb, near: 120, far: 700 },
    sun: { colour: 0xfff4e0, intensity: 2.6, position: [28, 42, 18] },
    ambient: 0.18,
    hemi: { sky: 0xaecbf0, ground: 0x4a4a3f, intensity: 0.75 },
    envScale: 1,
    exposure: 1.05,
  },
  night: {
    /**
     * Not black. A city at night throws enough light back at the sky that the
     * horizon glows orange-brown, and a pure black dome would read as a bug
     * rather than as night.
     */
    sky: [[0.0, '#05070f'], [0.35, '#0b1124'], [0.52, '#1d2338'], [0.6, '#3a3526'], [1.0, '#14161a']],
    stars: 260,
    fog: { colour: 0x141a26, near: 60, far: 420 },
    // the "sun" becomes a moon: cool, soft, and from the other side
    sun: { colour: 0x93a9d6, intensity: 0.42, position: [-34, 48, -22] },
    ambient: 0.1,
    hemi: { sky: 0x2b3a5c, ground: 0x1a1712, intensity: 0.3 },
    // reflections have to come down hard, or the paint mirrors a bright room
    envScale: 0.16,
    exposure: 1.15,
  },
};

export function createTestScene(container, { settings }) {
  const preset = settings.preset;

  const renderer = new WebGLRenderer({
    antialias: preset.antialias,
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, preset.pixelRatio));
  renderer.setSize(container.clientWidth, container.clientHeight);
  renderer.shadowMap.enabled = settings.get('shadows');
  renderer.shadowMap.type = PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = true;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = SRGBColorSpace;
  container.appendChild(renderer.domElement);

  const scene = new Scene();
  scene.fog = new Fog(TIMES.day.fog.colour, TIMES.day.fog.near, TIMES.day.fog.far);

  // both skies are built up front: a canvas each, and switching must not stall
  const skyTextures = {
    day: skyTexture(TIMES.day.sky, { stars: TIMES.day.stars }),
    night: skyTexture(TIMES.night.sky, { stars: TIMES.night.stars }),
  };

  // sky dome (no lighting cost, just a backdrop that matches the fog)
  const sky = new Mesh(
    new SphereGeometry(900, 24, 16),
    new MeshBasicMaterial({ map: skyTextures.day, side: BackSide, fog: false, depthWrite: false }),
  );
  sky.name = 'Sky';
  scene.add(sky);

  // image-based lighting: gives the paint and chrome something to reflect
  const pmrem = new PMREMGenerator(renderer);
  const envTexture = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
  scene.environment = envTexture;

  /** 'day' | 'night'. Read by applySettings, so the two never fight. */
  let timeOfDay = settings.get('timeOfDay') === 'night' ? 'night' : 'day';

  const camera = new PerspectiveCamera(52, container.clientWidth / container.clientHeight, 0.15, 1200);
  camera.position.set(6.5, 2.6, 7.5);
  camera.lookAt(0, 0.8, 0);

  const ambient = new AmbientLight(0xffffff, TIMES.day.ambient);
  scene.add(ambient);

  const hemi = new HemisphereLight(TIMES.day.hemi.sky, TIMES.day.hemi.ground, TIMES.day.hemi.intensity);
  scene.add(hemi);

  const sun = new DirectionalLight(TIMES.day.sun.colour, TIMES.day.sun.intensity);
  sun.name = 'Sun';
  sun.position.set(...TIMES.day.sun.position);
  sun.castShadow = settings.get('shadows');
  sun.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 140;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.035;
  scene.add(sun);
  scene.add(sun.target);

  const applyShadowDistance = (d) => {
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    sun.shadow.camera.updateProjectionMatrix();
  };
  applyShadowDistance(preset.shadowDistance);

  // contact shadow: cheap, always-on darkening right under the car, which sells
  // the "wheels are touching the ground" read even when shadows are off
  const contact = new Mesh(
    new PlaneGeometry(6.6, 3.6),
    new MeshBasicMaterial({ map: contactShadowTexture(), transparent: true, depthWrite: false, opacity: 0.9, toneMapped: false }),
  );
  contact.name = 'ContactShadow';
  contact.rotation.x = -Math.PI / 2;
  contact.renderOrder = 2;
  scene.add(contact);

  const axes = new AxesHelper(3);
  axes.name = 'WorldAxes';
  axes.position.y = 0.02;
  axes.visible = false;
  scene.add(axes);

  /** Keeps the shadow frustum and the contact shadow glued to the car. */
  const follow = (position, quaternion) => {
    const t = TIMES[timeOfDay];
    sun.target.position.copy(position);
    sun.position.set(position.x + t.sun.position[0], position.y + t.sun.position[1], position.z + t.sun.position[2]);
    sun.target.updateMatrixWorld();
    contact.position.set(position.x, 0.012, position.z);
    if (quaternion) {
      const yaw = Math.atan2(
        2 * (quaternion.w * quaternion.y + quaternion.x * quaternion.z),
        1 - 2 * (quaternion.y * quaternion.y + quaternion.z * quaternion.z),
      );
      contact.rotation.z = -yaw;
    }
  };

  const onResize = () => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  };
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', () => setTimeout(onResize, 120));

  /**
   * Day or night. Lighting only — no geometry changes and nothing reloads, so
   * it takes effect on the next frame.
   * @param {'day'|'night'} mode
   */
  const setTimeOfDay = (mode) => {
    timeOfDay = mode === 'night' ? 'night' : 'day';
    const t = TIMES[timeOfDay];
    sky.material.map = skyTextures[timeOfDay];
    sky.material.needsUpdate = true;
    scene.fog.color.setHex(t.fog.colour);
    scene.fog.near = t.fog.near;
    scene.fog.far = t.fog.far;
    sun.color.setHex(t.sun.colour);
    sun.intensity = t.sun.intensity;
    ambient.intensity = t.ambient;
    hemi.color.setHex(t.hemi.sky);
    hemi.groundColor.setHex(t.hemi.ground);
    hemi.intensity = t.hemi.intensity;
    renderer.toneMappingExposure = t.exposure;
    applySettings();
    return timeOfDay;
  };

  /** Re-applies quality/shadow/reflection settings at runtime. */
  const applySettings = () => {
    const p = QUALITY_PRESETS[settings.get('quality')] ?? QUALITY_PRESETS.medium;
    const t = TIMES[timeOfDay];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, p.pixelRatio));
    renderer.shadowMap.enabled = settings.get('shadows');
    sun.castShadow = settings.get('shadows');
    if (sun.shadow.map && sun.shadow.map.width !== p.shadowMapSize) {
      sun.shadow.map.dispose();
      sun.shadow.map = null;
    }
    sun.shadow.mapSize.set(p.shadowMapSize, p.shadowMapSize);
    applyShadowDistance(p.shadowDistance);
    scene.environment = envTexture;
    scene.environmentIntensity = (settings.get('reflections') ? p.envIntensity : 0.35) * t.envScale;
    // the contact shadow is a painted blob: at night there is no sun to cast
    // one, and leaving it on puts a hard daylight smudge under the car
    contact.visible = p.contactShadow && timeOfDay === 'day';
    onResize();
  };

  setTimeOfDay(timeOfDay);

  return { renderer, scene, camera, sun, ambient, hemi, axes, contact, sky, onResize, follow, applySettings, setTimeOfDay, get timeOfDay() { return timeOfDay; } };
}
