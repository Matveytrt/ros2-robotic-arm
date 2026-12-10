import AppKit
import Darwin
import Foundation
import SwiftUI

final class ArmConnection: ObservableObject {
    @Published var port = ""
    @Published var speedProfile = 0
    @Published var attachAxis: Int?
    @Published private(set) var ports: [String] = []
    @Published private(set) var connected = false
    @Published private(set) var ready = false
    @Published private(set) var status = "Выбери USB-порт ESP32"
    @Published private(set) var pulses = Array(repeating: 0, count: 5)
    @Published private(set) var base = "—"
    @Published private(set) var activeAxis: Int?
    @Published private(set) var error: String?

    private var descriptor: Int32 = -1
    private var pending = Data()
    private var nextPoll: TimeInterval = 0
    private var nextJog: TimeInterval = 0
    private var nextPortScan: TimeInterval = 0
    private var lastReply: TimeInterval = 0
    private var jogSpeed = 0
    private var timer: Timer?

    init() {
        refreshPorts()
        let timer = Timer(timeInterval: 0.04, repeats: true) { [weak self] _ in
            self?.poll()
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    deinit {
        timer?.invalidate()
        if descriptor >= 0 { Darwin.close(descriptor) }
    }

    func refreshPorts() {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: "/dev")) ?? []
        let detected = names.filter {
            $0.hasPrefix("cu.usb") || $0.hasPrefix("cu.SLAB") || $0.hasPrefix("cu.wch")
        }.sorted().map { "/dev/" + $0 }
        if ports != detected { ports = detected }
        if !ports.contains(port) { port = ports.first ?? "" }
    }

    func connect() {
        guard !connected, !port.isEmpty else { return }
        let fd = Darwin.open(port, O_RDWR | O_NOCTTY | O_NONBLOCK)
        guard fd >= 0 else {
            error = "Не удалось открыть выбранный USB-порт"
            return
        }

        var settings = termios()
        guard tcgetattr(fd, &settings) == 0 else {
            Darwin.close(fd)
            error = "Не удалось прочитать параметры USB-порта"
            return
        }
        cfmakeraw(&settings)
        settings.c_cflag |= tcflag_t(CLOCAL | CREAD)
        settings.c_cflag &= ~tcflag_t(HUPCL)
        guard cfsetspeed(&settings, speed_t(B115200)) == 0,
              tcsetattr(fd, TCSANOW, &settings) == 0 else {
            Darwin.close(fd)
            error = "Не удалось установить скорость 115200"
            return
        }

        tcflush(fd, TCIFLUSH)
        descriptor = fd
        pending.removeAll()
        connected = true
        ready = false
        status = "Ожидаю ответ ESP32…"
        error = nil
        lastReply = ProcessInfo.processInfo.systemUptime
        nextPoll = 0
    }

    func disconnect() {
        stop()
        closePort("Порт отключён")
    }

    func attach(axis: Int) {
        guard ready, pulses[axis - 2] == 0 else { return }
        stop()
        error = nil
        writeLine("A \(axis) 1500")
    }

    func start(axis: Int, speed: Int) {
        guard ready, activeAxis == nil, NSApp.isActive else { return }
        activeAxis = axis
        jogSpeed = speed
        nextJog = ProcessInfo.processInfo.systemUptime + 0.08
        error = nil
        writeLine("V \(axis) \(speed)")
    }

    func stop(releaseBase: Bool = false) {
        activeAxis = nil
        if ready { writeLine(releaseBase ? "X" : "S") }
    }

    func stopIfMoving() {
        if activeAxis != nil { stop() }
    }

    private func closePort(_ message: String) {
        if descriptor >= 0 { Darwin.close(descriptor) }
        descriptor = -1
        activeAxis = nil
        ready = false
        connected = false
        pulses = Array(repeating: 0, count: 5)
        base = "—"
        status = message
    }

    private func writeLine(_ line: String) {
        guard descriptor >= 0 else { return }
        let bytes = Array((line + "\n").utf8)
        let written = bytes.withUnsafeBytes {
            Darwin.write(descriptor, $0.baseAddress, $0.count)
        }
        if written != bytes.count {
            closePort("Ошибка отправки")
            error = "Проверь USB и подключись снова"
        }
    }

    private func poll() {
        let now = ProcessInfo.processInfo.systemUptime
        if !connected {
            if now >= nextPortScan {
                nextPortScan = now + 0.6
                refreshPorts()
            }
            return
        }
        var buffer = [UInt8](repeating: 0, count: 512)
        let received = buffer.withUnsafeMutableBytes {
            Darwin.read(descriptor, $0.baseAddress, $0.count)
        }
        if received > 0 {
            pending.append(contentsOf: buffer.prefix(received))
            while let newline = pending.firstIndex(of: 10) {
                let text = String(decoding: pending[..<newline], as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                pending.removeSubrange(...newline)
                receive(text, at: now)
            }
            if pending.count > 2048 { pending.removeAll() }
        } else if received < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
            closePort("USB-соединение потеряно")
            return
        }

        if now - lastReply > 2.5 {
            closePort("ESP32 не отвечает")
            error = "Проверь прошивку RobotArmFirmware и закрой Serial Monitor"
            return
        }
        if let axis = activeAxis {
            if !NSApp.isActive || NSEvent.pressedMouseButtons & 1 == 0 {
                stop()
            } else if now >= nextJog {
                nextJog = now + 0.08
                writeLine("V \(axis) \(jogSpeed)")
            }
        }
        if now >= nextPoll {
            nextPoll = now + (ready ? 0.16 : 0.5)
            writeLine(ready ? "PING" : "HELLO 2")
        }
    }

    private func receive(_ line: String, at time: TimeInterval) {
        switch line {
        case "READY":
            activeAxis = nil
            ready = false
            nextPoll = 0
            status = "Ожидаю ответ ESP32…"
        case "ROBOT_ARM 2":
            lastReply = time
            ready = true
            status = "ESP32 подключена"
            error = nil
        default:
            if line.hasPrefix("STATE ") {
                let fields = line.split(separator: " ")
                guard fields.count == 7 else { return }
                let values = fields[1...5].compactMap { Int($0) }
                guard values.count == 5 else { return }
                lastReply = time
                if pulses != values { pulses = values }
                let baseStatus: String
                switch fields[6] {
                case "MOVE": baseStatus = "Вращение"
                case "HOLD": baseStatus = "Удержание"
                default: baseStatus = "Обмотки отключены"
                }
                if base != baseStatus { base = baseStatus }
            } else if line.hasPrefix("ERR") && ready {
                stopIfMoving()
                error = "Ответ ESP32: " + line
            }
        }
    }
}

struct ArmPanel: View {
    @StateObject private var arm = ArmConnection()
    private let joints = ["Основание", "Плечо", "Локоть", "Наклон кисти", "Поворот клешни", "Захват"]
    private let servoSpeeds = [45, 110, 220]
    private let baseSpeeds = [60, 125, 230]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Пульт роборуки").font(.title2.weight(.semibold))
                    Text(arm.status).foregroundStyle(arm.ready ? Color.green : Color.secondary)
                }
                Spacer()
                Button(arm.connected ? "Отключить" : "Подключить") {
                    if arm.connected { arm.disconnect() } else { arm.connect() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(arm.port.isEmpty && !arm.connected)
            }

            Picker("USB-порт", selection: $arm.port) {
                if arm.ports.isEmpty { Text("USB-порт не найден").tag("") }
                ForEach(arm.ports, id: \.self) { path in
                    Text(path.replacingOccurrences(of: "/dev/", with: "")).tag(path)
                }
            }
            .disabled(arm.connected)

            Picker("Скорость", selection: $arm.speedProfile) {
                Text("Точно").tag(0)
                Text("Средне").tag(1)
                Text("Быстро").tag(2)
            }
            .pickerStyle(.segmented)

            GroupBox {
                VStack(spacing: 0) {
                    ForEach(1...6, id: \.self) { axis in
                        if axis != 1 { Divider() }
                        row(axis).padding(.vertical, 6)
                    }
                }
                .padding(.horizontal, 8)
            }

            HStack {
                Text("Удерживай стрелку для движения")
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Отпустить основание") { arm.stop(releaseBase: true) }
                Button("Стоп") { arm.stop() }
                    .keyboardShortcut(.cancelAction)
                    .buttonStyle(.borderedProminent)
            }
            .disabled(!arm.ready)

            if let error = arm.error {
                Text(error).foregroundStyle(.orange)
            }
        }
        .padding(22)
        .frame(width: 615)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            arm.stopIfMoving()
        }
        .onDisappear { arm.disconnect() }
        .confirmationDialog("Включить сервопривод в исходной позе?",
                            isPresented: Binding(get: { arm.attachAxis != nil },
                                                 set: { if !$0 { arm.attachAxis = nil } }),
                            titleVisibility: .visible) {
            if let axis = arm.attachAxis {
                Button("Подать 1500 мкс") { arm.attach(axis: axis) }
            }
            Button("Отмена", role: .cancel) {}
        } message: {
            Text("При подаче первого импульса привод может сразу переместиться к исходному положению.")
        }
    }

    private func row(_ axis: Int) -> some View {
        let pulse = axis == 1 ? 0 : arm.pulses[axis - 2]
        let attached = axis == 1 || pulse != 0
        return HStack(spacing: 12) {
            Text("J\(axis)").monospaced().foregroundStyle(.secondary)
            Text(joints[axis - 1]).fontWeight(.medium)
            Spacer()
            Text(axis == 1 ? arm.base : pulse == 0 ? "Без сигнала" : "\(pulse) мкс")
                .monospacedDigit().foregroundStyle(.secondary)
            if attached {
                jogButton(axis, direction: -1)
                jogButton(axis, direction: 1)
            } else {
                Button("Включить") { arm.attachAxis = axis }
                    .frame(width: 110)
            }
        }
        .disabled(!arm.ready)
    }

    private func jogButton(_ axis: Int, direction: Int) -> some View {
        let left = direction < 0
        let rates = axis == 1 ? baseSpeeds : servoSpeeds
        return HoldArrow(icon: left ? "arrow.left" : "arrow.right",
                         label: joints[axis - 1] + (left ? ", минус" : ", плюс"),
                         start: { arm.start(axis: axis, speed: rates[arm.speedProfile] * direction) },
                         stop: { arm.stopIfMoving() })
    }
}

struct HoldArrow: View {
    let icon: String
    let label: String
    let start: () -> Void
    let stop: () -> Void
    @GestureState private var down = false

    var body: some View {
        Image(systemName: icon)
            .frame(width: 49, height: 34)
            .background(down ? Color.accentColor.opacity(0.35) : Color.primary.opacity(0.08),
                        in: RoundedRectangle(cornerRadius: 7))
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .updating($down) { _, value, _ in value = true }
                .onEnded { _ in stop() })
            .onChange(of: down) { held in
                if held { start() } else { stop() }
            }
            .accessibilityLabel(label)
    }
}

@main
struct RobotArmControl: App {
    var body: some Scene {
        Window("Пульт роборуки", id: "arm") {
            ArmPanel()
        }
        .windowResizability(.contentSize)
    }
}
