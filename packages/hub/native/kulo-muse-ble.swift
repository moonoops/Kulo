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
    private var pending: [Data] = []
    private var advertisingWanted = true
    private var serviceAdded = false

    init(name: String, advertisementMode: String) {
        self.localName = name
        self.advertisementMode = advertisementMode
        super.init()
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
            emit(["event": "error", "code": "service_failed", "detail": error?.localizedDescription ?? ""])
            return
        }
        if advertisingWanted {
            var payload: [String: Any] = [CBAdvertisementDataLocalNameKey: localName]
            // macOS can drop long local names when a 128-bit UUID fills the primary advert.
            // The GATT service remains published in both modes.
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
            emit(["event": "error", "code": "second_central_rejected"])
            return
        }
        self.central = central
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
        pending.removeAll()
        emit(["event": "disconnected"])
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        for request in requests {
            guard central?.identifier == request.central.identifier else {
                peripheral.respond(to: request, withResult: .insufficientAuthorization)
                continue
            }
            guard request.characteristic.uuid == rxID,
                  request.offset == 0,
                  let value = request.value,
                  value.count <= 512 else {
                peripheral.respond(to: request, withResult: .invalidAttributeValueLength)
                continue
            }
            emit(["event": "write", "data": value.base64EncodedString()])
            peripheral.respond(to: request, withResult: .success)
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveRead request: CBATTRequest) {
        request.value = Data()
        peripheral.respond(to: request, withResult: request.offset == 0 ? .success : .invalidOffset)
    }

    func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
        drain()
    }

    private func drain() {
        guard let central else { return }
        while let packet = pending.first {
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
            pending.append(data)
            drain()
        case "stop_advertising":
            advertisingWanted = false
            manager.stopAdvertising()
        case "stop":
            manager.stopAdvertising()
            manager.removeAllServices()
            NSApplication.shared.terminate(nil)
        default:
            break
        }
    }
}

let args = CommandLine.arguments
guard args.count == 3 else { exit(2) }
let localName = args[1]
guard localName.range(of: "^MuseGadget[0-9A-F]{6}$", options: .regularExpression) != nil else { exit(2) }
let mode = args[2]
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
