// CoreBluetooth BLE peripheral transport for Meta Muse Community Pairing v5.
// Pure BLE packet bridge over stdin/stdout NDJSON; pairing secrets never enter this process.
import AppKit
import CoreBluetooth
import Foundation

private func emit(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
}

final class MuseBlePeripheral: NSObject, CBPeripheralManagerDelegate {
    private var manager: CBPeripheralManager!
    private let localName: String
    private let advertisementMode: String
    private let serviceID = CBUUID(string: "7fdd3d1c-38ea-46cf-8b46-314ecf5f240c")
    private let rxID = CBUUID(string: "4d593029-28a2-4a6e-a1f0-3c2d5e8f9b01")
    private let txID = CBUUID(string: "d75dc4ca-7b2b-4e9c-8f0a-1d2e3f4a5b6c")
    private var tx: CBMutableCharacteristic!
    private var central: CBCentral?
    private var subscribed = false
    private var pending: [Data] = []
    private var lastTxPacket = Data()
    private var advertisingWanted = true
    private var serviceAdded = false

    init(name: String, advertisementMode: String) {
        self.localName = name
        self.advertisementMode = advertisementMode
        super.init()
        let authName: String = switch CBManager.authorization {
        case .notDetermined: "not_determined"
        case .restricted: "restricted"
        case .denied: "denied"
        case .allowedAlways: "allowed_always"
        @unknown default: "unknown"
        }
        emit(["event": "authorization", "state": authName])
        self.manager = CBPeripheralManager(delegate: self, queue: .main)
    }

    func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        let stateName: String = switch peripheral.state {
        case .poweredOn: "powered_on"
        case .poweredOff: "powered_off"
        case .unauthorized: "unauthorized"
        case .unsupported: "unsupported"
        case .resetting: "resetting"
        case .unknown: "unknown"
        @unknown default: "unknown"
        }
        emit(["event": "bluetooth", "state": stateName])
        if peripheral.state == .resetting || peripheral.state == .poweredOff {
            serviceAdded = false
            central = nil
            subscribed = false
            pending.removeAll()
            lastTxPacket = Data()
            return
        }
        guard peripheral.state == .poweredOn, !serviceAdded else { return }
        serviceAdded = true
        let rx = CBMutableCharacteristic(
            type: rxID,
            properties: [.write, .writeWithoutResponse],
            value: nil,
            permissions: [.writeable]
        )
        tx = CBMutableCharacteristic(
            type: txID,
            properties: [.notify, .read],
            value: nil,
            permissions: [.readable]
        )
        let service = CBMutableService(type: serviceID, primary: true)
        service.characteristics = [rx, tx]
        peripheral.add(service)
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
        guard error == nil else {
            serviceAdded = false
            emit(["event": "error", "code": "service_failed", "detail": error?.localizedDescription ?? ""])
            return
        }
        if advertisingWanted {
            var payload: [String: Any] = [CBAdvertisementDataLocalNameKey: localName]
            // With a short local name (<= 8 ASCII bytes), both the 128-bit Muse service UUID
            // and Complete Local Name fit inside the single 31-byte legacy BLE ADV packet.
            if advertisementMode == "name-and-service" {
                payload[CBAdvertisementDataServiceUUIDsKey] = [serviceID]
            }
            peripheral.startAdvertising(payload)
        }
    }

    func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) {
        if let error {
            emit(["event": "error", "code": "advertising_failed", "detail": error.localizedDescription])
        } else {
            emit(["event": "advertising", "code": "ready"])
        }
    }

    func peripheralManager(
        _ peripheral: CBPeripheralManager,
        central: CBCentral,
        didSubscribeTo characteristic: CBCharacteristic
    ) {
        if let existing = self.central, existing.identifier != central.identifier {
            if self.subscribed {
                emit(["event": "error", "code": "second_central_rejected"])
                return
            }
            pending.removeAll()
            lastTxPacket = Data()
            emit(["event": "disconnected"])
        }
        self.central = central
        self.subscribed = true
        emit(["event": "subscribed", "mtu": min(central.maximumUpdateValueLength, 160) + 3])
        drain()
    }

    func peripheralManager(
        _ peripheral: CBPeripheralManager,
        central: CBCentral,
        didUnsubscribeFrom characteristic: CBCharacteristic
    ) {
        guard self.central?.identifier == central.identifier else { return }
        self.central = nil
        self.subscribed = false
        pending.removeAll()
        lastTxPacket = Data()
        emit(["event": "disconnected"])
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        guard let first = requests.first else { return }
        var accepted: [Data] = []
        for request in requests {
            if let existing = self.central {
                if existing.identifier != request.central.identifier {
                    if self.subscribed {
                        peripheral.respond(to: first, withResult: .insufficientAuthorization)
                        return
                    }
                    pending.removeAll()
                    lastTxPacket = Data()
                    emit(["event": "disconnected"])
                    self.central = request.central
                    emit(["event": "subscribed", "mtu": min(request.central.maximumUpdateValueLength, 160) + 3])
                }
            } else {
                // Allow initial writes arriving right before didSubscribeTo completes.
                self.central = request.central
                emit(["event": "subscribed", "mtu": min(request.central.maximumUpdateValueLength, 160) + 3])
            }
            guard request.characteristic.uuid == rxID,
                  request.offset == 0,
                  let value = request.value,
                  value.count <= 512 else {
                peripheral.respond(to: first, withResult: .invalidAttributeValueLength)
                return
            }
            accepted.append(value)
        }
        peripheral.respond(to: first, withResult: .success)
        for value in accepted {
            emit(["event": "write", "data": value.base64EncodedString()])
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveRead request: CBATTRequest) {
        guard request.characteristic.uuid == txID else {
            peripheral.respond(to: request, withResult: .attributeNotFound)
            return
        }
        guard request.offset >= 0, request.offset <= lastTxPacket.count else {
            peripheral.respond(to: request, withResult: .invalidOffset)
            return
        }
        request.value = lastTxPacket.subdata(in: request.offset..<lastTxPacket.count)
        peripheral.respond(to: request, withResult: .success)
    }

    func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
        drain()
    }

    private func drain() {
        guard subscribed, let central else { return }
        while let packet = pending.first {
            lastTxPacket = packet
            if !manager.updateValue(packet, for: tx, onSubscribedCentrals: [central]) {
                return
            }
            pending.removeFirst()
        }
    }

    func handleCommand(_ record: [String: Any]) {
        switch record["command"] as? String {
        case "notify":
            guard let text = record["data"] as? String,
                  let data = Data(base64Encoded: text),
                  data.count <= 160,
                  pending.count < 512 else { return }
            if pending.isEmpty || lastTxPacket.isEmpty {
                lastTxPacket = data
            }
            pending.append(data)
            drain()
        case "stop_advertising":
            advertisingWanted = false
            manager.stopAdvertising()
        case "stop":
            advertisingWanted = false
            manager.stopAdvertising()
            manager.removeAllServices()
            NSApplication.shared.terminate(nil)
        default:
            break
        }
    }
}

let args = CommandLine.arguments
guard args.count == 2 || args.count == 3 else { exit(2) }
let localName = args[1]
guard localName.range(of: "^(?:MG-[0-9A-Za-z]{1,5}|MuseGadget[0-9A-F]{6})$", options: .regularExpression) != nil else { exit(2) }
let mode = args.count == 3 ? args[2] : "name-and-service"
guard mode == "name-only" || mode == "name-and-service" else { exit(2) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let peripheral = MuseBlePeripheral(name: localName, advertisementMode: mode)

DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
        guard line.utf8.count <= 4096,
              let data = line.data(using: .utf8),
              let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            continue
        }
        DispatchQueue.main.async {
            peripheral.handleCommand(record)
        }
    }
    DispatchQueue.main.async {
        NSApplication.shared.terminate(nil)
    }
}

app.run()
