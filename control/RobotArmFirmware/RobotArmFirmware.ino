#include <Arduino.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

// CAD order J2–J6. Pulse limits are inherited from the earlier controller.
struct Servo {
  uint8_t pin;
  int minUs;
  int maxUs;
  int pulseUs;
  float positionUs;
};

Servo servos[] = {
    {22, 1000, 2000, 0, 0}, // J2 shoulder
    {23, 1000, 2000, 0, 0}, // J3 elbow
    {19, 1000, 2000, 0, 0}, // J4 wrist pitch
    {18, 1000, 2000, 0, 0}, // J5 wrist roll
    {21, 1000, 2000, 0, 0}, // J6 gripper
};

constexpr size_t servoCount = sizeof(servos) / sizeof(servos[0]);
constexpr int homePulseUs = 1500;

constexpr uint8_t stepPin = 27;
constexpr uint8_t dirPin = 14;
constexpr uint8_t enablePin = 12;
constexpr uint8_t pwmBits = 15;
constexpr uint32_t pwmPeriodUs = 20000;
constexpr uint32_t jogTimeoutMs = 320;
constexpr int maxTargetSpeed = 650;
constexpr int maxServoSpeed = 420; // microseconds of pulse width per second
constexpr int maxBaseSpeed = 400;  // steps per second
constexpr float servoAcceleration = 1400.0f;
constexpr float baseAcceleration = 1100.0f;
constexpr int maxGripperSpeed = 500;
constexpr float gripperAcceleration = 5000.0f;
constexpr int targetMode = 7;
constexpr int homePoseMode = 9;
constexpr int baseHomeMode = 10;
constexpr int baseReleaseMode = 11;
constexpr size_t armJointCount = 2;

int armTargets[armJointCount] = {homePulseUs, homePulseUs};
float poseSpeed = 0;
uint32_t lastServoUs = 0;

int activeAxis = 0;
int requestedSpeed = 0;
float speed = 0;
bool session = false;
bool baseEnabled = false;
bool baseReferenceValid = false;
int64_t basePosition = 0;
uint32_t lastJogMs = 0;
uint32_t lastUpdateUs = 0;
uint32_t lastStepUs = 0;
char command[72];
size_t commandSize = 0;
bool discardLine = false;

void releaseBase() {
  digitalWrite(enablePin, HIGH);
  baseEnabled = false;
  baseReferenceValid = false;
}

void stopMotion() {
  if (activeAxis == baseReleaseMode) releaseBase();
  activeAxis = 0;
  requestedSpeed = 0;
  speed = 0;
  poseSpeed = 0;
}

void reportState() {
  Serial.printf("STATE %d %d %d %d %d %s\n", servos[0].pulseUs,
                servos[1].pulseUs, servos[2].pulseUs, servos[3].pulseUs,
                servos[4].pulseUs, (activeAxis == 1 || activeAxis == baseHomeMode || activeAxis == baseReleaseMode || (activeAxis == targetMode && requestedSpeed != 0)) ? "MOVE" :
                baseEnabled ? "HOLD" : "OFF");
  Serial.println(!baseReferenceValid ? "BASE UNKNOWN" :
                 basePosition == 0 ? "BASE ZERO" : "BASE OFFSET");
}

bool writePulse(Servo& servo, int pulseUs) {
  const uint32_t duty =
      (pulseUs * (1UL << pwmBits) + pwmPeriodUs / 2) / pwmPeriodUs;
  if (!ledcWrite(servo.pin, duty)) {
    stopMotion();
    Serial.printf("ERR PWM D%u\n", static_cast<unsigned>(servo.pin));
    return false;
  }
  servo.pulseUs = pulseUs;
  return true;
}

void attachServo(int axis, int pulseUs) {
  stopMotion();
  Servo& servo = servos[axis - 2];
  if (servo.pulseUs != 0) {
    Serial.println("ERR ALREADY_ATTACHED");
    return;
  }
  if (pulseUs < servo.minUs || pulseUs > servo.maxUs) {
    Serial.println("ERR RANGE");
    return;
  }
  if (!ledcAttach(servo.pin, 50, pwmBits)) {
    Serial.printf("ERR PWM D%u\n", static_cast<unsigned>(servo.pin));
    return;
  }
  if (writePulse(servo, pulseUs)) {
    servo.positionUs = pulseUs;
  } else {
    ledcDetach(servo.pin);
  }
  reportState();
}

void startJog(int axis, int velocity) {
  const bool base = axis == 1 || axis == baseReleaseMode;
  const int limit = base ? maxBaseSpeed : axis == 6 ? maxGripperSpeed : maxServoSpeed;
  if (velocity == 0 || velocity < -limit || velocity > limit) {
    Serial.println("ERR RANGE");
    return;
  }
  if (!base && servos[axis - 2].pulseUs == 0) {
    Serial.println("ERR ATTACH_FIRST");
    return;
  }

  if (axis != activeAxis || (velocity > 0) != (requestedSpeed > 0)) {
    if (axis != activeAxis) stopMotion();
    else speed = 0;
    lastUpdateUs = lastStepUs = micros();
    if (base) {
      digitalWrite(dirPin, velocity > 0 ? HIGH : LOW);
      digitalWrite(enablePin, LOW);
      baseEnabled = true;
    }
  }
  activeAxis = axis;
  requestedSpeed = velocity;
  lastJogMs = millis();
}

bool readNumber(char*& cursor, long& result) {
  if (*cursor != ' ') return false;
  while (*cursor == ' ') ++cursor;
  if ((*cursor < '0' || *cursor > '9') && *cursor != '-') return false;
  char* end;
  result = strtol(cursor, &end, 10);
  if (cursor == end || result < -10000 || result > 10000) return false;
  cursor = end;
  return true;
}

void startTargets(int yaw, const int targets[armJointCount]) {
  if (abs(yaw) > maxBaseSpeed) {
    Serial.println("ERR RANGE");
    return;
  }
  for (size_t i = 0; i < armJointCount; ++i) {
    const Servo& servo = servos[i];
    if (!servo.pulseUs) {
      Serial.println("ERR ATTACH_FIRST");
      return;
    }
    if (targets[i] < servo.minUs || targets[i] > servo.maxUs) {
      Serial.println("ERR RANGE");
      return;
    }
  }

  const uint32_t now = micros();
  if (activeAxis != targetMode) {
    stopMotion();
    lastServoUs = lastUpdateUs = lastStepUs = now;
  }
  if (!yaw || !requestedSpeed || (yaw > 0) != (requestedSpeed > 0)) {
    speed = 0;
    lastStepUs = now;
    if (yaw) {
      digitalWrite(dirPin, yaw > 0 ? HIGH : LOW);
      digitalWrite(enablePin, LOW);
      baseEnabled = true;
    }
  }
  for (size_t i = 0; i < armJointCount; ++i) armTargets[i] = targets[i];
  activeAxis = targetMode;
  requestedSpeed = yaw;
  lastJogMs = millis();
}

void startHomePose() {
  if (activeAxis != homePoseMode) {
    stopMotion();
    lastServoUs = micros();
  }
  activeAxis = homePoseMode;
  lastJogMs = millis();
}

void updateServoTargets(float dt) {
  const bool home = activeAxis == homePoseMode;
  const size_t count = home ? servoCount : armJointCount;
  float difference[servoCount] = {};
  float distance = 0;
  for (size_t i = 0; i < count; ++i) {
    const Servo& servo = servos[i];
    if (servo.pulseUs == 0) continue;
    const int target = home ? homePulseUs : armTargets[i];
    difference[i] = target - servo.positionUs;
    distance = max(distance, fabsf(difference[i]));
  }
  if (distance == 0) return;

  // Low-level slew limiter. The browser sends the Cartesian trajectory.
  float limit = maxTargetSpeed;
  if (home) {
    constexpr float acceleration = 600;
    poseSpeed = min(160.0f, min(poseSpeed + acceleration * dt,
                                sqrtf(2 * acceleration * distance)));
    limit = poseSpeed;
  }
  const float fraction = min(1.0f, limit * dt / distance);
  for (size_t i = 0; i < count; ++i) {
    if (difference[i] == 0) continue;
    Servo& servo = servos[i];
    servo.positionUs += difference[i] * fraction;
    const int pulseUs = lroundf(servo.positionUs);
    if (pulseUs != servo.pulseUs && !writePulse(servo, pulseUs)) return;
  }
}

void markBaseOrigin() {
  stopMotion();
  if (!baseEnabled) {
    Serial.println("ERR BASE_NEEDS_HOLD");
    return;
  }
  basePosition = 0;
  baseReferenceValid = true;
  reportState();
}

void startBaseHome() {
  if (!baseReferenceValid || !baseEnabled) {
    Serial.println("ERR BASE_NO_ORIGIN");
    return;
  }
  if (basePosition == 0) {
    stopMotion();
    return;
  }
  if (activeAxis != baseHomeMode) {
    stopMotion();
    lastUpdateUs = lastStepUs = micros();
    requestedSpeed = basePosition > 0 ? -180 : 180;
    digitalWrite(dirPin, requestedSpeed > 0 ? HIGH : LOW);
  }
  activeAxis = baseHomeMode;
  lastJogMs = millis();
}

void handleCommand(char* line) {
  if (strcmp(line, "HELLO 2") == 0) {
    stopMotion();
    session = true;
    Serial.println("ROBOT_ARM 2");
    Serial.println("CAP HOST_IK");
    Serial.println("CAP TURBO");
    Serial.println("CAP FAST");
    Serial.println("CAP BASE_RELEASE");
    Serial.println("CAP HOME");
    reportState();
    return;
  }
  if (strcmp(line, "S") == 0 || strcmp(line, "X") == 0) {
    stopMotion();
    if (line[0] == 'X') {
      releaseBase();
    }
    reportState();
    return;
  }
  if (!session) {
    Serial.println("ERR HELLO_FIRST");
    return;
  }
  if (strcmp(line, "PING") == 0) {
    reportState();
    return;
  }

  if (strcmp(line, "N") == 0) {
    startHomePose();
    return;
  }
  if (strcmp(line, "Z") == 0) {
    markBaseOrigin();
    return;
  }
  if (strcmp(line, "B") == 0) {
    startBaseHome();
    return;
  }
  char* args = line + 1;
  long axis, value;
  if (line[0] == 'R') {
    long velocity;
    if (readNumber(args, velocity) && *args == '\0') startJog(baseReleaseMode, static_cast<int>(velocity));
    else Serial.println("ERR COMMAND");
    return;
  }
  if (line[0] == 'T') {
    long yaw, shoulder, elbow;
    if (!readNumber(args, yaw) || !readNumber(args, shoulder) ||
        !readNumber(args, elbow) || *args != '\0') {
      Serial.println("ERR COMMAND");
    } else {
      const int targets[] = {static_cast<int>(shoulder), static_cast<int>(elbow)};
      startTargets(static_cast<int>(yaw), targets);
    }
    return;
  }
  if ((line[0] != 'V' && line[0] != 'A') ||
      !readNumber(args, axis) || !readNumber(args, value) || *args != '\0' ||
      axis < 1 || axis > 6 || (line[0] == 'A' && axis == 1)) {
    Serial.println("ERR COMMAND");
    return;
  }
  if (line[0] == 'V') {
    startJog(static_cast<int>(axis), static_cast<int>(value));
  } else {
    attachServo(static_cast<int>(axis), static_cast<int>(value));
  }
}

void readCommands() {
  for (int remaining = 128; remaining > 0 && Serial.available() > 0; --remaining) {
    const char key = static_cast<char>(Serial.read());
    if (key == '\r' || key == '\n') {
      if (!discardLine && commandSize != 0) {
        command[commandSize] = '\0';
        handleCommand(command);
      }
      commandSize = 0;
      discardLine = false;
    } else if (commandSize + 1 >= sizeof(command) || key < ' ' || key > '~') {
      discardLine = true;
    } else if (!discardLine) {
      command[commandSize++] = key;
    }
  }
}

void updateMotion() {
  if (activeAxis == 0) return;
  if (millis() - lastJogMs >= jogTimeoutMs) {
    stopMotion();
    return;
  }

  const uint32_t now = micros();
  const uint32_t elapsed = now - lastUpdateUs;
  if ((activeAxis == homePoseMode || activeAxis == targetMode) &&
      now - lastServoUs >= pwmPeriodUs) {
    const float dt = min(now - lastServoUs, 2 * pwmPeriodUs) / 1000000.0f;
    lastServoUs = now;
    updateServoTargets(dt);
    if (activeAxis == 0) return;
  }
  if (activeAxis == homePoseMode) return;
  const bool base = activeAxis == 1 || activeAxis == targetMode || activeAxis == baseHomeMode ||
                    activeAxis == baseReleaseMode;
  if (elapsed < (base ? 1000U : pwmPeriodUs)) return;
  lastUpdateUs = now;
  const float dt = min(elapsed, 2 * pwmPeriodUs) / 1000000.0f;
  const float acceleration = base ? baseAcceleration :
      activeAxis == 6 ? gripperAcceleration : servoAcceleration;
  float targetSpeed = abs(requestedSpeed);
  if (activeAxis == baseHomeMode) {
    targetSpeed = min(targetSpeed, sqrtf(2 * baseAcceleration * fabsf(static_cast<float>(basePosition))));
  }
  speed = min(targetSpeed, speed + acceleration * dt);

  if (base) {
    if (speed == 0) return;
    if (now - lastStepUs >= 1000000.0f / speed) {
      lastStepUs = now;
      digitalWrite(stepPin, HIGH);
      delayMicroseconds(5);
      digitalWrite(stepPin, LOW);
      if (baseReferenceValid) {
        basePosition += requestedSpeed > 0 ? 1 : -1;
        if (activeAxis == baseHomeMode && basePosition == 0) stopMotion();
      }
    }
    return;
  }

  Servo& servo = servos[activeAxis - 2];
  const float direction = requestedSpeed > 0 ? 1.0f : -1.0f;
  servo.positionUs = constrain(servo.positionUs + direction * speed * dt,
                               static_cast<float>(servo.minUs),
                               static_cast<float>(servo.maxUs));
  const int pulseUs = lroundf(servo.positionUs);
  if (pulseUs != servo.pulseUs) writePulse(servo, pulseUs);
}

void setup() {
  pinMode(stepPin, OUTPUT);
  digitalWrite(stepPin, LOW);
  pinMode(dirPin, OUTPUT);
  digitalWrite(dirPin, LOW);
  pinMode(enablePin, OUTPUT);
  digitalWrite(enablePin, HIGH);
  Serial.begin(115200);
  Serial.println("READY");
}

void loop() {
  readCommands();
  updateMotion();
}
