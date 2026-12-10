export const directions = {
  KeyA: -1, KeyD: 1, KeyW: 1, KeyS: -1, ArrowUp: 1, ArrowDown: -1, ArrowLeft: -1, ArrowRight: 1, KeyZ: -1, KeyH: 1
};

export function motionCommand(keys, { liftSupported, fastSupported, armReady, shoulderReady = armReady, elbowReady = armReady, gripReady, wristReady, rollReady, inverted, maxJointSpeed = 420, speedPercent = 100 }) {
  const has = (key) => keys.has(key);
  const difference = (positive, negative) => Number(has(positive)) - Number(has(negative));
  const scaled = (speed) => Math.round(speed * speedPercent / 100);
  const wrist = difference("ArrowUp", "ArrowDown");
  if (wristReady && wrist) return `V 4 ${wrist * scaled(200)}`;
  const roll = difference("ArrowRight", "ArrowLeft");
  if (rollReady && roll) return `V 5 ${roll * scaled(260)}`;
  const yaw = difference("KeyH", "KeyZ");
  if (yaw) return `R ${yaw * scaled(fastSupported ? 320 : 170)}`;
  const jointSpeed = scaled(maxJointSpeed);
  const vertical = shoulderReady ? jointSpeed * difference("KeyS", "KeyW") : 0;
  const elbow = elbowReady ? jointSpeed * difference("KeyA", "KeyD") : 0;
  if (liftSupported && armReady && (vertical || elbow)) return `J 0 ${vertical} ${elbow}`;
  if (vertical) return `V 2 ${Math.sign(vertical) * Math.min(Math.abs(vertical), 420)}`;
  if (elbow) return `V 3 ${Math.sign(elbow) * Math.min(Math.abs(elbow), 420)}`;
  const grip = difference("KeyQ", "KeyE");
  return gripReady && grip ? `V 6 ${grip * (inverted ? -1 : 1) * (fastSupported ? 500 : 220)}` : null;
}
