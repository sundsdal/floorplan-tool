import CryptoKit
import Foundation
import RoomPlan

/// The one authoritative projection of RoomPlan captures into a floor deliverable.
/// Keeping this separate from SwiftUI also makes guided submissions and manual exports identical.
enum FloorStructureBuilder {
    struct Source {
        let room: SavedRoom
        let capture: CapturedRoom
        let annotation: RoomAnnotation?
        let stableRoomID: String?
    }

    struct Result {
        let structure: CapturedStructure
        let document: FloorplanDocument
    }

    enum BuildError: LocalizedError {
        case noRooms
        case captureIdentityLost(expected: Set<String>, actual: Set<String>)

        var errorDescription: String? {
            switch self {
            case .noRooms: return "At least one room is required to build a floor."
            case let .captureIdentityLost(expected, actual):
                return "The combined RoomPlan result lost room identities (expected \(expected.count), got \(actual.count))."
            }
        }
    }

    static func build(sources: [Source]) async throws -> Result {
        guard !sources.isEmpty else { throw BuildError.noRooms }
        let captures = sources.map(\.capture)
        let structure = try await StructureBuilder(options: [.beautifyObjects]).capturedStructure(from: captures)
        let sourceIDs = captures.map { $0.identifier.uuidString.lowercased() }
        let resultIDs = structure.rooms.map { $0.identifier.uuidString.lowercased() }
        let expected = Set(sourceIDs)
        let actual = Set(resultIDs)
        // `Dictionary(uniqueKeysWithValues:)` below must never hide duplicate capture IDs;
        // counts prove every original capture has a corresponding combined-room identity.
        guard expected.count == sourceIDs.count, actual.count == resultIDs.count, expected == actual,
              sourceIDs.count == resultIDs.count else {
            throw BuildError.captureIdentityLost(expected: expected, actual: actual)
        }

        let sourceByCapture = Dictionary(uniqueKeysWithValues: sources.map {
            ($0.capture.identifier.uuidString.lowercased(), $0)
        })
        var document = FloorplanDocument()
        for capture in structure.rooms {
            let source = sourceByCapture[capture.identifier.uuidString.lowercased()]!
            let annotated = source.annotation?.applying(to: RoomPlanConverter.convert(capture))
                ?? RoomPlanConverter.convert(capture)
            var stable = annotated
            if let stableRoomID = source.stableRoomID, !stable.floorplan.rooms.isEmpty {
                // The visit UUID is the server's durable identity, not RoomPlan's transient UUID.
                stable.floorplan.rooms[0].id = stableRoomID.lowercased()
            }
            document.add(stable, roomName: source.annotation?.name ?? source.room.name)
        }
        // RoomPlanConverter deliberately leaves out a PlanRoom when it has no trustworthy
        // closed boundary. Its warnings are part of the document; the original capture identity
        // above remains validated and any projected room uses the stable visit ID.
        return Result(structure: structure, document: document)
    }
}

/// A complete floor payload is written as a directory so a crash can never leave a document
/// paired with a different USDZ. The directory is replaced only after both files validate.
struct CachedInspectionFloorPackage {
    struct Manifest: Codable {
        let documentHash: String
        let modelHash: String
        var uploaded: Bool
    }

    let directory: URL
    let documentURL: URL
    let modelURL: URL
    let document: FloorplanDocument
    var uploaded: Bool

    static let maximumDocumentBytes = 2 * 1024 * 1024
    static let maximumModelBytes = 24 * 1024 * 1024

    static func load(visit: String) -> CachedInspectionFloorPackage? {
        let folder = baseDirectory().appending(path: visit, directoryHint: .isDirectory)
        return load(directory: folder)
    }

    static func store(visit: String, result: FloorStructureBuilder.Result) throws -> CachedInspectionFloorPackage {
        let root = baseDirectory()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let final = root.appending(path: visit, directoryHint: .isDirectory)
        let temporary = root.appending(path: ".\(visit).\(UUID().uuidString).tmp", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: false)
        do {
            let documentURL = temporary.appending(path: "floorplan.json")
            let modelURL = temporary.appending(path: "floor.usdz")
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let documentData = try encoder.encode(result.document)
            guard documentData.count <= maximumDocumentBytes else { throw URLError(.dataLengthExceedsMaximum) }
            try documentData.write(to: documentURL, options: [.atomic, .completeFileProtection])
            try result.structure.export(to: modelURL, exportOptions: .mesh)
            let modelData = try Data(contentsOf: modelURL, options: .mappedIfSafe)
            guard !modelData.isEmpty, modelData.count <= maximumModelBytes else { throw URLError(.dataLengthExceedsMaximum) }
            let manifest = Manifest(documentHash: hash(documentData), modelHash: hash(modelData), uploaded: false)
            try encoder.encode(manifest).write(to: temporary.appending(path: "manifest.json"), options: [.atomic, .completeFileProtection])
            guard let package = load(directory: temporary) else { throw URLError(.cannotDecodeContentData) }
            // APFS cannot replace a nonempty directory in one move. Keep an old package as a
            // rollback until the fully validated temporary package has its final name.
            let backup = root.appending(path: ".\(visit).previous", directoryHint: .isDirectory)
            if FileManager.default.fileExists(atPath: backup.path) { try? FileManager.default.removeItem(at: backup) }
            let hadPrevious = FileManager.default.fileExists(atPath: final.path)
            if hadPrevious { try FileManager.default.moveItem(at: final, to: backup) }
            do {
                try FileManager.default.moveItem(at: temporary, to: final)
                if hadPrevious { try? FileManager.default.removeItem(at: backup) }
            } catch {
                if hadPrevious, !FileManager.default.fileExists(atPath: final.path) {
                    try? FileManager.default.moveItem(at: backup, to: final)
                }
                throw error
            }
            return CachedInspectionFloorPackage(directory: final, documentURL: final.appending(path: "floorplan.json"),
                                                modelURL: final.appending(path: "floor.usdz"), document: package.document, uploaded: false)
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    func markingUploaded() throws -> CachedInspectionFloorPackage {
        let documentData = try Data(contentsOf: documentURL, options: .mappedIfSafe)
        let modelData = try Data(contentsOf: modelURL, options: .mappedIfSafe)
        var manifest = Manifest(documentHash: Self.hash(documentData), modelHash: Self.hash(modelData), uploaded: true)
        let manifestURL = directory.appending(path: "manifest.json")
        try JSONEncoder().encode(manifest).write(to: manifestURL, options: [.atomic, .completeFileProtection])
        manifest.uploaded = true
        return CachedInspectionFloorPackage(directory: directory, documentURL: documentURL, modelURL: modelURL, document: document, uploaded: manifest.uploaded)
    }

    private static func load(directory: URL) -> CachedInspectionFloorPackage? {
        let docURL = directory.appending(path: "floorplan.json")
        let modelURL = directory.appending(path: "floor.usdz")
        let manifestURL = directory.appending(path: "manifest.json")
        guard let documentData = try? Data(contentsOf: docURL, options: .mappedIfSafe),
              documentData.count <= maximumDocumentBytes,
              let modelData = try? Data(contentsOf: modelURL, options: .mappedIfSafe),
              !modelData.isEmpty, modelData.count <= maximumModelBytes,
              let manifestData = try? Data(contentsOf: manifestURL),
              let manifest = try? JSONDecoder().decode(Manifest.self, from: manifestData),
              manifest.documentHash == hash(documentData), manifest.modelHash == hash(modelData),
              let document = try? JSONDecoder().decode(FloorplanDocument.self, from: documentData) else { return nil }
        return CachedInspectionFloorPackage(directory: directory, documentURL: docURL, modelURL: modelURL, document: document, uploaded: manifest.uploaded)
    }

    private static func baseDirectory() -> URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appending(path: "RoomplanInspectionFloors", directoryHint: .isDirectory)
    }

    private static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
