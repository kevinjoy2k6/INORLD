/* ============================================================================
 * INORLD simulation core (Rust -> wasm32-unknown-unknown)
 *
 * This is the first slice of the migration: the rigid-body solver is Rapier
 * (not hand-written physics), the chassis is a real Rapier body, and the four
 * struts are Rapier raycasts against a Rapier heightfield built from the same
 * height samples the JavaScript terrain holds. The controller constants are a
 * 1:1 lift of `OffroadVehicle`'s TUNE block and `DefenderDrivetrain`'s ratios.
 *
 * Exports are raw `extern "C"` — no wasm-bindgen, no JS glue file, no
 * allocator crossing per frame. The host writes an input struct, calls
 * `step(dt)`, then reads the state buffer straight out of linear memory.
 *
 * What is NOT here yet (and must not be claimed as done): the trailer and its
 * joint, winch forces, prop/static colliders, CTIS + fuel, the mission state
 * machine, the audio DSP worklet, and the drift-free parity tuning against the
 * golden trace. Those are the next stages; the game still runs on cannon-es.
 * ========================================================================== */

#![allow(clippy::missing_safety_doc)]

use rapier3d::na::{DMatrix, UnitQuaternion, Vector3 as NaVec3};
use rapier3d::prelude::*;
use std::ptr;

/* ------------------------------------------------------------------ *
 *  ABI
 * ------------------------------------------------------------------ */

const ABI_VERSION: u32 = 1;
const FIXED_STEP: f32 = 1.0 / 60.0;
const MAX_TICKS: u32 = 3;
const WHEELS: usize = 4;
const WHEEL_STRIDE: usize = 8;
const STATE_FLOATS: usize = 24 + WHEELS * WHEEL_STRIDE;

/* ------------------------------------------------------------------ *
 *  Vehicle tuning — lifted from OffroadVehicle.TUNE / DefenderDrivetrain
 * ------------------------------------------------------------------ */

const CHASSIS_MASS: f32 = 1900.0;
const ATTACH_Y: f32 = -0.32;
const WHEEL_RADIUS: f32 = 0.46;
const REST_LENGTH: f32 = 0.34;
const MAX_COMPRESSION: f32 = 0.24;
const MAX_DROOP: f32 = 0.10;
const SPRING_STIFFNESS: f32 = 34_000.0;
const DAMPING_COMPRESSION: f32 = 3_400.0;
const DAMPING_REBOUND: f32 = 4_600.0;
const ANTI_ROLL_STIFFNESS: f32 = 9_500.0;
const RUT_DEPTH_METRES: f32 = 0.34;
const THROTTLE_RAMP: f32 = 0.55;
const MAX_STEER_LOW_SPEED: f32 = 0.56;
const MAX_STEER_HIGH_SPEED: f32 = 0.20;
const STEER_RATE: f32 = 3.4;
const FINAL_DRIVE: f32 = 3.54;
const DRIVETRAIN_EFFICIENCY: f32 = 0.88;
const IDLE_RPM: f32 = 780.0;
const MAX_RPM: f32 = 4_400.0;
const MAX_BRAKE_TORQUE: f32 = 2_400.0;
const HANDBRAKE_TORQUE: f32 = 3_600.0;
const LATERAL_STIFFNESS: f32 = 1.3;
const MAX_ANGULAR_VELOCITY: f32 = 6.0;

/// R380 forward ratios (1..5) and reverse; LT230 high/low.
const R380_FORWARD: [f32; 5] = [4.39, 2.47, 1.53, 1.00, 0.77];
const R380_REVERSE: f32 = -4.09;
const LT230_HIGH: f32 = 1.222;
const LT230_LOW: f32 = 3.321;

/// 4.2 L turbo-diesel, interpolated exactly like `torqueAtRpm` in the JS.
const TORQUE_CURVE: [(f32, f32); 11] = [
    (500.0, 0.0),
    (750.0, 255.0),
    (1100.0, 360.0),
    (1600.0, 415.0),
    (2100.0, 430.0),
    (2600.0, 416.0),
    (3100.0, 378.0),
    (3600.0, 320.0),
    (4100.0, 220.0),
    (4400.0, 70.0),
    (4600.0, 0.0),
];

/// Wheel stations: (x, z, steers). Front is +Z, matching `WHEELS` in JS.
const WHEEL_POS: [(f32, f32, bool); WHEELS] = [
    (-0.86, 1.42, true),
    (0.86, 1.42, true),
    (-0.86, -1.42, false),
    (0.86, -1.42, false),
];

fn torque_at_rpm(rpm: f32) -> f32 {
    if rpm <= TORQUE_CURVE[0].0 {
        return 0.0;
    }
    let last = TORQUE_CURVE[TORQUE_CURVE.len() - 1];
    if rpm >= last.0 {
        return 0.0;
    }
    for i in 1..TORQUE_CURVE.len() {
        let (x1, y1) = TORQUE_CURVE[i];
        if rpm <= x1 {
            let (x0, y0) = TORQUE_CURVE[i - 1];
            let t = (rpm - x0) / (x1 - x0);
            return y0 + (y1 - y0) * t;
        }
    }
    0.0
}

fn clamp(v: f32, lo: f32, hi: f32) -> f32 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

fn move_towards(current: f32, target: f32, max_delta: f32) -> f32 {
    let diff = target - current;
    if diff.abs() <= max_delta {
        target
    } else {
        current + diff.signum() * max_delta
    }
}

/* ------------------------------------------------------------------ *
 *  Input, as the host writes it
 * ------------------------------------------------------------------ */

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Input {
    pub throttle: f32,
    pub brake: f32,
    pub steer: f32,
    pub handbrake: f32,
    /// -1 reverse, 0 neutral, 1..5 forward.
    pub gear: f32,
    /// 0 = 4H, 1 = 4L.
    pub low_range: f32,
    /// Surface the wheels are on this tick: friction and rolling resistance.
    pub friction: f32,
    pub roll_resistance: f32,
    pub psi: f32,
}

/* ------------------------------------------------------------------ *
 *  Core
 * ------------------------------------------------------------------ */

struct Core {
    gravity: NaVec3<Real>,
    bodies: RigidBodySet,
    colliders: ColliderSet,
    islands: IslandManager,
    broad: DefaultBroadPhase,
    narrow: NarrowPhase,
    impulse_joints: ImpulseJointSet,
    multibody_joints: MultibodyJointSet,
    ccd: CCDSolver,
    query: QueryPipeline,
    pipeline: PhysicsPipeline,
    params: IntegrationParameters,

    chassis: RigidBodyHandle,

    rows: usize,
    cols: usize,
    span: f32,
    heights: Vec<f32>,

    input: Input,
    throttle_state: f32,
    steer_state: f32,
    gear: i32,
    low_range: bool,
    accumulator: f32,
    ticks: u32,
    rpm: f32,
    wheel_len: [f32; WHEELS],
    wheel_comp: [f32; WHEELS],
    wheel_smooth: [f32; WHEELS],
    wheel_prev_comp: [f32; WHEELS],
    wheel_contact: [bool; WHEELS],
    wheel_force: [f32; WHEELS],
    wheel_slip: [f32; WHEELS],
    state: [f32; STATE_FLOATS],
}

impl Core {
    fn new(heights: &[f32], rows: usize, cols: usize, span: f32) -> Option<Core> {
        if rows < 2 || cols < 2 || heights.len() < rows * cols {
            return None;
        }

        let mut bodies = RigidBodySet::new();
        let mut colliders = ColliderSet::new();

        // The ground: one Rapier heightfield collider, built from the same
        // samples the JS terrain grid holds.
        let matrix = DMatrix::from_row_slice(rows, cols, &heights[..rows * cols]);
        let ground = ColliderBuilder::heightfield(matrix, vector![span, 1.0, span])
            .friction(0.9)
            .restitution(0.0)
            .build();
        colliders.insert(ground);

        // The chassis: a Rapier dynamic body with a cuboid collider carrying
        // the truck's mass, so the solver supplies the inertia tensor.
        let chassis_body = RigidBodyBuilder::dynamic()
            .translation(vector![0.0, 1.25, 0.0])
            .linear_damping(0.02)
            .angular_damping(0.4)
            .ccd_enabled(true)
            .build();
        let chassis = bodies.insert(chassis_body);
        let chassis_collider = ColliderBuilder::cuboid(0.95, 0.42, 1.9)
            .mass(CHASSIS_MASS)
            .friction(0.8)
            .build();
        colliders.insert_with_parent(chassis_collider, chassis, &mut bodies);

        let mut core = Core {
            gravity: vector![0.0, -9.81, 0.0],
            bodies,
            colliders,
            islands: IslandManager::new(),
            broad: DefaultBroadPhase::new(),
            narrow: NarrowPhase::new(),
            impulse_joints: ImpulseJointSet::new(),
            multibody_joints: MultibodyJointSet::new(),
            ccd: CCDSolver::new(),
            query: QueryPipeline::new(),
            pipeline: PhysicsPipeline::new(),
            params: IntegrationParameters::default(),
            chassis,
            rows,
            cols,
            span,
            heights: heights[..rows * cols].to_vec(),
            input: Input {
                friction: 0.88,
                roll_resistance: 0.03,
                psi: 30.0,
                ..Input::default()
            },
            throttle_state: 0.0,
            steer_state: 0.0,
            gear: 0,
            low_range: false,
            accumulator: 0.0,
            ticks: 0,
            rpm: IDLE_RPM,
            wheel_len: [REST_LENGTH; WHEELS],
            wheel_comp: [0.0; WHEELS],
            wheel_smooth: [REST_LENGTH; WHEELS],
            wheel_prev_comp: [0.0; WHEELS],
            wheel_contact: [false; WHEELS],
            wheel_force: [0.0; WHEELS],
            wheel_slip: [0.0; WHEELS],
            state: [0.0; STATE_FLOATS],
        };
        core.params.dt = FIXED_STEP;
        core.query.update(&core.colliders);
        core.write_state(0);
        Some(core)
    }

    fn ratio(&self) -> f32 {
        let gear = match self.gear {
            -1 => R380_REVERSE,
            1..=5 => R380_FORWARD[(self.gear - 1) as usize],
            _ => 0.0,
        };
        let range = if self.low_range { LT230_LOW } else { LT230_HIGH };
        gear * range * FINAL_DRIVE
    }

    fn forward_speed(&self) -> f32 {
        let body = &self.bodies[self.chassis];
        let rotation = body.position().rotation;
        let forward = rotation * NaVec3::z();
        body.linvel().dot(&forward)
    }

    fn write_state(&mut self, ticks: u32) {
        let body = &self.bodies[self.chassis];
        let position = body.position();
        let translation = position.translation;
        let rotation = position.rotation;
        let linvel = *body.linvel();
        let angvel = *body.angvel();
        let forward = rotation * NaVec3::z();

        self.state[0] = translation.x;
        self.state[1] = translation.y;
        self.state[2] = translation.z;
        self.state[3] = rotation.i;
        self.state[4] = rotation.j;
        self.state[5] = rotation.k;
        self.state[6] = rotation.w;
        self.state[7] = linvel.x;
        self.state[8] = linvel.y;
        self.state[9] = linvel.z;
        self.state[10] = angvel.x;
        self.state[11] = angvel.y;
        self.state[12] = angvel.z;
        self.state[13] = forward.x;
        self.state[14] = forward.y;
        self.state[15] = forward.z;
        self.state[16] = linvel.dot(&forward);
        self.state[17] = self.rpm;
        self.state[18] = self.gear as f32;
        self.state[19] = self.throttle_state;
        self.state[20] = self.steer_state;
        self.state[21] = ticks as f32;
        self.state[22] = if self.low_range { 1.0 } else { 0.0 };
        self.state[23] = self.input.friction;

        for i in 0..WHEELS {
            let base = 24 + i * WHEEL_STRIDE;
            self.state[base] = if self.wheel_contact[i] { 1.0 } else { 0.0 };
            self.state[base + 1] = self.wheel_comp[i];
            self.state[base + 2] = self.wheel_len[i];
            self.state[base + 3] = self.wheel_force[i];
            self.state[base + 4] = self.wheel_slip[i];
            self.state[base + 5] = 0.0;
            self.state[base + 6] = 0.0;
            self.state[base + 7] = 0.0;
        }
    }

    fn apply_controls(&mut self, dt: f32) {
        let speed = self.forward_speed().abs();

        // Throttle follows the pedal at the diesel's spool rate.
        let ramp = dt / THROTTLE_RAMP;
        self.throttle_state = move_towards(
            self.throttle_state,
            clamp(self.input.throttle, 0.0, 1.0),
            ramp,
        );

        // Steering authority falls with speed, exactly like the JS controller.
        let limit = MAX_STEER_LOW_SPEED
            - (MAX_STEER_LOW_SPEED - MAX_STEER_HIGH_SPEED) * clamp(speed / 22.0, 0.0, 1.0);
        let target = clamp(self.input.steer, -1.0, 1.0) * limit;
        self.steer_state = move_towards(self.steer_state, target, STEER_RATE * dt);

        // Gear from the host's selector.
        self.gear = clamp(self.input.gear.round(), -1.0, 5.0) as i32;
        self.low_range = self.input.low_range > 0.5;
    }

    fn substep(&mut self, step: f32) {
        // Rapier keeps user forces until they are cleared: without this the
        // strut forces compound every tick and the truck leaves the map.
        self.bodies[self.chassis].reset_forces(true);
        self.bodies[self.chassis].reset_torques(true);
        self.apply_controls(step);

        let body = &self.bodies[self.chassis];
        let position = *body.position();
        let rotation = position.rotation;
        let linvel = *body.linvel();

        let forward = rotation * NaVec3::z();
        let down = rotation * NaVec3::new(0.0, -1.0, 0.0);
        let speed_forward = linvel.dot(&forward);

        // Engine speed comes from road speed through the driveline, with a
        // clutch floor at idle. A real gear model (DefenderDrivetrain's timing)
        // belongs in the next stage.
        let wheel_omega = speed_forward / WHEEL_RADIUS;
        let mut rpm = wheel_omega.abs() * self.ratio().abs() * 60.0 / std::f32::consts::TAU;
        rpm = clamp(rpm, IDLE_RPM, MAX_RPM);
        self.rpm = rpm;

        let torque = torque_at_rpm(rpm) * self.throttle_state;
        let drive_force_total = torque * self.ratio() * DRIVETRAIN_EFFICIENCY / WHEEL_RADIUS;

        let grip_scale = clamp(self.input.psi / 30.0, 0.55, 1.0).powf(0.35);
        let friction = clamp(self.input.friction, 0.05, 1.2) * grip_scale;
        let roll = clamp(self.input.roll_resistance, 0.0, 0.4);

        let mut forces: [(NaVec3<Real>, Point<Real>, f32); WHEELS] =
            [(vector![0.0, 0.0, 0.0], Point::origin(), 0.0); WHEELS];

        for i in 0..WHEELS {
            let (wx, wz, steers) = WHEEL_POS[i];
            let local_attach = NaVec3::new(wx, ATTACH_Y, wz);
            // nalgebra's `Isometry * Vector` rotates only; the hub needs the
            // chassis translation too, or every strut is cast from the origin.
            let attach_world = Point::from(position.translation.vector + rotation * local_attach);
            let steer_angle = if steers { self.steer_state } else { 0.0 };
            let wheel_rotation =
                rotation * UnitQuaternion::from_axis_angle(&NaVec3::y_axis(), steer_angle);
            let wheel_forward = wheel_rotation * NaVec3::z();
            // The tyre resists sideways motion along *its own* axle line. Using
            // the chassis right vector here is why the first draft could not
            // steer: every wheel pushed back against the same direction, so the
            // steer angle only ever redirected the drive force.
            let wheel_right = wheel_rotation * NaVec3::x();

            let max_toi = REST_LENGTH + MAX_DROOP + WHEEL_RADIUS + RUT_DEPTH_METRES + 0.06;
            let ray = Ray::new(attach_world, down);
            let hit = self.query.cast_ray_and_get_normal(
                &self.bodies,
                &self.colliders,
                &ray,
                max_toi,
                true,
                QueryFilter::default().exclude_rigid_body(self.chassis),
            );

            let Some((_, intersection)) = hit else {
                self.wheel_contact[i] = false;
                self.wheel_len[i] = REST_LENGTH + MAX_DROOP;
                self.wheel_comp[i] = 0.0;
                self.wheel_prev_comp[i] = 0.0;
                self.wheel_force[i] = 0.0;
                continue;
            };

            let toi = intersection.time_of_impact;
            let normal = intersection.normal;
            // Suspension length is the ray to the hub, not the contact patch.
            let length = clamp(
                toi - WHEEL_RADIUS,
                REST_LENGTH - MAX_COMPRESSION,
                REST_LENGTH + MAX_DROOP,
            );
            let comp = REST_LENGTH - length;
            // The damper shaft is low-passed at ~30 Hz and its speed clamped,
            // exactly like the JS controller: an unfiltered one-tick landing
            // turns 6 m/s into 20 kN per corner and launches the truck.
            self.wheel_smooth[i] += (length - self.wheel_smooth[i]) * (step * 30.0).min(1.0);
            let smooth_comp = REST_LENGTH - self.wheel_smooth[i];
            let raw_velocity = (smooth_comp - self.wheel_prev_comp[i]) / step;
            self.wheel_prev_comp[i] = smooth_comp;
            let comp_velocity = clamp(raw_velocity, -2.5, 2.5);
            self.wheel_comp[i] = comp;
            self.wheel_len[i] = length;
            self.wheel_contact[i] = true;

            let damping = if raw_velocity > 0.0 {
                DAMPING_COMPRESSION
            } else {
                DAMPING_REBOUND
            };
            let mut spring = (SPRING_STIFFNESS * smooth_comp + damping * comp_velocity).max(0.0);

            // Anti-roll: the pair (FL,FR) and (RL,RR) shares its compression.
            let partner = if i % 2 == 0 { i + 1 } else { i - 1 };
            if self.wheel_contact[partner] {
                let twist = comp - self.wheel_comp[partner];
                spring += ANTI_ROLL_STIFFNESS * twist;
            }
            // Per-corner support never exceeds 2.5x the static corner load, so
            // one bad contact cannot become a launch.
            let ceiling = 2.5 * CHASSIS_MASS * 9.81 * 0.25;
            let normal_force = spring.min(ceiling).max(0.0);
            self.wheel_force[i] = normal_force;

            let contact = ray.point_at(toi);
            let mut force = normal * normal_force;

            // Longitudinal: drive, brake, rolling resistance, all capped by
            // what the tyre can actually transmit.
            let point_velocity = self.bodies[self.chassis].velocity_at_point(&contact);
            let v_forward = point_velocity.dot(&wheel_forward);
            let grip_limit = friction * normal_force;
            let drive = clamp(drive_force_total * 0.25, -grip_limit, grip_limit);
            let brake_request = clamp(self.input.brake, 0.0, 1.0)
                + if i >= 2 { clamp(self.input.handbrake, 0.0, 1.0) } else { 0.0 };
            let brake_force = if brake_request > 0.0 {
                let torque_brake = MAX_BRAKE_TORQUE + HANDBRAKE_TORQUE * clamp(self.input.handbrake, 0.0, 1.0);
                let force = brake_request.min(1.0) * torque_brake / WHEEL_RADIUS * 0.25;
                -v_forward.signum() * force.min(grip_limit)
            } else {
                0.0
            };
            let rolling = -v_forward.signum() * roll * normal_force;
            let longitudinal = clamp(drive + brake_force + rolling, -grip_limit, grip_limit);

            // Lateral: a damper on sideways contact velocity, capped by grip.
            let v_lateral = point_velocity.dot(&wheel_right);
            // Cornering stiffness times the load carried by this corner,
            // saturated at the friction circle. Damping only by mass/16 (the
            // first draft) could not yaw 1.9 t at all.
            let lateral = clamp(
                -v_lateral * LATERAL_STIFFNESS * CHASSIS_MASS * 0.25,
                -grip_limit,
                grip_limit,
            );

            self.wheel_slip[i] = (drive.abs() / grip_limit.max(1.0)).min(2.0);

            force += wheel_forward * longitudinal;
            force += wheel_right * lateral;
            forces[i] = (force, contact, normal_force);
        }

        let body = &mut self.bodies[self.chassis];
        for (force, point, _) in forces.iter() {
            if force.norm_squared() > 0.0 {
                body.add_force_at_point(*force, *point, true);
            }
        }

        // Solver artefact guard: no single bad contact may spin the truck.
        let ang = *body.angvel();
        let len = ang.norm();
        if len > MAX_ANGULAR_VELOCITY {
            body.set_angvel(ang * (MAX_ANGULAR_VELOCITY / len), true);
        }

        self.pipeline.step(
            &self.gravity,
            &self.params,
            &mut self.islands,
            &mut self.broad,
            &mut self.narrow,
            &mut self.bodies,
            &mut self.colliders,
            &mut self.impulse_joints,
            &mut self.multibody_joints,
            &mut self.ccd,
            Some(&mut self.query),
            &(),
            &(),
        );

        // Safety net: never let a solver artefact drop the chassis through the
        // world, and never let a NaN survive a tick.
        let body = &mut self.bodies[self.chassis];
        let mut p = *body.translation();
        if !p.x.is_finite() || !p.y.is_finite() || !p.z.is_finite() {
            p = vector![0.0, 1.25, 0.0];
            body.set_translation(p, true);
            body.set_linvel(vector![0.0, 0.0, 0.0], true);
            body.set_angvel(vector![0.0, 0.0, 0.0], true);
        } else if p.y < -40.0 {
            body.set_translation(vector![p.x, 6.0, p.z], true);
            body.set_linvel(vector![0.0, 0.0, 0.0], true);
        }
    }

    fn step(&mut self, dt: f32) -> u32 {
        let dt = if dt.is_finite() { clamp(dt, 0.0, 0.1) } else { 0.0 };
        self.accumulator += dt;
        let mut ticks = 0;
        while self.accumulator >= FIXED_STEP && ticks < MAX_TICKS {
            self.accumulator -= FIXED_STEP;
            self.substep(FIXED_STEP);
            ticks += 1;
        }
        if ticks == MAX_TICKS {
            // Deliberately drop time instead of death-spiralling, exactly like
            // the JS loop this replaces.
            self.accumulator = 0.0;
        }
        self.ticks = ticks;
        self.write_state(ticks);
        ticks
    }

    fn height_at(&self, x: f32, z: f32) -> f32 {
        let cols = self.cols;
        let rows = self.rows;
        let half = self.span * 0.5;
        let fx = (x + half) / self.span * (cols as f32 - 1.0);
        let fz = (z + half) / self.span * (rows as f32 - 1.0);
        let i = clamp(fx.floor(), 0.0, cols as f32 - 1.0) as usize;
        let j = clamp(fz.floor(), 0.0, rows as f32 - 1.0) as usize;
        let i1 = (i + 1).min(cols - 1);
        let j1 = (j + 1).min(rows - 1);
        let tx = clamp(fx - i as f32, 0.0, 1.0);
        let tz = clamp(fz - j as f32, 0.0, 1.0);
        let h00 = self.heights[j * cols + i];
        let h10 = self.heights[j * cols + i1];
        let h01 = self.heights[j1 * cols + i];
        let h11 = self.heights[j1 * cols + i1];
        let a = h00 + (h10 - h00) * tx;
        let b = h01 + (h11 - h01) * tx;
        a + (b - a) * tz
    }
}

/* ------------------------------------------------------------------ *
 *  Static core + exports
 * ------------------------------------------------------------------ */

static mut CORE: Option<Core> = None;

/// Host-writable heightfield scratch: the JS terrain copies its grid straight
/// into this buffer and hands the pointer back to `init_world`, so no allocator
/// export or second copy is needed.
const MAX_HEIGHT_SAMPLES: usize = 512 * 512;
static mut HEIGHT_SCRATCH: [f32; MAX_HEIGHT_SAMPLES] = [0.0; MAX_HEIGHT_SAMPLES];

#[no_mangle]
pub extern "C" fn height_scratch_ptr() -> *mut f32 {
    ptr::addr_of_mut!(HEIGHT_SCRATCH) as *mut f32
}

#[no_mangle]
pub extern "C" fn max_height_samples() -> u32 {
    MAX_HEIGHT_SAMPLES as u32
}

fn core() -> Option<&'static mut Core> {
    unsafe { (ptr::addr_of_mut!(CORE) as *mut Option<Core>).as_mut().unwrap().as_mut() }
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn state_len() -> u32 {
    STATE_FLOATS as u32
}

#[no_mangle]
pub extern "C" fn wheel_stride() -> u32 {
    WHEEL_STRIDE as u32
}

/// Build the world from a heightfield the host owns. Returns 0 on success.
#[no_mangle]
pub unsafe extern "C" fn init_world(
    heights: *const f32,
    rows: u32,
    cols: u32,
    span: f32,
) -> u32 {
    if heights.is_null() || rows < 2 || cols < 2 || span <= 0.0 {
        return 1;
    }
    let len = (rows as usize) * (cols as usize);
    let slice = std::slice::from_raw_parts(heights, len);
    match Core::new(slice, rows as usize, cols as usize, span) {
        Some(core_value) => {
            unsafe {
                let slot = ptr::addr_of_mut!(CORE) as *mut Option<Core>;
                *slot = Some(core_value);
            }
            0
        }
        None => 2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn set_input(
    throttle: f32,
    brake: f32,
    steer: f32,
    handbrake: f32,
    gear: f32,
    low_range: f32,
    friction: f32,
    roll_resistance: f32,
    psi: f32,
) {
    if let Some(core) = core() {
        core.input.throttle = throttle;
        core.input.brake = brake;
        core.input.steer = steer;
        core.input.handbrake = handbrake;
        core.input.gear = gear;
        core.input.low_range = low_range;
        core.input.friction = friction;
        core.input.roll_resistance = roll_resistance;
        core.input.psi = psi;
    }
}

/// The single exported simulation entry point. Returns the ticks run.
#[no_mangle]
pub extern "C" fn step(dt: f32) -> u32 {
    match core() {
        Some(core) => core.step(dt),
        None => 0,
    }
}

/// Pointer to the contiguous f32 state buffer (see STATE_FLOATS layout).
#[no_mangle]
pub extern "C" fn state_ptr() -> *const f32 {
    match core() {
        Some(core) => core.state.as_ptr(),
        None => ptr::null(),
    }
}

/// Debug probe: distance from (x, y, z) straight down to the first collider,
/// or -1.0 when nothing is hit. Used by the headless test to prove the query
/// pipeline can see the heightfield.
#[no_mangle]
pub extern "C" fn probe_ray(x: f32, y: f32, z: f32) -> f32 {
    match core() {
        Some(core) => {
            let ray = Ray::new(Point::new(x, y, z), vector![0.0, -1.0, 0.0]);
            match core.query.cast_ray(
                &core.bodies,
                &core.colliders,
                &ray,
                100.0,
                true,
                QueryFilter::default(),
            ) {
                Some((_, toi)) => toi,
                None => -1.0,
            }
        }
        None => -1.0,
    }
}

/// Debug probe for a wheel strut: the same cast `substep` performs, from an
/// explicit world point, with the chassis excluded. Returns toi or -1.
#[no_mangle]
pub extern "C" fn probe_wheel(x: f32, y: f32, z: f32, max_toi: f32) -> f32 {
    match core() {
        Some(core) => {
            let ray = Ray::new(Point::new(x, y, z), vector![0.0, -1.0, 0.0]);
            match core.query.cast_ray_and_get_normal(
                &core.bodies,
                &core.colliders,
                &ray,
                max_toi,
                true,
                QueryFilter::default().exclude_rigid_body(core.chassis),
            ) {
                Some((_, hit)) => hit.time_of_impact,
                None => -1.0,
            }
        }
        None => -1.0,
    }
}

/// Terrain height query, inside the core, for the host's camera and HUD.
#[no_mangle]
pub extern "C" fn height_at(x: f32, z: f32) -> f32 {
    match core() {
        Some(core) => core.height_at(x, z),
        None => 0.0,
    }
}

/// Engine torque at an rpm, exposed so the audio host can read the same curve.
#[no_mangle]
pub extern "C" fn torque(rpm: f32) -> f32 {
    torque_at_rpm(rpm)
}

/// Total driveline ratio for a gear selector, for HUD and audio.
#[no_mangle]
pub extern "C" fn driveline_ratio(gear: f32, low_range: f32) -> f32 {
    let g = clamp(gear.round(), -1.0, 5.0) as i32;
    let gear_ratio = match g {
        -1 => R380_REVERSE,
        1..=5 => R380_FORWARD[(g - 1) as usize],
        _ => 0.0,
    };
    let range = if low_range > 0.5 { LT230_LOW } else { LT230_HIGH };
    gear_ratio * range * FINAL_DRIVE
}
