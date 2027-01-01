import { MathUtils, Vector3 } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

/**
 * Camera modes, cycled with C or the on-screen button:
 *
 *   chase   — classic third person, pulls back with speed
 *   orbit   — chase you can swing round the car while driving: drag to look
 *             left, right, up or down, pinch or scroll to pull back. It keeps
 *             following the car the whole time, and recentres itself behind
 *             the car a couple of seconds after you let go.
 *   close   — tighter, lower chase for a sense of speed
 *   hood    — on the bonnet, looking down the road
 *   cockpit — driver's eye, just behind the steering wheel
 *   free    — detached orbit/debug camera (stops following)
 *
 * The chase cameras lag the car deliberately: position and look-at are
 * smoothed with a frame-rate independent exponential, the rig leans back under
 * acceleration and dives forward under braking, and the FOV widens slightly
 * with speed. The camera never enters the car because its offset is clamped to
 * stay outside the chassis box and above the ground.
 */

const MODES = ['chase', 'orbit', 'close', 'hood', 'cockpit', 'free'];

/** Limits for the look-around camera. */
const ORBIT = {
  minPitch: -0.22,
  maxPitch: 1.05,
  minDistance: 3.2,
  maxDistance: 16,
  /** radians per pixel of drag, before the player's sensitivity setting */
  dragYaw: 0.0055,
  dragPitch: 0.004,
  /** seconds of no input before it starts swinging back behind the car */
  recentreAfter: 2.2,
  /** and how fast it gets there once it does */
  recentreRate: 1.6,
};

const RIGS = {
  chase: { offset: new Vector3(0, 2.25, 6.6), look: new Vector3(0, 1.0, -4.5), fov: 55, stiff: 5.5, speedPull: 2.4, sway: 0.85 },
  close: { offset: new Vector3(0, 1.55, 4.3), look: new Vector3(0, 0.95, -5.5), fov: 62, stiff: 8.0, speedPull: 1.5, sway: 0.55 },
  // The interior views are RIGID: they are bolted to the car like a seat or a
  // bonnet mount. Any sway or speed pull there reads as the camera sliding
  // backwards out of the cabin while you accelerate, which is what it did.
  hood: { offset: new Vector3(0, 1.22, -1.05), look: new Vector3(0, 1.0, -14), fov: 66, stiff: 24, speedPull: 0, sway: 0, rigid: true },
  cockpit: { offset: new Vector3(-0.39, 1.12, 0.18), look: new Vector3(-0.38, 0.98, -14), fov: 70, stiff: 30, speedPull: 0, sway: 0, rigid: true },
  // orbit has no fixed offset: the player aims it. `look` is the point on the
  // car it keeps in the middle of the frame.
  orbit: { offset: new Vector3(0, 2.1, 6.4), look: new Vector3(0, 0.95, 0), fov: 58, stiff: 9, speedPull: 0, sway: 0 },
};

export class CameraRig {
  constructor(camera, domElement, target, { settings } = {}) {
    this.camera = camera;
    this.target = target;
    this.settings = settings;
    this.mode = 'chase';

    this.controls = new OrbitControls(camera, domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 2.5;
    this.controls.maxDistance = 120;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0, 0.8, 0);
    this.controls.enabled = false;

    this._desired = new Vector3();
    this._look = new Vector3();
    this._speed01 = 0;
    this._accelSway = 0;
    this._reverseBlend = 0;
    this._lastSpeed = 0;
    this._tmp = new Vector3();

    /**
     * Look-around state, in the CAR's frame rather than the world's: yaw 0 is
     * directly behind the car, so the view keeps following the car's heading
     * while the player holds it off to one side.
     */
    this.orbit = {
      yaw: 0,
      pitch: 0.2,
      distance: RIGS.orbit.offset.z,
      dragging: false,
      pointers: new Map(),
      pinch: 0,
      lastInput: -Infinity,
      elapsed: 0,
    };
    this.#bindLookAround(domElement);
  }

  /**
   * Drag-to-look, on the canvas only.
   *
   * The touch pad's buttons and the steering wheel capture their own pointers,
   * so a thumb on a control never reaches here; anything on the bare canvas
   * does. Two fingers pinch to change the distance, and the wheel does the
   * same with a mouse.
   */
  #bindLookAround(domElement) {
    if (!domElement) return;
    const o = this.orbit;
    const active = () => this.mode === 'orbit';

    const pinchDistance = () => {
      const [a, b] = [...o.pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };

    domElement.addEventListener('pointerdown', (e) => {
      if (!active()) return;
      o.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      o.dragging = true;
      o.lastInput = o.elapsed;
      if (o.pointers.size === 2) o.pinch = pinchDistance();
      try { domElement.setPointerCapture(e.pointerId); } catch { /* unsupported */ }
    });

    domElement.addEventListener('pointermove', (e) => {
      if (!active() || !o.pointers.has(e.pointerId)) return;
      const prev = o.pointers.get(e.pointerId);
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      o.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      o.lastInput = o.elapsed;

      if (o.pointers.size >= 2) {
        const d = pinchDistance();
        if (o.pinch > 0) this.#zoom((o.pinch - d) * 0.02);
        o.pinch = d;
        return;
      }
      const sensitivity = this.settings?.get('cameraSensitivity') ?? 1;
      o.yaw -= dx * ORBIT.dragYaw * sensitivity;
      o.pitch = MathUtils.clamp(o.pitch + dy * ORBIT.dragPitch * sensitivity, ORBIT.minPitch, ORBIT.maxPitch);
      // keep yaw in (-PI, PI] so the recentre always takes the short way round
      o.yaw = Math.atan2(Math.sin(o.yaw), Math.cos(o.yaw));
    });

    const release = (e) => {
      if (!o.pointers.delete(e.pointerId)) return;
      if (o.pointers.size < 2) o.pinch = 0;
      if (o.pointers.size === 0) o.dragging = false;
      o.lastInput = o.elapsed;
    };
    domElement.addEventListener('pointerup', release);
    domElement.addEventListener('pointercancel', release);
    domElement.addEventListener('lostpointercapture', release);

    domElement.addEventListener('wheel', (e) => {
      if (!active()) return;
      e.preventDefault();
      this.#zoom(e.deltaY * 0.004);
      o.lastInput = o.elapsed;
    }, { passive: false });
  }

  #zoom(delta) {
    this.orbit.distance = MathUtils.clamp(this.orbit.distance + delta, ORBIT.minDistance, ORBIT.maxDistance);
  }

  /** Put the look-around camera straight back behind the car. */
  recentre() {
    this.orbit.yaw = 0;
    this.orbit.pitch = 0.2;
    this.orbit.lastInput = -Infinity;
    return this.mode;
  }

  get label() {
    return this.mode;
  }

  setMode(mode) {
    if (!MODES.includes(mode)) return this.mode;
    this.mode = mode;
    this.controls.enabled = mode === 'free';
    if (mode === 'orbit') {
      this.orbit.distance = RIGS.orbit.offset.z;
      this.orbit.elapsed = 0;
      this.recentre();
    }
    if (mode === 'free') {
      // start the free camera where the chase camera was, so it never jumps
      this.controls.target.copy(this.target.position).add(new Vector3(0, 0.9, 0));
      this.controls.update();
    }
    return this.mode;
  }

  cycleMode() {
    return this.setMode(MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
  }

  setTarget(object3D) {
    this.target = object3D;
  }

  /**
   * @param {number} dt seconds
   * @param {object} state { speedKmh, throttle, brake, reversing }
   */
  update(dt, { speedKmh = 0, throttle = 0, brake = 0, reversing = false } = {}) {
    if (this.mode === 'free') {
      this.controls.update();
      return;
    }
    const target = this.target;
    if (!target) return;

    const rig = RIGS[this.mode];
    const sensitivity = this.settings?.get('cameraSensitivity') ?? 1;
    const smoothing = 1 - Math.exp(-rig.stiff * sensitivity * dt);

    // --- look-around: the player aims it, the car carries it ----------------
    if (this.mode === 'orbit') {
      const o = this.orbit;
      o.elapsed += dt;
      // Swing back behind the car once the player has let go for a moment.
      // Without this you can drive a long way facing sideways by accident.
      if (!o.dragging && o.elapsed - o.lastInput > ORBIT.recentreAfter) {
        const k = 1 - Math.exp(-ORBIT.recentreRate * dt);
        o.yaw += (0 - o.yaw) * k;
        o.pitch += (0.2 - o.pitch) * k;
      }
      const cp = Math.cos(o.pitch);
      // spherical, in the car's own frame: yaw 0 sits behind the boot
      this._desired.set(
        Math.sin(o.yaw) * cp * o.distance,
        Math.sin(o.pitch) * o.distance + 0.55,
        Math.cos(o.yaw) * cp * o.distance,
      );
      this._desired.applyQuaternion(target.quaternion).add(target.position);
      this._desired.y = Math.max(this._desired.y, 0.45);
      this._look.copy(rig.look).applyQuaternion(target.quaternion).add(target.position);

      this.camera.position.lerp(this._desired, smoothing);
      this.controls.target.lerp(this._look, smoothing);
      this.camera.lookAt(this.controls.target);
      if (Math.abs(this.camera.fov - rig.fov) > 0.05) {
        this.camera.fov = MathUtils.lerp(this.camera.fov, rig.fov, Math.min(1, dt * 3));
        this.camera.updateProjectionMatrix();
      }
      this._speed01 = 0;
      this._accelSway = 0;
      this._lastSpeed = speedKmh;
      return;
    }

    // --- interior views: fixed to the car, no lag and no inertia -------------
    if (rig.rigid) {
      this._desired.copy(rig.offset).applyQuaternion(target.quaternion).add(target.position);
      this._look.copy(rig.look).applyQuaternion(target.quaternion).add(target.position);
      this.camera.position.copy(this._desired);
      this.controls.target.copy(this._look);
      this.camera.lookAt(this.controls.target);
      if (Math.abs(this.camera.fov - rig.fov) > 0.05) {
        this.camera.fov = rig.fov;
        this.camera.updateProjectionMatrix();
      }
      this._speed01 = 0;
      this._accelSway = 0;
      this._lastSpeed = speedKmh;
      return;
    }

    // speed factor drives the pull-back and the FOV stretch
    const speed01 = MathUtils.clamp(Math.abs(speedKmh) / 240, 0, 1);
    this._speed01 += (speed01 - this._speed01) * Math.min(1, dt * 1.8);

    // acceleration sway: measured from the actual speed change, so a gear
    // change or a collision moves the camera too, not just pedal input
    const accel = (speedKmh - this._lastSpeed) / Math.max(dt, 1e-3) / 3.6; // m/s²
    this._lastSpeed = speedKmh;
    const swayTarget = MathUtils.clamp(accel / 9.81, -1.2, 1.2) * rig.sway + (brake - throttle) * 0.12 * rig.sway;
    this._accelSway += (swayTarget - this._accelSway) * Math.min(1, dt * 5);

    // Reversing keeps the camera BEHIND the car — which is where it is going —
    // and simply tucks in a little and lifts, so more of the ground behind the
    // boot is visible. Swinging the rig round to the nose, as this used to do,
    // flips left and right under the player's thumbs mid-manoeuvre.
    const reverseTarget = reversing && this.mode !== 'cockpit' && this.mode !== 'hood' ? 1 : 0;
    this._reverseBlend += (reverseTarget - this._reverseBlend) * Math.min(1, dt * 2.2);

    this._desired.copy(rig.offset);
    this._desired.z += this._speed01 * rig.speedPull + this._accelSway * 0.55;
    this._desired.y += this._speed01 * -0.12 + Math.max(0, this._accelSway) * 0.12;
    if (this._reverseBlend > 0.01) {
      this._desired.z -= 0.9 * this._reverseBlend;
      this._desired.y += 0.45 * this._reverseBlend;
    }

    // a portrait phone is narrow: pull back and up so the car and the road
    // ahead both fit, instead of the car filling the frame
    if (this.camera.aspect < 0.85 && (this.mode === 'chase' || this.mode === 'close')) {
      this._desired.z *= 1.42;
      this._desired.y *= 1.3;
    }

    // never let the rig end up inside the car
    if (this.mode === 'chase' || this.mode === 'close') {
      const minDistance = 3.1;
      if (Math.abs(this._desired.z) < minDistance) this._desired.z = Math.sign(this._desired.z || 1) * minDistance;
      this._desired.y = Math.max(this._desired.y, 1.25);
    }

    this._desired.applyQuaternion(target.quaternion).add(target.position);
    // and never below the road
    this._desired.y = Math.max(this._desired.y, 0.45);

    this._look.copy(rig.look);
    // look closer to the car when reversing, so the boot and the ground behind
    // it are both in frame
    if (this._reverseBlend > 0.01) {
      this._look.z = MathUtils.lerp(this._look.z, this._look.z * 0.25, this._reverseBlend);
      this._look.y = MathUtils.lerp(this._look.y, this._look.y * 0.6, this._reverseBlend);
    }
    this._look.applyQuaternion(target.quaternion).add(target.position);

    this.camera.position.lerp(this._desired, smoothing);
    this.controls.target.lerp(this._look, smoothing);
    this.camera.lookAt(this.controls.target);

    // portrait also needs a wider lens to keep the horizon in shot
    const fov = rig.fov + this._speed01 * 6 + (this.camera.aspect < 0.85 ? 6 : 0);
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov = MathUtils.lerp(this.camera.fov, fov, Math.min(1, dt * 3));
      this.camera.updateProjectionMatrix();
    }
  }

  /** Snap straight to the ideal pose — used after a reset so nothing swings. */
  snap() {
    if (this.mode === 'free') return;
    const rig = RIGS[this.mode];
    if (this.mode === 'orbit') {
      this.recentre();
      const o = this.orbit;
      const cp = Math.cos(o.pitch);
      this._desired.set(0, Math.sin(o.pitch) * o.distance + 0.55, cp * o.distance);
      this._desired.applyQuaternion(this.target.quaternion).add(this.target.position);
      this._look.copy(rig.look).applyQuaternion(this.target.quaternion).add(this.target.position);
      this.camera.position.copy(this._desired);
      this.controls.target.copy(this._look);
      this.camera.lookAt(this.controls.target);
      return;
    }
    const portrait = this.camera.aspect < 0.85 && (this.mode === 'chase' || this.mode === 'close');
    this._speed01 = 0;
    this._accelSway = 0;
    this._reverseBlend = 0;
    this._lastSpeed = 0;
    this._desired.copy(rig.offset);
    if (portrait) {
      this._desired.z *= 1.42;
      this._desired.y *= 1.3;
    }
    this._desired.applyQuaternion(this.target.quaternion).add(this.target.position);
    this._look.copy(rig.look).applyQuaternion(this.target.quaternion).add(this.target.position);
    this.camera.position.copy(this._desired);
    this.controls.target.copy(this._look);
    this.camera.lookAt(this.controls.target);
  }
}

export { MODES as CAMERA_MODES };
