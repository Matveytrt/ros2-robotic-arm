const minUs = 1000;
const maxUs = 2000;
function allowedChange(pulse, direction) {
  return Math.max(0, direction > 0 ? maxUs - pulse : pulse - minUs);
}

export function planJointStep(pulses, velocity, speed, dt, maxPulseSpeed) {
  const requestedSpeed = Math.max(...velocity.map(Math.abs));
  if (!requestedSpeed) return { pulses, speed: 0, path: "NORMAL" };

  speed = Math.min(requestedSpeed, speed + 1800 * dt);
  const increments = velocity.map((value) => value * (speed / requestedSpeed) * dt);
  const rateScale = Math.min(1, maxPulseSpeed * dt / Math.max(...increments.map(Math.abs)));
  let moving = 0;
  let limited = 0;
  const next = pulses.map((pulse, i) => {
    const change = increments[i] * rateScale;
    if (change === 0) return pulse;
    const available = allowedChange(pulse, change);
    if (available < Math.abs(change)) limited++;
    const step = Math.min(available, Math.abs(change));
    if (step > 1e-8) moving++;
    return pulse + Math.sign(change) * step;
  });
  return { pulses: next, speed, path: limited && !moving ? "LIMIT" :
      limited && increments.every((change) => change !== 0) ? "PARTIAL" : "NORMAL" };
}

export function planWorkStep(pulses, speed, dt) {
  const target = [1760, 1820];
  const difference = pulses.map((pulse, i) => target[i] - pulse);
  const distance = Math.max(...difference.map(Math.abs));
  if (!distance) return { pulses, speed: 0, path: "NORMAL" };
  speed = Math.min(160, speed + 600 * dt, Math.sqrt(1200 * distance));
  const fraction = Math.min(1, speed * dt / distance);
  return { pulses: pulses.map((pulse, i) => pulse + difference[i] * fraction), speed, path: "NORMAL" };
}
