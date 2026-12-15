// Pure rep-counting logic (no DOM) so it can be tested in Node.

export const EXERCISES = {
  // Knee angle hip-knee-ankle (3D). Measured on real footage: standing ~150-160, deep squat ~60-90.
  squat: { joint: 'KNEE', up: 145, down: 100, upName: 'STAND', downName: 'DEEP ✓',
           sides: { left: [23, 25, 27], right: [24, 26, 28] } },
  // Elbow angle shoulder-elbow-wrist (3D). Measured on real footage: arm straight ~140-165, top of curl ~45-60.
  curl:  { joint: 'ELBOW', up: 130, down: 70, upName: 'ARM DOWN', downName: 'SQUEEZE ✓',
           sides: { left: [11, 13, 15], right: [12, 14, 16] } },
};

// Angle at b (degrees) between a-b-c. Points {x,y[,z]}; with z (MediaPipe world landmarks,
// metres) the angle is the real 3D joint angle, so it doesn't shrink when a limb points at the camera.
export function angleDeg(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y, v1z = (a.z ?? 0) - (b.z ?? 0);
  const v2x = c.x - b.x, v2y = c.y - b.y, v2z = (c.z ?? 0) - (b.z ?? 0);
  const d = Math.hypot(v1x, v1y, v1z) * Math.hypot(v2x, v2y, v2z);
  if (!d) return NaN;
  const cos = Math.min(1, Math.max(-1, (v1x * v2x + v1y * v2y + v1z * v2z) / d));
  return (Math.acos(cos) * 180) / Math.PI;
}

// Hysteresis counter: a rep = start above `up`, go below `down`, come back above `up`.
// The gap between the two thresholds stops jitter from double counting.
export class RepCounter {
  constructor({ up, down }) { this.up = up; this.down = down; this.reset(); }
  reset() {
    this.count = 0; this.state = null; this.min = Infinity; this.max = -Infinity;
    this.reps = []; // {min, max, rom}
  }
  update(angle) {
    if (!Number.isFinite(angle)) return null;
    this.min = Math.min(this.min, angle);
    this.max = Math.max(this.max, angle);
    if (this.state === null) {
      if (angle >= this.up) { this.state = 'up'; this.min = angle; this.max = angle; }
      return null;
    }
    if (this.state === 'up' && angle <= this.down) { this.state = 'down'; return null; }
    if (this.state === 'down' && angle >= this.up) {
      const rep = { min: this.min, max: this.max, rom: this.max - this.min };
      this.count++; this.reps.push(rep); this.state = 'up';
      this.min = angle; this.max = angle;
      return rep;
    }
    return null;
  }
}
