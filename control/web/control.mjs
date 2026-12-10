import { directions, motionCommand } from "./commands.mjs";
import { planJointStep, planWorkStep } from "./kinematics.mjs";

const find = (selector) => document.querySelector(selector);
const status = find("#status");
const message = find("#motion-status");
const connectButton = find("#connect");
const invertGrip = find("#invert-grip");
const motionSpeed = find("#motion-speed");
const motionSpeedValue = find("#motion-speed-value");
const pulses = [0, 0, 0, 0, 0];
const names = ["Плечо", "Локоть", "Наклон кисти", "Поворот клешни"];
const keys = new Map();
let serial = null;
let shuttingDown = false;
let rememberedPort = null;
let ready = false;
let liftSupported = false;
let fastSupported = false;
let homeSupported = false;
let baseAutoRelease = false;
let baseState = "OFF";
let pathState = "NORMAL";
let armReady = false;
let maxJointSpeed = 420;
let armPlan = null;
let stateNumber = 0;
let awaitingArmState = 0;
let manual = null;
let movement = null;
let homeDeadline = 0;
let nextJog = 0;
let nextPing = 0;
let lastReply = 0;
let pendingStop = null;
let pendingControl = null;
let deviceError = "";
const settingsKey = "robot-arm-motion-settings";

function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(settingsKey)) ?? {};
  } catch {
    return {};
  }
}

function persistSettings() {
  try {
    localStorage.setItem(settingsKey, JSON.stringify({
      speed: motionSpeed.valueAsNumber, gripInverted: invertGrip.checked
    }));
  } catch {
    // The local HTML file remains usable when the browser blocks storage.
  }
}

const settings = readSettings();
if (Number.isFinite(settings.speed) && settings.speed >= 10 && settings.speed <= 100) {
  motionSpeed.value = settings.speed;
}
if (typeof settings.gripInverted === "boolean") invertGrip.checked = settings.gripInverted;
motionSpeedValue.textContent = `${motionSpeed.value}%`;
motionSpeed.addEventListener("input", () => {
  motionSpeedValue.textContent = `${motionSpeed.value}%`;
  persistSettings();
});
motionSpeed.addEventListener("pointerup", () => motionSpeed.blur());
invertGrip.addEventListener("change", persistSettings);

for (let i = 0; i < names.length; i++) {
  const axis = i + 2;
  const row = document.createElement("div");
  row.className = "joint-row";
  row.innerHTML = `<span>J${axis} ${names[i]}</span><span id="pulse-${axis}"></span>
    <div class="actions">
      <button data-attach="${axis}">Включить</button>
      <button data-joint="${axis}" data-speed="-55" aria-label="Уменьшить импульс J${axis}">−</button>
      <button data-joint="${axis}" data-speed="55" aria-label="Увеличить импульс J${axis}">+</button>
    </div>`;
  find("#joint-controls").append(row);
}

function isEditing() {
  return document.activeElement?.matches("input:not([type=checkbox]), textarea, select, [contenteditable]");
}

function servosOffCenter() {
  return pulses.some((pulse) => pulse !== 0 && pulse !== 1500);
}

function syncControls() {
  const attached = (axis) => pulses[axis - 2] !== 0;
  for (const button of document.querySelectorAll("[data-attach]")) {
    button.disabled = !ready || attached(Number(button.dataset.attach));
  }
  for (const button of document.querySelectorAll("[data-joint]")) {
    button.disabled = !ready || !attached(Number(button.dataset.joint));
  }
  for (const button of document.querySelectorAll("[data-key]")) {
    const key = button.dataset.key;
    const isHeight = ["KeyW", "KeyS"].includes(key);
    const isGrip = ["KeyQ", "KeyE"].includes(key);
    const isWrist = ["ArrowUp", "ArrowDown"].includes(key);
    const isRoll = ["ArrowLeft", "ArrowRight"].includes(key);
    const isElbow = ["KeyA", "KeyD"].includes(key);
    button.disabled = !ready || (isHeight && !attached(2)) || (isElbow && !attached(3)) ||
      (isGrip && !attached(6)) ||
      (isWrist && !attached(4)) || (isRoll && !attached(5));
    button.classList.toggle("pressed", keys.has(key));
  }
  names.forEach((_, index) => {
    find(`#pulse-${index + 2}`).textContent = pulses[index] ? `${pulses[index]} мкс` : "Без сигнала";
  });
  find("#grip-state").textContent = attached(6) ? `${pulses[4]} мкс` : "Без сигнала";
  find("#home-pose").disabled = !ready || !homeSupported || homeDeadline !== 0 || !servosOffCenter();
  find("#base-state").textContent = baseState === "MOVE" ? "Вращается" :
    baseState === "HOLD" ? "Обмотки включены" : "Обмотки отключены";
  find("#work-pose").disabled = !ready || !fastSupported || !armReady;
  find("#stop").disabled = !ready;
  if (!ready) message.textContent = "";
  else if (isEditing()) message.textContent = "Настройка скорости. Нажми Esc или щёлкни вне ползунка, чтобы вернуться к управлению.";
  else if (homeDeadline) message.textContent = "Возврат к 1500 мкс…";
  else if (deviceError) message.textContent = deviceError;
  else if (pathState === "LIMIT") message.textContent = "Достигнут предел движения в этом направлении.";
  else if (pathState === "PARTIAL" && movement) message.textContent = "Один сустав достиг предела. Второй продолжает движение.";
  else if (!liftSupported) message.textContent = "Для расчёта на ноутбуке нужна прошивка с поддержкой команд положения.";
  else if (!armReady) message.textContent = "Включи J2 для W/S и J3 для A/D в разделе «Суставы».";
  else message.textContent = "";
}

function desiredMotion() {
  if (homeDeadline) return "N";
  if (manual) return manual.command;
  return motionCommand(keys, { liftSupported, fastSupported, armReady, shoulderReady: pulses[0] !== 0, elbowReady: pulses[1] !== 0, gripReady: pulses[4] !== 0, wristReady: pulses[2] !== 0, rollReady: pulses[3] !== 0,
    inverted: invertGrip.checked, maxJointSpeed, speedPercent: motionSpeed.valueAsNumber });
}

function usesArmPlanner(command) {
  return command === "H" || command?.startsWith("J ");
}

function commandForBoard(command, now) {
  if (!usesArmPlanner(command)) {
    return command.startsWith("R ") && !baseAutoRelease ? `V 1 ${command.slice(2)}` : command;
  }
  if (!liftSupported || !armReady || (!armPlan && stateNumber === awaitingArmState)) return null;
  if (!armPlan) {
    armPlan = { pulses: pulses.slice(0, 2), speed: 0, path: "NORMAL",
      time: now - 40, command: null, velocity: [0, 0] };
  }
  const dt = Math.min(0.075, (now - armPlan.time) / 1000);
  if (dt <= 0) return null;

  const [mode, yaw = "0", shoulder = "0", elbow = "0"] = command.split(" ");
  const velocity = [Number(shoulder), Number(elbow)];
  const sameDirection = armPlan.velocity[0] * velocity[0] + armPlan.velocity[1] * velocity[1] > 0;
  const oldSpeed = command === "H"
    ? (armPlan.command === command ? armPlan.speed : 0)
    : (sameDirection ? armPlan.speed : 0);
  const next = mode === "H" ? planWorkStep(armPlan.pulses, oldSpeed, dt)
    : planJointStep(armPlan.pulses, velocity, oldSpeed, dt, maxJointSpeed);
  armPlan = { ...next, time: now, command, velocity };
  pathState = next.path;
  syncControls();
  return `T ${yaw} ${next.pulses.map(Math.round).join(" ")}`;
}

function updateMotion() {
  const desired = ready ? desiredMotion() : null;
  if (desired === movement) return;
  if (usesArmPlanner(desired) && !usesArmPlanner(movement)) {
    awaitingArmState = stateNumber;
    nextPing = 0;
  }
  if (!usesArmPlanner(desired)) {
    armPlan = null;
    if (desired) pathState = "NORMAL";
  }
  if (movement?.startsWith("R ") && !desired?.startsWith("R ")) pendingStop = "X";
  else if (!desired && movement && pendingStop !== "X") pendingStop = "S";
  movement = desired;
  nextJog = 0;
  tick();
}

function clearInput() {
  const stop = movement?.startsWith("R ") || pendingStop === "X" ? "X" : "S";
  homeDeadline = 0;
  keys.clear();
  manual = null;
  movement = null;
  armPlan = null;
  if (ready) pendingStop = stop;
  syncControls();
  tick();
}

async function send(session, command) {
  session.writeStarted = performance.now();
  try {
    await session.writer.write(new TextEncoder().encode(command + "\n"));
  } catch {
    if (serial === session) void disconnect("Ошибка записи в USB-порт.");
  } finally {
    session.writeStarted = null;
  }
}

function tick() {
  const session = serial;
  if (!session) return;
  const now = performance.now();
  if (session.writeStarted !== null) {
    if (now - session.writeStarted >= 1000) {
      void disconnect("USB-порт перестал принимать команды.");
    }
    return;
  }
  if (now - lastReply >= (ready ? 1500 : 4000)) {
    void disconnect("ESP32 перестала отвечать.");
    return;
  }
  if (homeDeadline && now >= homeDeadline) {
    homeDeadline = 0;
    movement = null;
    pendingStop = "S";
    deviceError = "Сброс остановлен по тайм-ауту.";
    syncControls();
  }
  if (pendingStop) {
    const command = pendingStop;
    pendingStop = null;
    void send(session, command);
  } else if (pendingControl) {
    const command = pendingControl;
    pendingControl = null;
    void send(session, command);
  } else if (now >= nextPing) {
    nextPing = now + (ready ? 160 : 300);
    void send(session, ready ? "PING" : "HELLO 2");
  } else if (movement && now >= nextJog) {
    nextJog = now + 50;
    const command = commandForBoard(movement, now);
    if (command) void send(session, command);
  }
}

function receive(line) {
  if (line === "READY") {
    ready = false;
    armReady = false;
    maxJointSpeed = 420;
    armPlan = null;
    pulses.fill(0);
    liftSupported = fastSupported = homeSupported = baseAutoRelease = false;
    baseState = "OFF";
    pathState = "NORMAL";
    pendingStop = pendingControl = null;
    clearInput();
    status.textContent = "ESP32 перезапускается…";
    nextPing = 0;
  } else if (line === "ROBOT_ARM 2") {
    ready = true;
    lastReply = performance.now();
    status.textContent = "ESP32 подключена";
  } else if (line === "CAP HOST_IK") {
    liftSupported = true;
  } else if (line === "CAP TURBO") {
    maxJointSpeed = 650;
  } else if (line === "CAP FAST") {
    fastSupported = true;
  } else if (line === "CAP HOME") {
    homeSupported = true;
  } else if (line === "CAP BASE_RELEASE") {
    baseAutoRelease = true;
  } else if (line.startsWith("STATE ")) {
    const fields = line.split(" ");
    const values = fields.slice(1, 6).map(Number);
    if (fields.length !== 7 || values.some((value) => !Number.isInteger(value))) return;
    pulses.splice(0, 5, ...values);
    stateNumber++;
    armReady = liftSupported && pulses[0] !== 0 && pulses[1] !== 0;
    baseState = fields[6];
    lastReply = performance.now();
    if (homeDeadline && !servosOffCenter()) clearInput();
  } else if (line.startsWith("ERR ") && ready) {
    clearInput();
    deviceError = `ESP32: ${line}`;
    syncControls();
    return;
  }
  syncControls();
}

async function read(session) {
  let buffer = "";
  const decode = new TextDecoder();
  try {
    while (serial === session) {
      const { value, done } = await session.reader.read();
      if (done || serial !== session) break;
      buffer += decode.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop().slice(-1024);
      for (const line of lines) {
        if (serial !== session) return;
        receive(line.trim());
      }
    }
  } catch {
    // A disconnected USB cable closes the reader.
  }
  if (serial === session) void disconnect("Связь с ESP32 потеряна");
}

async function connect() {
  if (shuttingDown) return;
  if (serial) {
    await disconnect("ESP32 отключена");
    return;
  }
  connectButton.disabled = true;
  deviceError = "";
  let port;
  try {
    port = rememberedPort ?? await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    serial = { port, reader: port.readable.getReader(), writer: port.writable.getWriter(), writeStarted: null };
    rememberedPort = port;
    lastReply = performance.now();
    nextPing = 0;
    status.textContent = "Ожидаю ответ ESP32…";
    connectButton.textContent = "Отключить";
    void read(serial);
    tick();
  } catch (error) {
    rememberedPort = null;
    connectButton.textContent = "Подключить ESP32";
    if (error.name !== "NotFoundError") {
      status.textContent = "Не удалось открыть USB-порт. Закрой другие пульты и Serial Monitor.";
    }
  } finally {
    connectButton.disabled = false;
  }
}

async function within(operation, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); })
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function disconnect(text, forgetPort = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  const session = serial;
  if (forgetPort) rememberedPort = null;
  serial = null;
  connectButton.disabled = true;
  maxJointSpeed = 420;
  ready = armReady = liftSupported = fastSupported = homeSupported = baseAutoRelease = false;
  baseState = "OFF";
  pathState = "NORMAL";
  pendingStop = pendingControl = null;
  pulses.fill(0);
  clearInput();
  status.textContent = text;
  if (session) {
    await Promise.all([
      within(() => session.reader.cancel(), 350),
      within(() => session.writer.abort(), 350)
    ]);
    session.reader.releaseLock();
    session.writer.releaseLock();
    const closed = await within(async () => { await session.port.close(); return true; }, 700);
    if (!closed) rememberedPort = null;
  }
  connectButton.textContent = rememberedPort ? "Переподключить ESP32" : "Подключить ESP32";
  connectButton.disabled = false;
  shuttingDown = false;
}

function press(key, owner) {
  if (!ready || keys.has(key)) return;
  if (homeDeadline) clearInput();
  keys.set(key, owner);
  updateMotion();
  syncControls();
}

function release(key, owner) {
  if (keys.get(key) !== owner) return;
  keys.delete(key);
  updateMotion();
  syncControls();
}

document.addEventListener("keydown", (event) => {
  if (event.code === "Escape" && ready) {
    event.preventDefault();
    if (isEditing()) document.activeElement.blur();
    clearInput();
    return;
  }
  if (!(event.code in directions || ["KeyQ", "KeyE"].includes(event.code)) ||
      event.ctrlKey || event.altKey || event.metaKey ||
      isEditing()) return;
  event.preventDefault();
  if (!event.repeat) press(event.code, "keyboard");
});
document.addEventListener("keyup", (event) => release(event.code, "keyboard"));
window.addEventListener("blur", () => clearInput());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearInput();
});
document.addEventListener("focusin", (event) => {
  if (isEditing()) clearInput();
});

document.addEventListener("focusout", () => queueMicrotask(syncControls));

for (const button of document.querySelectorAll("[data-key], [data-joint], [data-command]")) {
  button.addEventListener("pointerdown", (event) => {
    if (!ready || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    if (isEditing()) document.activeElement.blur();
    button.setPointerCapture(event.pointerId);
    if (button.dataset.key) {
      press(button.dataset.key, event.pointerId);
    } else {
      if (homeDeadline) clearInput();
      keys.clear();
      manual = { command: button.dataset.command ?? `V ${button.dataset.joint} ${button.dataset.speed}`, owner: event.pointerId };
      updateMotion();
    }
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, (event) => {
      if (button.dataset.key) release(button.dataset.key, event.pointerId);
      else if (manual?.owner === event.pointerId) {
        manual = null;
        updateMotion();
      }
    });
  }
}

for (const button of document.querySelectorAll("[data-attach]")) {
  button.addEventListener("click", () => {
    deviceError = "";
    clearInput();
    if (!window.confirm("Подать 1500 мкс? Сервопривод может сразу перейти в исходную позу.")) return;
    pendingControl = `A ${button.dataset.attach} 1500`;
    tick();
  });
}

find("#home-pose").addEventListener("click", () => {
  if (!ready || !homeSupported || homeDeadline || !servosOffCenter()) return;
  deviceError = "";
  clearInput();
  homeDeadline = performance.now() + 6000;
  updateMotion();
  syncControls();
});

find("#stop").addEventListener("click", () => clearInput());
connectButton.addEventListener("click", connect);
if (!("serial" in navigator)) {
  connectButton.disabled = true;
  status.textContent = "Открой пульт в настольном Chrome или Edge через localhost.";
} else {
  navigator.serial.addEventListener("disconnect", (event) => {
    if (event.target === serial?.port) void disconnect("USB-кабель отключён", true);
    else if (event.target === rememberedPort) {
      rememberedPort = null;
      if (!serial && !shuttingDown) connectButton.textContent = "Подключить ESP32";
    }
  });
}
syncControls();
setInterval(tick, 25);
