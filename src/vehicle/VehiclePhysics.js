import { Euler, Quaternion, Vector3 } from 'three';
import { VEHICLE_TUNING } from '../vehicleConfig.js';
import { terrain, SURFACES } from '../scene/Terrain.js';
import { Drivetrain } from './Drivetrain.js';

/**
 * VehiclePhysics — Rapier 3D rigid body + ray-cast wheels.
 *
 * The GLB is NEVER a collider. The car is simulated as:
 *   - one dynamic rigid body with a single cuboid chassis collider,
 *   - four ray-cast wheels (Rapier's DynamicRayCastVehicleController), each
 *     with its own spring/damper suspension and tyre friction,
 *   - a drivetrain on top: torque curve, 8-speed automatic, engine braking,
 *   - rolling resistance, aerodynamic drag and downforce applied to the body.
 *
 * Sign conventions match the visual side: +Y up, -Z forward, +X right.
 * Rapier's vehicle controller works in +Z-forward terms, so the engine force
 * and steering signs are flipped once, here, via FORWARD_SIGN / STEER_SIGN.
 */

const WHEEL_ORDER = ['frontLeft', 'frontRight', 'rearLeft', 'rearRight'];

/** Rapier's forward axis is +Z; the project's forward is -Z. */
const FORWARD_SIGN = -1;
/** Positive steering input means "left"; Rapier steers about +Y the same way. */
const STEER_SIGN = 1;

export class VehiclePhysics {
  /**
   * @param {typeof import('@dimforge/rapier3d-compat')} RAPIER
   * @param {import('@dimforge/rapier3d-compat').World} world
   * @param {import('./VehicleVisual.js').VehicleVisual} visual
   */
  constructor(RAPIER, world, visual, tuning = VEHICLE_TUNING) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.visual = visual;
    this.tuning = tuning;

    this.drivetrain = new Drivetrain(tuning);
    this.input = { throttle: 0, brake: 0, handbrake: false, steer: 0 };
    this.steering = 0;
    this.ready = false;
    this.telemetry = {
      speedKmh: 0, speedMps: 0, rpm: 0, gear: '1', wheelsOnGround: 0,
      engineForce: 0, brakeForce: 0, steeringDeg: 0, dragN: 0, rollingN: 0, shifting: false,
    };

    this._q = new Quaternion();
    this._v = new Vector3();
    this._fwd = new Vector3();
    this._right = new Vector3();
    this._euler = new Euler();
    this._prevSpeed = 0;
    this.forceReverse = false;

    this.spawn = { position: new Vector3(0, 0.08, 0), rotation: new Quaternion() };
    /**
     * Per wheel: how far it has dug itself into loose ground, 0 … 1, and what
     * it is standing on. Only meaningful on a surface Terrain calls loose.
     */
    this.wheelSink = [0, 0, 0, 0];
    this.wheelSurface = [SURFACES.asphalt, SURFACES.asphalt, SURFACES.asphalt, SURFACES.asphalt];
    /** Slow average of each wheel's suspension force, for the peak detector. */
    this.wheelLoadAvg = [0, 0, 0, 0];
    /** Current friction coefficient per wheel, after surface and sink. */
    this.wheelGrip = [
      tuning.tyre.frictionSlip, tuning.tyre.frictionSlip,
      tuning.tyre.frictionSlip, tuning.tyre.frictionSlip,
    ];
    this.tractionLimit = 0;
    this.wheelspin = false;
    this.digging = false;
    this.packing = 0;
    this.cornerLoad = (tuning.mass * 9.81) / 4;
    this.#create();
  }

  /**
   * Take the car out of the physics world. Removing the rigid body takes its
   * collider and the ray-cast vehicle controller with it, so swapping car
   * leaves nothing of the old one behind to collide with.
   */
  dispose() {
    this.ready = false;
    if (this.body) {
      this.world.removeRigidBody(this.body);
      this.body = null;
      this.collider = null;
      this.vehicle = null;
    }
  }

  /** Chassis cuboid + wheels, all derived from the measured visual. */
  #create() {
    const { RAPIER, world, visual, tuning } = this;
    const m = visual.measurements;
    const inset = tuning.chassisInset;

    const half = {
      x: (m.width * inset.width) / 2,
      y: (m.height * inset.height) / 2,
      z: (m.length * inset.length) / 2,
    };
    // sit the box just above the sills so it does not scrape on kerbs
    const centreY = m.height * 0.5;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(this.spawn.position.x, this.spawn.position.y, this.spawn.position.z)
      // No artificial linear damping: aerodynamic drag and rolling resistance
      // are applied explicitly in #applyResistance, and Rapier's damping would
      // otherwise dominate them (it scales with mass × velocity) and cap the
      // top speed at ~170 km/h.
      .setLinearDamping(0)
      .setAngularDamping(0.35)
      .setCanSleep(false);
    this.body = world.createRigidBody(bodyDesc);

    const colliderDesc = RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z)
      .setTranslation(0, centreY, 0)
      .setDensity(0) // mass comes from setAdditionalMassProperties below
      .setFriction(0.4)
      .setRestitution(0.1);
    this.collider = world.createCollider(colliderDesc, this.body);

    // explicit mass + inertia + a low centre of mass, so it corners like a car
    const mass = tuning.mass;
    const com = {
      x: tuning.centreOfMassOffset[0],
      y: centreY + tuning.centreOfMassOffset[1],
      z: tuning.centreOfMassOffset[2],
    };
    const w = half.x * 2;
    const h = half.y * 2;
    const l = half.z * 2;
    this.body.setAdditionalMassProperties(
      mass,
      com,
      { x: (mass / 12) * (h * h + l * l), y: (mass / 12) * (w * w + l * l), z: (mass / 12) * (w * w + h * h) },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );

    this.chassisHalf = half;
    this.chassisCentreY = centreY;

    // ---- wheels -------------------------------------------------------------
    this.controller = world.createVehicleController(this.body);
    this.controller.indexUpAxis = 1;
    this.controller.setIndexForwardAxis = 2;

    const susp = tuning.suspension;
    this.wheelKeys = [];

    // Static sag: the springs compress under the car's own weight, so the body
    // would come to rest below the height the model was authored at. Rapier's
    // spring force is stiffness × compression × mass, which puts the sag per
    // corner at g / (4 × stiffness). Shortening the connection distance by that
    // much makes the loaded car settle exactly at its design ride height —
    // verified by measurement: body y ≈ 0 with all four wheels on the ground.
    this.staticSag = 9.81 / (4 * susp.stiffness);

    for (const key of WHEEL_ORDER) {
      const wheel = visual.wheels[key];
      if (!wheel) continue;
      const connection = {
        x: wheel.center.x,
        y: wheel.restY + susp.restLength - this.staticSag,
        z: wheel.center.z,
      };
      this.controller.addWheel(
        connection,
        { x: 0, y: -1, z: 0 }, // suspension direction
        { x: -1, y: 0, z: 0 }, // axle
        susp.restLength,
        wheel.radius,
      );
      const i = this.wheelKeys.length;
      this.controller.setWheelSuspensionStiffness(i, susp.stiffness);
      this.controller.setWheelSuspensionCompression(i, susp.compression);
      this.controller.setWheelSuspensionRelaxation(i, susp.relaxation);
      this.controller.setWheelMaxSuspensionTravel(i, susp.maxTravel);
      this.controller.setWheelMaxSuspensionForce(i, susp.maxForce);
      this.controller.setWheelFrictionSlip(i, tuning.tyre.frictionSlip);
      this.controller.setWheelSideFrictionStiffness(i, tuning.tyre.sideFrictionStiffness);
      this.wheelKeys.push(key);
    }

    // The suspension rays start inside the chassis box, so the vehicle's own
    // colliders must be filtered out or every ray reports a hit at distance 0
    // and the car never touches the ground.
    this._rayFilter = (collider) => collider.parent()?.handle !== this.body.handle;

    this.ready = this.wheelKeys.length === 4;
    if (!this.ready) {
      this.error = `only ${this.wheelKeys.length}/4 wheels could be attached to the physics vehicle`;
    }
    this.restLength = susp.restLength;
  }

  isDriven(key) {
    const axle = this.tuning.drivenAxle;
    if (axle === 'all') return true;
    return axle === 'front' ? key.startsWith('front') : key.startsWith('rear');
  }

  setInput(input) {
    Object.assign(this.input, input);
  }

  /**
   * Explicit reverse, for the on-screen R button. Engages only at a standstill,
   * exactly like the automatic would; releasing it goes back to drive.
   */
  requestReverse(on) {
    this.forceReverse = on;
    if (on && Math.abs(this.speedMps) < 1.5) {
      this.drivetrain.gear = -1;
      this.drivetrain.brakeWasReleased = false;
    } else if (!on && this.drivetrain.gear === -1 && Math.abs(this.speedMps) < 1.5) {
      this.drivetrain.gear = 1;
    }
    return this.drivetrain.gear === -1;
  }

  /** Sideways velocity of the chassis, m/s — how much the car is sliding. */
  get lateralSpeed() {
    const v = this.body.linvel();
    this._v.set(v.x, v.y, v.z);
    const rot = this.body.rotation();
    this._q.set(rot.x, rot.y, rot.z, rot.w);
    this._right.set(1, 0, 0).applyQuaternion(this._q);
    return this._v.dot(this._right);
  }

  /** Signed forward speed in m/s (+ = driving forwards). */
  get speedMps() {
    const v = this.body.linvel();
    this._v.set(v.x, v.y, v.z);
    const rot = this.body.rotation();
    this._q.set(rot.x, rot.y, rot.z, rot.w);
    this._fwd.set(0, 0, -1).applyQuaternion(this._q);
    return this._v.dot(this._fwd);
  }

  update(dt) {
    if (!this.ready) return this.telemetry;
    const { controller, tuning, input } = this;
    const steerCfg = tuning.steering;

    // ---- steering: rate-limited, and tightened with speed -------------------
    const speed = this.speedMps;
    const absSpeed = Math.abs(speed);
    const maxAngle = this.#maxSteerAngle(absSpeed);
    const sensitivity = this.steeringSensitivity ?? 1;
    const target = input.steer * maxAngle * Math.min(1, sensitivity);
    const rate = (input.steer === 0 ? steerCfg.returnRate : steerCfg.turnRate * sensitivity) * maxAngle;
    const delta = target - this.steering;
    this.steering += Math.sign(delta) * Math.min(Math.abs(delta), rate * dt);

    // ---- drivetrain ---------------------------------------------------------
    const wheelRadius = this.visual.wheelRadius;
    const drivenIndex = this.wheelKeys.findIndex((k) => this.isDriven(k));
    const wheelAngular = speed / wheelRadius;

    // With the on-screen R latch the pedals swap round, so GAS drives the car
    // backwards and BRAKE stops it — which is what a player expects after
    // deliberately selecting reverse.
    const swapped = this.forceReverse && this.drivetrain.gear === -1;
    const pedals = swapped
      ? { throttle: input.brake, brake: input.throttle }
      : { throttle: input.throttle, brake: input.brake };
    this.drivetrain.lockReverse = this.forceReverse;
    const drive = this.drivetrain.update(dt, pedals, wheelAngular, speed, wheelRadius);

    /**
     * Traction limit.
     *
     * Rapier's `frictionSlip` governs the SIDE force a wheel can take; it does
     * not cap the drive force at all. Measured: sweeping it from 1.28 down to
     * 0.35 left 0–100 km/h at 2.9 s to the tenth, which is why a rear-driven
     * car was out-accelerating the all-wheel-drive ones — all the torque went
     * down whatever the two rear tyres could actually hold.
     *
     * So the cap is applied here, where it belongs: a tyre transmits at most
     * `mu × the load it is carrying`, and the load comes from the suspension,
     * so weight transfer under acceleration is already in it. This is what
     * makes rear-wheel drive cost something, and it is also what finally makes
     * loose ground cut traction rather than only adding drag.
     */
    const drivenCount = this.wheelKeys.filter((k) => this.isDriven(k)).length || 1;
    let tractionLimit = 0;
    for (let i = 0; i < this.wheelKeys.length; i++) {
      if (!this.isDriven(this.wheelKeys[i])) continue;
      const load = this.controller.wheelSuspensionForce?.(i) ?? this.cornerLoad;
      tractionLimit += (this.wheelGrip[i] ?? tuning.tyre.frictionSlip) * Math.max(0, load);
    }
    this.tractionLimit = tractionLimit;
    const demanded = drive.engineForce;
    const delivered = Math.sign(demanded) * Math.min(Math.abs(demanded), tractionLimit);
    this.wheelspin = Math.abs(demanded) > tractionLimit * 1.02 && Math.abs(demanded) > 1;
    const perWheelForce = (delivered / drivenCount) * FORWARD_SIGN;

    // ---- brakes -------------------------------------------------------------
    const brakes = tuning.brakes;
    // In reverse gear the pedals swap: BRAKE drives backwards, GAS slows down.
    const brakeInput = drive.direction === -1 ? pedals.throttle : pedals.brake;
    const frontBrake = brakeInput * brakes.maxBrakeForce;
    const rearBrake = brakeInput * brakes.maxBrakeForce * brakes.rearBias;
    const handbrake = input.handbrake ? brakes.handbrakeForce : 0;

    const ackermann = this.#ackermannAngles(this.steering);
    // Rapier (like Bullet) only honours the brake on a wheel when no engine
    // force is set on it, so the two are mutually exclusive: pressing the brake
    // pedal cuts drive torque, exactly as lifting off would in a real car.
    const braking = brakeInput > 0.02 || handbrake > 0;
    let wheelsOnGround = 0;

    for (let i = 0; i < this.wheelKeys.length; i++) {
      const key = this.wheelKeys[i];
      const front = key.startsWith('front');

      controller.setWheelEngineForce(i, !braking && this.isDriven(key) ? perWheelForce : 0);

      const requested = front ? frontBrake : rearBrake + handbrake;
      controller.setWheelBrake(i, braking ? requested : 0);
      controller.setWheelSteering(i, front ? ackermann[key] * STEER_SIGN : 0);
      if (controller.wheelIsInContact(i)) wheelsOnGround += 1;
    }

    // ---- resistive forces on the chassis ------------------------------------
    this.#updateTerrain(dt, speed, drive.engineForce);
    const { dragN, rollingN } = this.#applyResistance(dt, speed, wheelsOnGround);

    controller.updateVehicle(dt, undefined, undefined, this._rayFilter);

    // safety net: if the car leaves the world (fell off an edge, launched off a
    // ramp into orbit) put it back on the spawn point instead of falling forever
    if (this.body.translation().y < -5) this.reset();

    // grip telemetry for the dashboard lamps
    const lateral = this.lateralSpeed;
    const decel = (this._prevSpeed - speed) / Math.max(dt, 1e-4); // m/s²
    this._prevSpeed = speed;
    const tractionLoss = Math.abs(lateral) > 1.4 && Math.abs(speed) > 2;
    const absActive = braking && Math.abs(speed) > 2.5 && decel > 8.0;

    this.telemetry = {
      speedMps: speed,
      speedKmh: speed * 3.6,
      lateralSpeed: lateral,
      tractionLoss,
      absActive,
      rpm: drive.rpm,
      gear: drive.gear,
      shifting: drive.shifting,
      wheelsOnGround,
      engineForce: drive.engineForce,
      brakeForce: braking ? frontBrake + rearBrake + handbrake : 0,
      braking,
      steeringDeg: (this.steering * 180) / Math.PI,
      dragN,
      rollingN,
      throttle: input.throttle,
      brake: input.brake,
      handbrake: input.handbrake,
      airborne: wheelsOnGround === 0,
      surface: this.surfaceLabel,
      stuck: this.stuckness,
      digging: this.digging,
      wheelspin: this.wheelspin,
      tractionLimit: this.tractionLimit,
    };
    return this.telemetry;
  }

  /**
   * Loose ground, per wheel, per step.
   *
   * Three things happen here, and they are the reason Recovery Mode is worth
   * having rather than being an animation:
   *
   *  1. A loose surface cuts the tyre's grip outright (sand is about half).
   *  2. A wheel that is driving hard while the car is not moving DIGS IN. The
   *     sim has no independent wheel-spin state — the drivetrain derives wheel
   *     speed from road speed — so "spinning" is taken as "lots of engine force
   *     and almost no road speed", which is the same situation a player is in
   *     when they bury a car.
   *  3. A load peak PACKS IT BACK DOWN. Any peak does: a kerb, a bump, or the
   *     GLS pumping its suspension. That is deliberately not special-cased to
   *     Recovery Mode — the assist earns its effect through the physics rather
   *     than being handed one.
   *
   * @param {number} dt
   * @param {number} speed road speed, m/s
   * @param {number} engineForce current drive force, N
   */
  #updateTerrain(dt, speed, engineForce) {
    const peakLoad = this.cornerLoad * 1.3;

    /**
     * A wheel digs in when it is slipping, and it slips when the drivetrain
     * asks for more force than the tyre can transmit. That is a real test, not
     * a proxy: available traction is the friction coefficient times the load
     * on the driven wheels, and the drive force is a number the drivetrain
     * already computed. Below the limit the car just drives across the sand;
     * above it, the wheels spin and the hole starts.
     *
     * An earlier version keyed this off "throttle down and road speed near
     * zero", which never fired — the car accelerated past the threshold in a
     * third of a second and sailed out of the pit having dug nothing.
     */
    let driven = 0;
    let traction = 0;
    for (let i = 0; i < this.wheelKeys.length; i++) {
      if (!this.isDriven(this.wheelKeys[i])) continue;
      driven += 1;
      const surface = this.wheelSurface[i];
      traction += this.tuning.tyre.frictionSlip * surface.grip * (1 - 0.75 * this.wheelSink[i]) * this.cornerLoad;
    }
    const digging = driven > 0 && Math.abs(speed) < 8 && Math.abs(engineForce) > traction;
    this.tractionDemand = traction > 0 ? Math.abs(engineForce) / traction : 0;
    this.digging = digging;
    this.packing = Math.max(0, this.packing - dt * 4);

    for (let i = 0; i < this.wheelKeys.length; i++) {
      let surface = SURFACES.asphalt;
      if (this.controller.wheelIsInContact(i)) {
        const p = this.controller.wheelContactPoint(i);
        if (p) surface = terrain.surfaceAt(p.x, p.z);
      }
      this.wheelSurface[i] = surface;

      const load = this.controller.wheelSuspensionForce?.(i) ?? 0;
      /**
       * A PEAK is a load well above what this corner has been carrying
       * lately, not above its static share. Squat under acceleration raises
       * the rear corners for seconds at a time, and an earlier version read
       * that as a continuous hammering: it packed the sand as fast as the
       * wheels dug it, and `sink` sat at exactly zero for the whole run. A
       * low-pass of the corner's own load gives a baseline that squat moves
       * with, so only genuine strikes — a kerb, a bump, the GLS pumping its
       * suspension — count.
       */
      /**
       * The averaging window has to be much SLOWER than anything that makes
       * peaks, or it just follows them and sees none. At a 0.4 s time constant
       * it chased the GLS's 1.25 Hz suspension pump and the sand never packed
       * down at all; 2 s leaves the pump as peaks above a steady baseline,
       * while still drifting with a long squat.
       */
      const avg = this.wheelLoadAvg[i] || load;
      this.wheelLoadAvg[i] = avg + (load - avg) * Math.min(1, dt * 0.5);
      /**
       * 1.15, not 1.3. Measured on the GLS bouncing in sand, the pump's peaks
       * came in around 1.21 × the baseline and mostly missed a 1.3 threshold,
       * so the hole packed down to half and stopped there. The car then sat on
       * the edge of being able to move — about 8 kN of traction against 7.5 kN
       * of drag — which is realistic but leaves the player with no way out.
       */
      const peak = load > this.wheelLoadAvg[i] * 1.15 && load > this.cornerLoad * 0.8;

      let sink = this.wheelSink[i];
      if (surface.loose) {
        if (digging) sink += surface.sinkRate * dt;
        if (peak) {
          sink -= surface.compaction * dt * Math.min(2.5, load / Math.max(1, this.wheelLoadAvg[i]));
          this.packing = 1;
        }
        // and simply rolling over it packs it a little too
        if (Math.abs(speed) > 1.5) sink -= 0.08 * dt;
      } else {
        // back on tarmac: the hole is behind you
        sink -= 1.5 * dt;
      }
      this.wheelSink[i] = Math.max(0, Math.min(1, sink));

      const grip = this.tuning.tyre.frictionSlip * surface.grip * (1 - 0.75 * this.wheelSink[i]);
      this.wheelGrip[i] = grip;
      this.controller.setWheelFrictionSlip(i, grip);
    }
  }

  /** Mean sink across the four wheels, for the HUD. */
  get stuckness() {
    let sum = 0;
    for (const s of this.wheelSink) sum += s;
    return sum / Math.max(1, this.wheelKeys.length);
  }

  /** The surface most of the wheels are on, for the HUD. */
  get surfaceLabel() {
    let loose = 0;
    for (let i = 0; i < this.wheelKeys.length; i++) if (this.wheelSurface[i].loose) loose++;
    return loose >= 2 ? this.wheelSurface.find((s) => s.loose)?.label ?? 'asphalt' : 'asphalt';
  }

  /** Inner wheel turns more than the outer one, from the measured track/wheelbase. */
  #ackermannAngles(delta) {
    const wheelbase = this.visual.wheelbase ?? 2.98;
    const track = this.visual.trackFront ?? 1.63;
    if (Math.abs(delta) < 1e-4) return { frontLeft: 0, frontRight: 0 };
    const radius = wheelbase / Math.tan(Math.abs(delta));
    const inner = Math.atan(wheelbase / (radius - track / 2));
    const outer = Math.atan(wheelbase / (radius + track / 2));
    const sign = Math.sign(delta);
    // positive steering = left, so the left wheel is the inner one
    return sign > 0
      ? { frontLeft: inner * sign, frontRight: outer * sign }
      : { frontLeft: outer * sign, frontRight: inner * sign };
  }

  #maxSteerAngle(absSpeed) {
    const s = this.tuning.steering;
    const t = Math.min(1, absSpeed / s.speedForMinAngle);
    const deg = s.maxAngleDeg + (s.minAngleDegAtSpeed - s.maxAngleDeg) * t;
    return (deg * Math.PI) / 180;
  }

  /** Aerodynamic drag, downforce and rolling resistance as body forces. */
  #applyResistance(dt, speed, wheelsOnGround) {
    const aero = this.tuning.aero;
    // Rapier keeps user forces until they are explicitly cleared, so last
    // step's drag/rolling must go before this step's are added — otherwise they
    // pile up every frame and the car can barely move.
    this.body.resetForces(false);
    this.body.resetTorques(false);
    const v = this.body.linvel();
    this._v.set(v.x, v.y, v.z);
    const vLen = this._v.length();

    let dragN = 0;
    if (vLen > 0.05) {
      dragN = 0.5 * aero.airDensity * aero.dragCoefficient * aero.frontalArea * vLen * vLen;
      this._v.normalize().multiplyScalar(-dragN);
      this.body.addForce({ x: this._v.x, y: this._v.y, z: this._v.z }, true);
    }

    // downforce grows with speed and helps grip at motorway pace
    const down = 0.5 * aero.airDensity * aero.downforceCoefficient * aero.frontalArea * vLen * vLen;
    if (down > 1) this.body.addForce({ x: 0, y: -down, z: 0 }, true);

    // rolling resistance: constant retarding force while wheels touch ground
    let rollingN = 0;
    if (wheelsOnGround > 0 && Math.abs(speed) > 0.08) {
      // loose ground drags far more than tarmac, and a dug-in wheel more again
      let extra = 0;
      for (let i = 0; i < this.wheelKeys.length; i++) {
        extra += this.wheelSurface[i].rolling * (0.35 + this.wheelSink[i]);
      }
      const coefficient = this.tuning.tyre.rollingResistance + extra / Math.max(1, this.wheelKeys.length);
      rollingN = coefficient * this.tuning.mass * 9.81 * (wheelsOnGround / 4);
      const rot = this.body.rotation();
      this._q.set(rot.x, rot.y, rot.z, rot.w);
      this._fwd.set(0, 0, -1).applyQuaternion(this._q).multiplyScalar(-Math.sign(speed) * rollingN);
      this.body.addForce({ x: this._fwd.x, y: this._fwd.y, z: this._fwd.z }, true);
    }

    return { dragN, rollingN };
  }

  /**
   * Copies the physics state onto the visual: body transform, wheel rotation,
   * steering pivots, suspension travel and the steering wheel in the cabin.
   */
  syncVisual() {
    if (!this.ready) return;
    // the GLB's own steering wheel, geared through the steering ratio
    this.visual.setSteeringWheelAngle?.(this.steering);
    const t = this.body.translation();
    const r = this.body.rotation();
    this.visual.root.position.set(t.x, t.y, t.z);
    this.visual.root.quaternion.set(r.x, r.y, r.z, r.w);

    for (let i = 0; i < this.wheelKeys.length; i++) {
      const key = this.wheelKeys[i];
      const wheel = this.visual.wheels[key];
      if (!wheel) continue;

      // rolling: Rapier accumulates the wheel angle for us
      const rotation = this.controller.wheelRotation(i) ?? 0;
      wheel.spin.rotation.x = -rotation * FORWARD_SIGN;

      // steering
      if (key.startsWith('front')) {
        wheel.pivot.rotation.y = (this.controller.wheelSteering(i) ?? 0) * STEER_SIGN;
      }

      // suspension travel
      const length = this.controller.wheelSuspensionLength(i);
      if (typeof length === 'number') {
        wheel.pivot.position.y = wheel.restY - this.staticSag + (this.restLength - length);
      }
    }
  }

  /** Puts the car back on its spawn point, upright and stopped. */
  /**
   * Full reset: position, rotation, both velocities, steering, gear, drivetrain
   * state and the pedal inputs. Used by R and the on-screen button when the car
   * is flipped or wedged.
   */
  reset(position = this.spawn.position, heading = 0) {
    this.wheelSink = [0, 0, 0, 0];
    this.wheelLoadAvg = [0, 0, 0, 0];
    this.body.setTranslation({ x: position.x, y: position.y, z: position.z }, true);
    this._q.setFromEuler(this._euler.set(0, heading, 0));
    this.body.setRotation({ x: this._q.x, y: this._q.y, z: this._q.z, w: this._q.w }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.drivetrain.reset();
    this.steering = 0;
    this.forceReverse = false;
    this._prevSpeed = 0;
    this.input.throttle = 0;
    this.input.brake = 0;
    this.input.steer = 0;
    this.input.handbrake = false;
    if (this.controller) {
      for (let i = 0; i < this.wheelKeys.length; i++) {
        this.controller.setWheelEngineForce(i, 0);
        this.controller.setWheelBrake(i, 0);
        this.controller.setWheelSteering(i, 0);
      }
    }
    this.syncVisual();
  }

  /** True when the car is resting on its roof or side. */
  get isFlipped() {
    const r = this.body.rotation();
    this._q.set(r.x, r.y, r.z, r.w);
    this._v.set(0, 1, 0).applyQuaternion(this._q);
    return this._v.y < 0.25;
  }

  describe() {
    const h = this.chassisHalf;
    return [
      'VehiclePhysics (Rapier ray-cast vehicle)',
      `  chassis collider: cuboid halfExtents=[${h.x.toFixed(3)}, ${h.y.toFixed(3)}, ${h.z.toFixed(3)}] at y=${this.chassisCentreY.toFixed(3)} — the GLB itself is never a collider`,
      `  mass: ${this.tuning.mass} kg, driven axle: ${this.tuning.drivenAxle}`,
      `  wheels attached: ${this.wheelKeys.length}/4 (${this.wheelKeys.join(', ')})`,
      `  suspension: rest ${this.tuning.suspension.restLength} m, travel ${this.tuning.suspension.maxTravel} m, stiffness ${this.tuning.suspension.stiffness}`,
      `  tyres: frictionSlip ${this.tuning.tyre.frictionSlip}, side stiffness ${this.tuning.tyre.sideFrictionStiffness}`,
      `  gearbox: ${this.tuning.transmission.gearRatios.length}-speed automatic + reverse, final drive ${this.tuning.transmission.finalDrive}`,
    ].join('\n');
  }
}
